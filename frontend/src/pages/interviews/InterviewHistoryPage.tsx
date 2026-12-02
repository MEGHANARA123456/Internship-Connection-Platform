import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Eye, RotateCcw, Trash2, Video } from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { Badge } from '../../components/ui/Badge'
import { DataList } from '../../components/ui/DataList'
import { IconButton } from '../../components/ui/IconButton'
import { useToast } from '../../components/ui/ToastProvider'
import { useInterviewError } from '../../components/interviews/InterviewErrorNotice'
import { InterviewPageLayout } from '../../components/interviews/InterviewPageLayout'
import { InterviewVideoRecordingPanel } from '../../components/interviews/InterviewVideoRecordingPanel'
import { confirmAction, showToast } from '../../lib/feedback'
import { routes } from '../../lib/routes'
import {
  deleteInterviewSession,
  getInterviewReport,
  INTERVIEW_HISTORY_TIMEOUT_MS,
  listInterviewSessions,
} from '../../services/interviewService'
import type { InterviewReport, InterviewSession } from '../../types/interview'
import { useAutoRefresh } from '../../hooks/useAutoRefresh'
import { useAuthStore } from '../../store/auth'

interface HistoryItem {
  session: InterviewSession
  report: InterviewReport | null
  reportError: string
}

const historyCache = new Map<string, HistoryItem[]>()

