# InternSphere — Internship Connection Platform

InternSphere is a full-stack platform for students, companies, and
administrators to manage the internship journey: discovering opportunities,
applying, reviewing candidates, scheduling interviews, and supporting career
development.

The application has a React/TypeScript single-page frontend and an asynchronous
FastAPI backend backed by PostgreSQL. Optional services provide email delivery,
AI-assisted features, and durable file storage.

## Contents

- [Features](#features)
- [Technology](#technology)
- [Architecture](#architecture)
- [Getting started with Docker](#getting-started-with-docker)
- [Local development](#local-development)
- [Configuration](#configuration)
- [Roles and access](#roles-and-access)
- [API overview](#api-overview)
- [Database and migrations](#database-and-migrations)
- [Tests and quality checks](#tests-and-quality-checks)
- [Deployment and security](#deployment-and-security)
- [Project structure](#project-structure)
- [Troubleshooting](#troubleshooting)
- [More documentation](#more-documentation)

## Features

### Students

- Register, sign in, verify an email address, and manage account security.
- Create a profile, upload a resume, and review parsed resume information.
- Search and save internship opportunities, apply, and follow application
  status.
- Use AI-assisted resume matching, application-pitch generation, and
  internship-specific mock interviews.
- Practice in Interview Studio, including text, voice, and video modes; review
  reports and past attempts.
- Complete skill assessments, view skill history, and use the learning library
  and skill-gap tools.
- Message companies, view interview invitations, and review companies.

### Companies

- Create a company profile and manage company documents.
- Create internship listings and manage their publication and application
  lifecycle.
- Review applicants, update application status, shortlist candidates, and
  schedule interviews.
- Message candidates and view company analytics.

### Administrators

- Manage users, company verification, internship moderation, and user reports.
- Review platform analytics and audit events.
- Manage Interview Studio question banks, tests, settings, and provider
  diagnostics.
- Manage learning-library and skill-assessment content.

### Platform features

- Role-aware pages and server-side authorization.
- JWT-based authentication, refresh-token flows, email verification, and
  optional TOTP multi-factor authentication.
- In-app notifications, real-time chat, and interview video signaling.
- Privacy controls, including data export and account deletion routes.
- Rate limiting, security middleware, audit logging, and database migrations.

## Technology

| Area | Technologies |
|---|---|
| Frontend | React 19, TypeScript, Vite, React Router, Tailwind CSS |
| Backend | Python 3.11+, FastAPI, Pydantic, Uvicorn |
| Database | PostgreSQL 16 with SQLAlchemy async and asyncpg |
| Schema changes | Alembic |
| Authentication | JWT, Argon2 password hashing, optional TOTP MFA |
| Frontend data/state | Axios, TanStack Query, Zustand |
| Tests | pytest, httpx, Vitest, Testing Library |
| Local services | Docker Compose, Mailpit |
| Optional retrieval | pgvector and configured embedding model |

The backend Docker image installs FFmpeg for interview-audio conversion.
Install `ffmpeg` and `ffprobe` on the host if you run voice transcription
outside Docker.

## Architecture

```mermaid
flowchart LR
    Browser["React + TypeScript frontend"] -->|"REST /api/v1"| API["FastAPI API"]
    Browser <-->|"WebSockets"| API
    API --> DB[("PostgreSQL 16")]
    API --> Files["Private file storage<br/>local or S3"]
    API --> Recordings["Interview recordings<br/>local or Google Drive"]
    API -. optional .-> Mail["Mailpit / SMTP"]
    API -. optional .-> LLM["Configured LLM providers"]
    API -. optional .-> STT["Speech-to-text provider"]
    API -. optional .-> Vectors["pgvector retrieval"]
```

The API is mounted under `/api/v1`. The frontend uses HTTP for normal API
requests and WebSockets for real-time chat and interview signaling. Database
schema upgrades and supporting workers are initialized with the FastAPI
lifespan. In Docker, the backend container also runs `alembic upgrade head`
before launching Uvicorn.

## Getting started with Docker

Docker Compose is the quickest way to run the database, API, frontend, and
development email inbox.

1. Install Docker Desktop with Docker Compose.
2. From the repository root, create a local environment file:

   ```powershell
   Copy-Item .env.example .env
   ```

3. Edit `.env`. Set a stable development `SECRET_KEY` and add a line
   `BACKEND_PORT=8010`. The sample database password is for local development
   only.
4. Start the stack:

   ```powershell
   docker compose --env-file .env -f doc/docker-compose.yml up --build
   ```

The `BACKEND_PORT=8010` override keeps the published API port aligned with the
frontend client's local default. The Compose development service sets
`VITE_API_BASE_URL`, while the frontend source reads `VITE_API_URL`; the port
override avoids that default mismatch for this setup.

| Service | Local address |
|---|---|
| Frontend | <http://localhost:5174> |
| API health | <http://localhost:8010/api/v1/health> |
| FastAPI docs (development only) | <http://localhost:8010/docs> |
| Mailpit inbox | <http://localhost:18025> |
| PostgreSQL | `localhost:55432` |

Stop the stack with `Ctrl+C`, or in another terminal run:

```powershell
docker compose --env-file .env -f doc/docker-compose.yml down
```

Named volumes keep the database and uploaded files across normal container
restarts. Removing volumes also removes their data; do not use `down --volumes`
unless you intend to delete local application data.

## Local development

This option runs PostgreSQL in Docker and the API/frontend on the host.

### Start PostgreSQL and Mailpit

From the repository root:

```powershell
Copy-Item .env.example .env
docker compose --env-file .env -f doc/docker-compose.yml up -d db mailpit
```

### Start the backend

In a PowerShell terminal at the repository root:

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r backend\requirements.txt

$env:DATABASE_URL = "postgresql+asyncpg://postgres:postgres@localhost:55432/internship_platform"
$env:SECRET_KEY = "replace-with-a-stable-development-secret"
$env:FRONTEND_URL = "http://localhost:5173"
$env:MAILPIT_PORT = "11025"

Set-Location backend
python -m uvicorn app.main:app --reload --host 127.0.0.1 --port 8010
```

The application startup applies Alembic migrations. To apply them explicitly
before starting the API, run `alembic upgrade head` from the `backend`
directory with `DATABASE_URL` configured.

### Start the frontend

In a second terminal at the repository root:

```powershell
Set-Location frontend
npm ci
$env:VITE_API_URL = "http://localhost:8010/api/v1"
$env:VITE_WS_URL = "ws://localhost:8010/api/v1"
npm run dev -- --host 127.0.0.1
```

Vite prints the local frontend address when it starts (normally
<http://localhost:5173>). The API client reads `VITE_API_URL` and `VITE_WS_URL`.
When running the API on a different port or host, update both frontend values
and configure the matching CORS origin on the backend.

## Configuration

The backend reads environment variables and the repository-root `.env` file.
Use [.env.example](.env.example) as the variable reference. Never commit
`.env`, provider credentials, service-account files, or production secrets.

| Variable/group | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection. Use `db:5432` from Compose containers and `localhost:55432` from the host. |
| `SECRET_KEY` | JWT signing secret. Production requires a stable value of at least 32 characters. |
| `ENVIRONMENT`, `DEBUG` | Runtime mode and debug behavior. Production must use `ENVIRONMENT=production` and `DEBUG=false`. |
| `FRONTEND_URL`, `CORS_ALLOWED_ORIGINS` | Frontend links and allowed browser origins. Production origins must be HTTPS and cannot use `*`. |
| `RATE_LIMIT_BACKEND`, `RATE_LIMIT_REDIS_URL` | Select in-memory or Redis-backed rate limiting. |
| `MAIL_SERVER`, `MAIL_PORT`, `MAIL_USERNAME`, `MAIL_PASSWORD` | SMTP configuration. Compose includes Mailpit for local email testing. |
| `GOOGLE_CLIENT_ID` and `VITE_GOOGLE_CLIENT_ID` | Optional Google sign-in configuration for backend and frontend. |
| `LLM_PROVIDERS`, `GROQ_*`, `GEMINI_*`, `OPENROUTER_*` | Provider order, credentials, models, and budgets for configured AI services. |
| `INTERVIEW_STT_*` | Speech-to-text provider, language, limits, and optional transcript post-processing. |
| `INTERVIEW_FFMPEG_PATH`, `INTERVIEW_FFPROBE_PATH` | Audio conversion/probe executable paths. |
| `STORAGE_BACKEND`, `S3_*` | Profile asset storage; local storage or an S3-compatible service. |
| `INTERVIEW_VIDEO_STORAGE_BACKEND`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `GDRIVE_FOLDER_ID` | Separate interview-recording storage configuration. |
| `CHATBOT_*`, `RAG_*`, `EMBEDDING_*`, `KB_PATH` | Chatbot provider, retrieval, model budgets, and knowledge-base settings. |
| `VITE_API_URL`, `VITE_WS_URL` | Frontend API and WebSocket base URLs; these are frontend build/runtime configuration. |

AI features require their relevant provider credentials and network access.
Without them, the core platform can run, but AI operations that depend on the
provider will be unavailable or report a provider configuration error. Vector
retrieval is optional; the default PostgreSQL Compose image includes pgvector.

For local development, the Compose database uses the service hostname `db`.
For a backend process on the host, use `localhost` and the published database
port instead.

## Roles and access

| Role | Main capabilities |
|---|---|
| `STUDENT` | Student profile, resume, internship discovery and applications, learning and skill features, Interview Studio, messages, and reviews. |
| `COMPANY` | Company profile and documents, internship listings, applicant pipeline, interview scheduling, messages, and analytics. |
| `ADMIN` | User/company oversight, listing moderation, reports, audit data, and administrative content/settings. |

Frontend protected routes improve navigation UX; authorization is also
enforced by backend dependencies and resource ownership checks. Do not treat
client-side route restrictions as an access-control boundary.

## API overview

Interactive API documentation is available at `/docs` and `/redoc` in
development. Both are disabled when `ENVIRONMENT=production`.

The main API groups include:

| Prefix or group | Examples |
|---|---|
| `/api/v1/auth` | Registration, login, token refresh, verification, password recovery, MFA |
| `/api/v1/profiles` | Student/company profiles, resumes, avatars, and documents |
| `/api/v1/internships` | Opportunity discovery and company listing management |
| `/api/v1/applications` | Applying, applicant review, shortlist/status transitions |
| `/api/v1/interviews` | Interview Studio, mock tests, history, reports, and recordings |
| `/api/v1/admin/interview-studio` | Question banks, tests, settings, diagnostics, and analytics |
| `/api/v1/ai` | Internship-tailored AI tools and legacy mock-interview endpoints |
| Other groups | Communication, analytics, insights, reviews, skills, learning, privacy, search, mailbox, and chatbot |
| `/api/v1/ws` | Real-time chat and interview video signaling |

Authenticated routes use bearer access tokens. Exact request/response schemas
are available from the development OpenAPI docs and the route/schema modules
under `backend/app/api/v1` and `backend/app/schemas`.

## Database and migrations

PostgreSQL is the source of truth for users, profiles, internships,
applications, interviews, notifications, and related platform records. Alembic
migrations live in `backend/alembic/versions`.

The application runs `alembic upgrade head` during startup. To run it manually
from the `backend` directory:

```powershell
alembic upgrade head
```

To generate a migration after changing SQLAlchemy models:

```powershell
alembic revision --autogenerate -m "describe the schema change"
```

Review generated migrations before applying them. Do not edit an already
applied migration; create a new revision instead.

## Tests and quality checks

Run backend tests from the repository root:

```powershell
python -m pytest
```

Run frontend checks from `frontend`:

```powershell
npm ci
npm test
npm run lint
npm run build
```

`npm test` runs Vitest. `npm run lint` runs Oxlint. `npm run build` type-checks
the frontend and creates the production Vite build.

## Deployment and security

Before deploying:

- Set `ENVIRONMENT=production`, `DEBUG=false`, and a stable `SECRET_KEY` with
  at least 32 characters.
- Set `FRONTEND_URL` and `CORS_ALLOWED_ORIGINS` to the actual HTTPS frontend
  origin(s). Wildcard and non-HTTPS production origins are rejected.
- Configure persistent, private storage for user files and interview
  recordings. Do not rely on ephemeral container disks for data that must
  survive restarts.
- Configure provider credentials through the deployment platform's secret
  store, not in Git or a checked-in Compose file.
- Use Redis or another shared limiter backend when multiple API instances must
  share rate-limit state.
- Review retention settings for uploaded files, recordings, logs, and database
  backups.

See [deployment notes](docs/DEPLOYMENT.md) and
[`.env.production.example`](.env.production.example). Production deployment
settings are platform-specific; validate the Docker Compose and frontend build
configuration for the target environment before release.

## Project structure

```text
.
├── backend/
│   ├── app/
│   │   ├── api/v1/        # FastAPI routers and API registration
│   │   ├── core/          # Configuration, database, security, logging
│   │   ├── middleware/    # Security, rate limits, and error handling
│   │   ├── models/        # SQLAlchemy models
│   │   ├── schemas/       # Pydantic request/response types
│   │   └── services/      # Business logic and external integrations
│   ├── alembic/           # Database migrations
│   └── requirements.txt
├── frontend/
│   ├── src/
│   │   ├── api/           # API client
│   │   ├── components/    # Reusable UI and feature components
│   │   ├── hooks/         # React hooks
│   │   ├── pages/         # Public and role-specific pages
│   │   ├── services/      # Frontend service modules
│   │   └── store/         # Client state
│   └── package.json
├── doc/                   # Dockerfiles and Compose configurations
├── docs/                  # Product, deployment, and feature documentation
├── scripts/               # Maintenance and operational scripts
├── tests/                 # Backend tests
├── .env.example           # Development environment template
└── README.md
```

## Troubleshooting

### Frontend cannot reach the API

Check `VITE_API_URL` and `VITE_WS_URL`, the backend port, and CORS settings.
With the documented Compose command, set `BACKEND_PORT=8010` in `.env` so the
published backend matches the frontend's local default. For local backend
development, use `http://localhost:8010/api/v1`.

### Database connection fails

Use `db` as the hostname from a Compose service and `localhost` from a host
process. Confirm PostgreSQL is healthy and the URL uses the correct database
port. The Compose database port is `55432` by default.

### Migrations fail on startup

Check `DATABASE_URL`, PostgreSQL readiness, and the migration output. You can
run `alembic upgrade head` manually from `backend` to see the migration error
directly.

### Interview voice transcription is unavailable

Configure the STT provider and API key, install FFmpeg/ffprobe for host runs,
and verify the uploaded recording is within configured size/duration limits.
Real provider accuracy depends on the audio and provider; mocked tests do not
prove live transcription quality. See the [Interview Studio guide](docs/AI_INTERVIEW_STUDIO.md).

### Email is not visible during local development

Open Mailpit at <http://localhost:18025>. If the backend runs on the host while
Mailpit runs in Compose, set `MAILPIT_PORT=11025` for the backend process.

## More documentation

- [Interview Studio: architecture, flows, API, and tests](docs/AI_INTERVIEW_STUDIO.md)
- [Deployment notes](docs/DEPLOYMENT.md)
- [Resume parsing and profile notes](docs/RESUME_PROFILE_PARSING.md)
- [Integration notes](docs/INTEGRATION_NOTES.md)
