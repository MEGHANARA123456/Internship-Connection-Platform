$root = "D:\shortfundly app\Internship Connection Platform"
Set-Location "$root\backend"
& "$root\.venv\Scripts\Activate.ps1"

# 1. database + mail catcher up, Docker copy of the API stopped
docker start doc-db-1 doc-mailpit-1 | Out-Null
docker stop doc-backend-1 2>$null | Out-Null
$databaseReady = $false
for ($attempt = 0; $attempt -lt 60; $attempt++) {
  docker exec doc-db-1 pg_isready -U postgres -q
  if ($LASTEXITCODE -eq 0) { $databaseReady = $true; break }
  Start-Sleep -Seconds 1
}
if (-not $databaseReady) {
  Write-Error "The Docker PostgreSQL container did not become ready. Check doc-db-1 and port 55432."
  return
}

# 2. free port 8010 if an old local backend is still running
$processes = @(Get-CimInstance Win32_Process)
$processById = @{}
$childrenByParentId = @{}
foreach ($process in $processes) {
  $processById[[int]$process.ProcessId] = $process
  $parentId = [int]$process.ParentProcessId
  if (-not $childrenByParentId.ContainsKey($parentId)) {
    $childrenByParentId[$parentId] = @()
  }
  $childrenByParentId[$parentId] += $process
}

$listenerIds = Get-NetTCPConnection -LocalPort 8010 -State Listen -ErrorAction SilentlyContinue |
  Select-Object -ExpandProperty OwningProcess -Unique
foreach ($listenerId in $listenerIds) {
  $pending = New-Object System.Collections.Queue
  $pending.Enqueue([pscustomobject]@{ ProcessId = [int]$listenerId; Depth = 0 })
  $visited = @{}
  $processTree = @()
  while ($pending.Count -gt 0) {
    $entry = $pending.Dequeue()
    if ($visited.ContainsKey($entry.ProcessId)) { continue }
    $visited[$entry.ProcessId] = $true
    $process = $processById[$entry.ProcessId]
    if (-not $process) { continue }
    $processTree += [pscustomobject]@{ Process = $process; Depth = $entry.Depth }
    if ($childrenByParentId.ContainsKey($entry.ProcessId)) {
      foreach ($child in $childrenByParentId[$entry.ProcessId]) {
        $pending.Enqueue([pscustomobject]@{
          ProcessId = [int]$child.ProcessId
          Depth = $entry.Depth + 1
        })
      }
    }
  }

  $belongsToRepository = $processTree | Where-Object {
    $identity = "$($_.Process.ExecutablePath) $($_.Process.CommandLine)"
    $identity.IndexOf($root, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  } | Select-Object -First 1
  if (-not $belongsToRepository) { continue }

  $processTree |
    Where-Object { $_.Process.Name -match 'python|uvicorn' } |
    Sort-Object Depth -Descending |
    ForEach-Object {
      Stop-Process -Id ([int]$_.Process.ProcessId) -Force -ErrorAction SilentlyContinue
    }
}

# 3. load the shared database URL from the root .env
$rootEnvPath = Join-Path $root ".env"
$databaseLine = Get-Content $rootEnvPath | Where-Object { $_ -match '^\s*DATABASE_URL\s*=' } | Select-Object -First 1
if (-not $databaseLine) { throw "DATABASE_URL is missing from the root .env." }
$databaseUrl = ($databaseLine -replace '^\s*DATABASE_URL\s*=\s*', '').Trim().Trim('"').Trim("'")
$databaseMatch = [regex]::Match(
  $databaseUrl,
  '^(?<scheme>[A-Za-z][A-Za-z0-9+.-]*://)(?<userinfo>[^@/]+@)?(?<host>\[[^\]]+\]|[^:/?]+)(?::(?<port>\d+))?/(?<database>[^/?#]+)(?<suffix>[?#].*)?$'
)
if (-not $databaseMatch.Success) {
  throw "DATABASE_URL in the root .env is not a valid PostgreSQL URL."
}

$databaseHost = $databaseMatch.Groups["host"].Value.Trim('[', ']')
$databasePort = if ($databaseMatch.Groups["port"].Success) {
  [int]$databaseMatch.Groups["port"].Value
} else {
  5432
}
$databaseName = [uri]::UnescapeDataString($databaseMatch.Groups["database"].Value)
if ($databaseHost -eq "db") {
  $databaseHost = "localhost"
  $databasePort = 55432
  $databaseUrl = $databaseMatch.Groups["scheme"].Value +
    $databaseMatch.Groups["userinfo"].Value +
    "localhost:55432/" +
    $databaseMatch.Groups["database"].Value +
    $databaseMatch.Groups["suffix"].Value
}
$env:DATABASE_URL = $databaseUrl
$env:FRONTEND_URL = "http://localhost:5174"

Write-Host "Database target: ${databaseHost}:${databasePort}/${databaseName}"
try {
  [System.Net.Dns]::GetHostAddresses($databaseHost) | Out-Null
} catch {
  Write-Error "Cannot resolve database host '$databaseHost' on port $databasePort."
  return
}
if (-not (Test-NetConnection $databaseHost -Port $databasePort -InformationLevel Quiet -WarningAction SilentlyContinue)) {
  Write-Error "Cannot connect to the database at '$databaseHost' on port $databasePort."
  return
}

# 4. frontend on port 5174 in its own window (skipped if it is already running)
if (-not (Test-NetConnection 127.0.0.1 -Port 5174 -WarningAction SilentlyContinue).TcpTestSucceeded) {
  $cmd = "Set-Location '$root\frontend'; if (!(Test-Path node_modules)) { npm install }; npm run dev -- --port 5174 --strictPort"
  Start-Process powershell -ArgumentList '-NoExit','-Command',$cmd
}

# 5. open the browser once both ports (8010 API, 5174 app) are listening
Start-Job -ScriptBlock {
  foreach ($i in 1..120) {
    $api = (Test-NetConnection 127.0.0.1 -Port 8010 -WarningAction SilentlyContinue).TcpTestSucceeded
    $web = (Test-NetConnection 127.0.0.1 -Port 5174 -WarningAction SilentlyContinue).TcpTestSucceeded
    if ($api -and $web) { Start-Process "http://localhost:5174"; break }
    Start-Sleep -Seconds 1
  }
} | Out-Null

# 6. migrate, then run the API in this window
alembic upgrade head
if ($LASTEXITCODE -ne 0) {
  Write-Error "Migration failed while connecting to '$databaseHost' on port $databasePort (database '$databaseName')."
  return
}
python -m uvicorn app.main:app --host 127.0.0.1 --port 8010 --reload --reload-dir app