function formatDate(value: string): string {
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

function hasReport(session: InterviewSession): boolean {
  return ['EVALUATION_PENDING', 'EVALUATION_FAILED', 'COMPLETED', 'TERMINATED'].includes(session.status)
}

function statusLabel(status: InterviewSession['status']): string {
  return status.replaceAll('_', ' ').toLowerCase().replace(/(^|\s)\S/g, (letter) => letter.toUpperCase())
}

export function InterviewHistoryPage() {
  const session = useAuthStore((state) => state.session)
  const cacheKey = session
    ? session.userId !== undefined
      ? `id:${session.userId}`
      : session.email
        ? `email:${session.role}:${session.email.trim().toLowerCase()}`
        : `token:${session.accessToken}`
    : null
  const [history, setHistory] = useState<{ cacheKey: string | null; items: HistoryItem[] }>(() => ({
    cacheKey,
    items: cacheKey === null ? [] : historyCache.get(cacheKey) ?? [],
  }))
  const [loadingState, setLoadingState] = useState(() => ({
    cacheKey,
    loading: cacheKey !== null && !historyCache.has(cacheKey),
  }))
  const [errorState, setErrorState] = useState({ cacheKey, message: '' })
  const [deletingId, setDeletingId] = useState<number | null>(null)
  const [recordingSessionId, setRecordingSessionId] = useState<number | null>(null)
  const requestIdRef = useRef(0)
  const controllerRef = useRef<AbortController | null>(null)
  const { toast } = useToast()
  const requestError = useInterviewError()
  const navigate = useNavigate()
  const items = history.cacheKey === cacheKey
    ? history.items
    : cacheKey === null
      ? []
      : historyCache.get(cacheKey) ?? []
  const loading = loadingState.cacheKey === cacheKey
    ? loadingState.loading
    : cacheKey !== null && !historyCache.has(cacheKey)
  const error = errorState.cacheKey === cacheKey ? errorState.message : ''

  const loadHistory = useCallback(async (silent = false) => {
    if (cacheKey === null) {
      setLoadingState({ cacheKey, loading: false })
      return
    }
    const requestId = ++requestIdRef.current
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    let timedOut = false
    const timeoutId = window.setTimeout(() => {
      timedOut = true
      controller.abort()
    }, INTERVIEW_HISTORY_TIMEOUT_MS)
    if (!silent) {
      setLoadingState({ cacheKey, loading: true })
      setErrorState({ cacheKey, message: '' })
    }
    try {
      const sessions = await listInterviewSessions(controller.signal)
      if (requestId !== requestIdRef.current) return
      const previousItems = historyCache.get(cacheKey) ?? []
      const previousById = new Map(previousItems.map((item) => [item.session.id, item]))
      const sessionItems = sessions.map((session): HistoryItem => ({
        session,
        report: previousById.get(session.id)?.report ?? null,
        reportError: '',
      }))
      historyCache.set(cacheKey, sessionItems)
      setHistory({ cacheKey, items: sessionItems })
      const nextItems = await Promise.all(sessions.map(async (session): Promise<HistoryItem> => {
        if (!hasReport(session)) return { session, report: null, reportError: '' }
        try {
          return {
            session,
            report: await getInterviewReport(session.id, controller.signal),
            reportError: '',
          }
        } catch (loadError) {
          if (controller.signal.aborted) throw loadError
          return {
            session,
            report: previousById.get(session.id)?.report ?? null,
            reportError: requestError(loadError, routes.interviewHistory),
          }
        }
      }))
      if (requestId !== requestIdRef.current) return
      historyCache.set(cacheKey, nextItems)
      setHistory({ cacheKey, items: nextItems })
      setErrorState({ cacheKey, message: '' })
    } catch (loadError) {
      if (requestId === requestIdRef.current) {
        setErrorState({
          cacheKey,
          message: timedOut
            ? 'Loading interview history timed out. Please retry.'
            : requestError(loadError, routes.interviewHistory),
        })
      }
    } finally {
      window.clearTimeout(timeoutId)
      if (requestId === requestIdRef.current) {
        if (controllerRef.current === controller) controllerRef.current = null
        setLoadingState({ cacheKey, loading: false })
      }
    }
  }, [cacheKey, requestError])

  useEffect(() => {
    void loadHistory(cacheKey !== null && historyCache.has(cacheKey))
    return () => {
      requestIdRef.current += 1
      controllerRef.current?.abort()
      controllerRef.current = null
    }
  }, [cacheKey, loadHistory])
  useAutoRefresh(() => loadHistory(true), 60_000, deletingId === null)

  const removeSession = async (item: HistoryItem) => {
    const confirmed = await confirmAction({
      title: 'Delete this attempt?',
      message: 'Its questions, answers and report will be permanently removed.',
      confirmLabel: 'Delete',
      destructive: true,
    })
    if (!confirmed) return
    setDeletingId(item.session.id)
    setErrorState({ cacheKey, message: '' })
    try {
      await deleteInterviewSession(item.session.id)
      const nextItems = items.filter(({ session }) => session.id !== item.session.id)
      if (cacheKey !== null) historyCache.set(cacheKey, nextItems)
      setHistory({ cacheKey, items: nextItems })
      showToast('Interview attempt deleted.', 'success')
    } catch (deleteError) {
      setErrorState({
        cacheKey,
        message: requestError(deleteError, routes.interviewHistory),
      })
    } finally {
      setDeletingId(null)
    }
  }

  return (
    <InterviewPageLayout
      title="Interview history"
      description="Review past attempts, open reports, retake an interview, or delete an attempt and its saved data."
      actions={<Link to={routes.interviewStudio} className="rounded-lg px-3 py-2 text-sm font-semibold text-indigo-700 hover:bg-indigo-50 dark:text-indigo-300 dark:hover:bg-indigo-950/40">Back to Studio</Link>}
    >
      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-200">
          <p>{error}</p>
          <Button variant="outline" onClick={() => void loadHistory()} isLoading={loading}>Retry</Button>
        </div>
      )}
      {loading && items.length === 0 && <p role="status" className="text-sm text-slate-500">Loading interview history…</p>}
      <h2 className="text-sm font-semibold text-slate-700 dark:text-slate-200">Interview attempts ({items.length})</h2>
      <DataList
        ariaLabel="Interview history"
        rows={items}
        getRowKey={({ session }) => session.id}
        loading={loading}
        emptyState={error ? 'Interview history is unavailable.' : 'No attempts yet.'}
        columns={[
          {
            key: 'interview',
            header: 'Interview',
            render: ({ session, report, reportError }) => (
              <div className="min-w-0">
                <p className="font-semibold text-slate-900 dark:text-white">
                  <span className="mr-2 inline-flex rounded-full bg-indigo-100 px-2 py-0.5 text-xs font-semibold text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200">
                    Practice / Mock
                  </span>
                  {session.category.replaceAll('_', ' ')} · {session.session_type === 'PRACTICE' ? 'Practice' : 'Assessment'} · {session.interview_mode.toLowerCase()}
                </p>
                <p className="mt-1 text-xs text-slate-500">{session.question_count} questions · {formatDate(session.created_at)}</p>
                {report && typeof report.overall_score === 'number' && <p className="mt-1 text-xs font-semibold text-indigo-700 dark:text-indigo-300">Overall score: {report.overall_score}/100</p>}
                {report?.status === 'PENDING' && <p role="status" className="mt-1 text-xs text-amber-700 dark:text-amber-300">Evaluation pending.</p>}
                {report?.status === 'FAILED' && <p role="status" className="mt-1 text-xs text-rose-700 dark:text-rose-300">Evaluation failed; retry from the report.</p>}
                {reportError && <p role="alert" className="mt-1 text-xs text-rose-700 dark:text-rose-300">{reportError}</p>}
              </div>
            ),
          },
          {
            key: 'status',
            header: 'Status',
            render: ({ session }) => <Badge status={session.status}>{statusLabel(session.status)}</Badge>,
          },
        ]}
        actions={({ session }) => {
          const item = items.find((entry) => entry.session.id === session.id)
          const reportAvailable = item?.report !== null && item?.report !== undefined
          return (
            <>
              <IconButton
                icon={Eye}
                aria-label={`View report for interview ${session.id}`}
                onClick={() => {
                  if (reportAvailable) {
                    navigate(routes.interviewReport(session.id))
                    return
                  }
                  toast(session.status === 'EXPIRED'
                    ? 'This attempt expired before it was completed. Retake the interview to get a report.'
                    : item?.reportError
                      ? 'The report could not be loaded. Refresh history and try again.'
                      : 'This attempt has no report yet. Complete or retake the interview to get a report.',
                    { kind: 'warning' },
                  )
                }}
              />
              {session.interview_mode === 'VIDEO' && (
                <IconButton
                  icon={Video}
                  aria-label={`View recordings for interview ${session.id}`}
                  onClick={() => setRecordingSessionId((current) => current === session.id ? null : session.id)}
                />
              )}
              <IconButton
                icon={RotateCcw}
                aria-label={`Retake interview ${session.id}`}
                onClick={() => navigate(routes.interviewSetup({ retake_of_session_id: session.id }))}
              />
              {recordingSessionId !== null && (
                <InterviewVideoRecordingPanel sessionId={recordingSessionId} />
              )}
              <IconButton
                icon={Trash2}
                variant="danger"
                aria-label={`Delete interview ${session.id}`}
                isLoading={deletingId === session.id}
                disabled={deletingId !== null}
                onClick={() => {
                  if (item) void removeSession(item)
                }}
              />
            </>
          )
        }}
      />
      <Button variant="outline" onClick={() => void loadHistory()} isLoading={loading}>Refresh history</Button>
    </InterviewPageLayout>
  )
}
