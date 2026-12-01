# AI Interview Studio

This is a source-based audit of the implementation in this repository. Runtime
secrets, live provider health, and production storage permissions were not
inspected. Statements about those runtime facts are marked **UNVERIFIED**.

## 1. Student and admin features

### Student pages

All student Studio routes are registered inside the `STUDENT` protected route
group in [`frontend/src/App.tsx`](../frontend/src/App.tsx) and are named in
[`frontend/src/lib/routes.ts`](../frontend/src/lib/routes.ts).

| Route | Page/component | What it provides |
|---|---|---|
| `/interview-studio` | [`InterviewStudioPage`](../frontend/src/pages/interviews/InterviewStudioPage.tsx) | Overview of recent attempts and navigation to setup/history; the page has Overview and Mock Tests tabs. Recent sessions refresh periodically. |
| `/interview-studio/setup` | [`InterviewSetupPage`](../frontend/src/pages/interviews/InterviewSetupPage.tsx) | Creates or retakes a Studio-only practice/assessment attempt; selects role, experience level, interview type, skills, question count and TEXT/VOICE/VIDEO mode; collects AI-processing consent, optional video-storage consent, and proctoring consent for assessments only. |
| `/interview-studio/session/:sessionId` | [`InterviewSessionPage`](../frontend/src/pages/interviews/InterviewSessionPage.tsx) | Starts/resumes a session, presents one question at a time, accepts text/voice/video-mode answers, handles timing, answer submission and completion. Uses [`VoiceRoom`](../frontend/src/components/interviews/VoiceRoom.tsx), [`VideoInterviewRoom`](../frontend/src/components/interviews/VideoInterviewRoom.tsx), [`InterviewVideoRecordingPanel`](../frontend/src/components/interviews/InterviewVideoRecordingPanel.tsx), [`InterviewFeedback`](../frontend/src/components/interviews/InterviewFeedback.tsx), and [`ProctorGuard`](../frontend/src/components/interviews/ProctorGuard.tsx). |
| `/interview-studio/report/:sessionId` | [`InterviewReportPage`](../frontend/src/pages/interviews/InterviewReportPage.tsx) | Polls pending evaluation, shows a completed report or final failure state, permits retry/retake, displays per-answer review and (for video sessions) recording controls. |
| `/interview-studio/history` | [`InterviewHistoryPage`](../frontend/src/pages/interviews/InterviewHistoryPage.tsx) | Lists owned Studio attempts as Practice/Mock, links their reports, exposes recording playback/deletion controls, retake and attempt deletion. |

The Studio overview embeds [`MockTestsLibrary`](../frontend/src/components/interviews/MockTestsLibrary.tsx), rather than using a separate application route. It filters the catalog by HR/Technical and format, shows recommendations and attempt aggregates, and lets a student choose PRACTICE/ASSESSMENT plus TEXT/VOICE/VIDEO. Direct setup additionally captures role, level, interview type and skills. Studio sessions and reports use only the `interview_*` Studio tables; they do not write to the Meetings `interviews` table or appear in “Interviews & Meetings”.

### Admin page

`/admin/interview-studio` is registered inside the `ADMIN` protected route group
in [`frontend/src/App.tsx`](../frontend/src/App.tsx). Its six tabs are all
sections of [`InterviewStudioAdminPage`](../frontend/src/pages/admin/InterviewStudioAdminPage.tsx):

| Tab | Features |
|---|---|
| Question bank | Search/filter questions, create/edit, import CSV, approve drafts, and activate/deactivate approved questions. Editing question content returns it to review; questions are shown as pending rather than active until approved. |
| Mock tests | Create/edit versioned tests from approved question IDs; configure category, format, default practice type, time limit and active state. |
| Categories | Shows HR/Technical taxonomy and question/test counts; backend category create/update routes exist, though the visible page renders category summaries. |
| Settings | Toggle voice, video and recording; change retention days and sessions-per-day limits; inspect provider readiness and allowed provider hosts. |
| Usage & failures | Aggregate session/mode, latency, token, STT, storage and proctoring metrics; view categorized evaluation/provider failures and retry a bounded failed-evaluation batch. |
| Audit log | Paginated/filterable admin changes with actor, action, entity and before/after summary. |

The admin page explicitly says it does not expose student answers, transcripts,
reports or recordings. The backend admin router documents the same restriction;
its routes return curation and operational data only.

## 2. Workflow and status transitions

### Question creation and publication

1. Startup seeds the question bank and mock-test catalog from
   [`backend/app/main.py`](../backend/app/main.py).
2. Admin-created or CSV-imported questions begin inactive with
   `source_metadata.status = "DRAFT-for-review"`.
3. Admin approval sets the status to `APPROVED` and `active = true`.
   Editing question content demotes it to draft and inactive. The
   [`0054_interview_question_approval` migration](../backend/alembic/versions/0054_interview_question_approval.py)
   also deactivates existing drafts and tests that depend on them.
4. Both normal bank selection and mock-test validation require questions to be
   active **and** approved.
5. Mock tests bind ordered question-bank IDs and skill tags to a test version.
   Content/assignment changes create a new test version; an attempt records the
   version it uses.

### Attempt lifecycle

AI Interview Studio practice and assessment attempts use the Studio's own
`interview_sessions` entity and related tables; they are separate from the
Meetings feature's `interviews` records. Catalog attempts additionally carry
`mock_test_id` and `mock_test_version`. Newly created Studio recordings are
always tagged `source_type=mock` and stored in the mock recording namespace.
Legacy rows tagged `real` may still exist from the earlier direct-practice
classification; they are Studio recordings, not Meetings recordings.

| Stage | State/effect |
|---|---|
| Create | `CREATED`; records owner, role/level/type/skills context, category, mode/type, consent flags, limits and optional retake link. Personalized practice question-generation failures return a specific error; sessions without personalized context can use approved-bank questions. Catalog attempts use the selected, versioned test. |
| Start | `IN_PROGRESS`, `started_at`, and `expires_at` are set. `/start` returns the current session when it has already started, making it idempotent. PRACTICE sessions are not proctored; TEXT/VIDEO ASSESSMENT sessions require proctoring consent. |
| Question/answer | `/next-question` returns the current unanswered question or creates the next approved bank/test snapshot. An answer creates an `InterviewAnswer` and a `PENDING` `InterviewEvaluation`. PRACTICE permits resubmission; ASSESSMENT uses a unique assessment slot and advances without showing immediate feedback. |
| Practice coaching | After each direct PRACTICE answer, the worker sends only that latest student answer to the interviewer evaluator. It saves six dimension scores and Priya’s brief response but does not expose scores before the completed report. The generated next question adapts to the answer. There is no simulated candidate. |
| Finish | `/complete` creates a pending report. An empty attempt cannot be evaluated. Early completion is offered for voice/video with saved answers. |
| Evaluate/report | The database-backed worker claims pending rows (`PENDING` → `EVALUATING`). Direct PRACTICE evaluates answers individually, then makes a separate written-feedback call from saved evaluations; scores and verdict are calculated in application code. Failed answer evaluations do not block a partial report; those answers are labelled not evaluated. Assessment/catalog paths retain the existing batch evaluation pipeline. |
| Retry/recovery | Student and admin retry paths requeue failed evaluations. Startup recovery changes evaluations stuck in `EVALUATING` for over three minutes back to `PENDING`. Worker iteration failures use capped exponential backoff with jitter (60-second cap) and one sanitized log line per failure. |
| Expire/terminate | A session past its deadline becomes `EXPIRED`. Only ASSESSMENT proctoring violations at the configured threshold change a session to `TERMINATED` and mark its report failed with `proctoring_violations`. |
| Delete | Student deletion removes the session and cascades its relational data; recording file deletion is queued/processed by the recording service. |

### Evaluation and report generation

[`backend/app/services/interview_studio.py`](../backend/app/services/interview_studio.py)
claims pending work from the database. Direct PRACTICE sends one current
question, rubric, untrusted student answer and deterministic transcript stats
to [`backend/app/services/interview_llm.py`](../backend/app/services/interview_llm.py).
The answer schema requires scores for six dimensions, feedback, a sample
improved answer, Priya's response, and an adaptive next question. The answer's
scores remain private until report completion. The report call receives saved
evaluations and generates written summary/strengths/weaknesses/study plan only;
numeric scores, category scores and practice verdict are computed in code.
Assessment/catalog attempts continue to use the attempt-batch path.

Responses are parsed against strict Pydantic schemas in
[`backend/app/schemas/interview.py`](../backend/app/schemas/interview.py), and
Markdown JSON fences are stripped. Prompt instructions identify student
answers as untrusted data and prohibit following embedded instructions. Invalid
JSON/schema output gets one stricter retry. The provider logs only provider,
HTTP status, exception type, elapsed seconds, finish reason, whether content
was empty, and whether JSON parsing failed; prompts, answers, response bodies
and credentials are excluded.

Practice verdict thresholds are calculated from the arithmetic mean of the six
dimension averages, scaled to 100: **Strong Hire** at 85+, **Hire** at 70–84.9,
**Borderline** at 55–69.9, and **Needs Improvement** below 55. The phrase
"Strong Hire" is a practice-only rubric label, not a hiring decision.

If a complete prompt exceeds `LLM_BATCH_MAX_PROMPT_TOKENS`, answers/rubrics are
trimmed in successive sizes; if still too large, the smallest greedy chunks
that fit are evaluated and a separate summary call creates the report. Missing
answer items are requested separately. Invalid JSON/schema output gets one
corrective request before provider failover. Therefore, a typical attempt that
fits the configured budget can use one LLM call; chunking, missing items,
correction, or provider failover can increase the actual number of network
requests.

Provider order is configured with `LLM_PROVIDERS`; per-provider token-per-minute
and concurrency limiters are applied. Large prompts can use
`LLM_BATCH_PROVIDER_ORDER` once they reach `LLM_BATCH_LARGE_PROMPT_TOKENS`.
Requests use the OpenAI-compatible chat-completions shape and JSON response
mode. Configured providers with a usable key/model are Groq, Gemini, and
OpenRouter. Defaults in `Settings` include Groq-compatible legacy settings and
Gemini model `gemini-2.0-flash`; the Groq model default is
`openai/gpt-oss-20b`; OpenRouter has no model default. Only configured providers
are tried, up to `LLM_MAX_RETRIES`. 429, timeout and 5xx failures trigger a
cooldown; `Retry-After` is parsed where supplied, and other providers can be
tried. **Which providers are actually configured/healthy in the current runtime
is UNVERIFIED**; secret-bearing environment files were not read.

Evaluation work is stored in the `interview_evaluations` rows rather than a
separate queue service. A background worker polls and claims records using
database locks/`SKIP LOCKED`; it sleeps one second when there is no work.
Startup starts this worker and runs recovery. It is not a durable external queue;
pending work durability comes from the database state.

## 3. Architecture, API and WebSockets

### Application layers

- **Frontend:** React pages/components under `frontend/src/pages/interviews`,
  `frontend/src/components/interviews`, `frontend/src/services/interviewService.ts`,
  and typed contracts under `frontend/src/types/interview.ts`.
- **Student API:** `backend/app/api/v1/interviews.py`, mounted under
  `/api/v1/interviews`.
- **Admin API:** `backend/app/api/v1/interview_studio_admin.py`, mounted under
  `/api/v1/admin/interview-studio`.
- **Domain services:** session/evaluation logic in
  `backend/app/services/interview_studio.py`; admin curation/analytics in
  `backend/app/services/interview_studio_admin.py`; mock catalog/attempt
  summaries in `backend/app/services/mock_test_library.py`; question and test
  seeding in `interview_question_seed.py` and `mock_test_seed.py`.
- **AI/media services:** `interview_llm.py`, `interview_voice.py`,
  `interview_video.py`, `interview_video_storage.py`,
  `interview_video_gdrive.py`, and `interview_studio_settings.py`.
- **Database:** SQLAlchemy models in
  `backend/app/models/interview_studio.py`; Alembic history is in
  `backend/alembic/versions`. The repository migration head is
  `0060_studio_schema_repair`; the active database revision must be checked
  separately before deployment.

### Student endpoints

All routes below are prefixed with `/api/v1`. Student endpoints require a
bearer-authenticated active `STUDENT` and session-specific operations verify
that the session/recording belongs to that student.

| Method | Path | Purpose |
|---|---|---|
| GET | `/interviews/provider-status` | Student-safe provider availability. |
| GET | `/interviews/video-recording-policy` | Recording backend and retention policy. |
| GET | `/interviews/mock-tests` | Active catalog, optional category/difficulty/format filters. |
| GET | `/interviews/mock-tests/recommendation` | Recommended test from recent attempt/report data. |
| GET | `/interviews/mock-tests/{test_id}` | Catalog test details. |
| POST | `/interviews/mock-tests/{test_id}/attempts` | Create/reuse a mock-test attempt. |
| GET | `/interviews/mock-tests/{test_id}/attempts` | Student's attempts for one test. |
| POST | `/interviews/mock-tests/{test_id}/compare` | Compare selected owned attempts. |
| POST | `/interviews/sessions` | Create a non-catalog interview session. |
| GET | `/interviews/sessions` | List the current student's sessions. |
| GET | `/interviews/sessions/{session_id}` | Session state and answered count. |
| POST | `/interviews/sessions/{session_id}/start` | Start/resume idempotently. |
| POST | `/interviews/sessions/{session_id}/next-question` | Get/instantiate the next question. |
| POST | `/interviews/sessions/{session_id}/answers` | Submit an answer. |
| GET | `/interviews/sessions/{session_id}/answers` | Get answer and evaluation states. |
| POST | `/interviews/sessions/{session_id}/audio` | Multipart audio transcription; returns transcript, duration and signed duration token. |
| POST | `/interviews/sessions/{session_id}/proctoring-consent` | Acknowledge proctoring consent. |
| POST | `/interviews/sessions/{session_id}/proctoring-events` | Record a client-reported event. |
| POST | `/interviews/sessions/{session_id}/complete` | Finish and queue report evaluation. |
| GET | `/interviews/sessions/{session_id}/report` | Read the owned report and answer reviews. |
| POST | `/interviews/sessions/{session_id}/evaluation/retry` | Requeue retryable answer evaluations. |
| GET | `/interviews/sessions/{session_id}/recordings` | Read owned recording state. |
| POST | `/interviews/sessions/{session_id}/recordings/consent` | Persist versioned recording consent. |
| PUT | `/interviews/sessions/{session_id}/recordings/storage-consent` | Set the pre-session video-storage consent. |
| POST | `/interviews/sessions/{session_id}/recordings` | Create a recording metadata row. |
| POST | `/interviews/sessions/{session_id}/recordings/{recording_id}/chunks` | Upload one multipart video chunk. |
| POST | `/interviews/sessions/{session_id}/recordings/{recording_id}/finalize` | Assemble and validate a recording. |
| GET | `/interviews/sessions/{session_id}/recordings/{recording_id}/content` | Authenticated private stream with byte-range support. |
| POST | `/interviews/sessions/{session_id}/recordings/{recording_id}/retry` | Retry failed Drive upload. |
| DELETE | `/interviews/sessions/{session_id}/recordings/{recording_id}` | Delete/queue deletion of a recording. |
| DELETE | `/interviews/sessions/{session_id}` | Delete the owned attempt. |

The legacy `/api/v1/interview-sessions/{session_id}/answers` and
`/api/v1/interview-sessions/{session_id}/proctoring-events` aliases are also
mounted for compatibility.

### Admin endpoints

All are prefixed with `/api/v1/admin/interview-studio` and require `ADMIN`.

| Method | Path | Purpose |
|---|---|---|
| GET/POST | `/questions` | List/filter and create questions. |
| PATCH | `/questions/{question_id}` | Edit question or active state. |
| POST | `/questions/{question_id}/approve` | Approve a question. |
| POST | `/questions/import` | Import CSV. |
| GET/POST | `/tests` | List and create mock tests. |
| PUT | `/tests/{test_id}` | Update/version a mock test. |
| GET | `/taxonomy` | Read categories/difficulties. |
| POST | `/taxonomy/categories` | Create category. |
| PATCH | `/taxonomy/categories/{category_id}` | Update category. |
| PATCH | `/taxonomy/difficulties/{code}` | Update difficulty label/state. |
| GET/PATCH | `/settings` | Read/update operational settings. |
| GET | `/provider-status` | Provider readiness. |
| GET | `/provider-diagnostics` | Make one small JSON completion request per configured provider; return sanitized status/error types only. |
| GET | `/analytics` | Aggregate usage/proctoring metrics. |
| GET/POST | `/failures`, `/failures/retry` | Failure summaries and bounded retry batch. |
| GET | `/audit` | Paginated/filterable admin audit log. |

### WebSockets

There is **no Interview Studio-specific WebSocket** in the Studio API or
frontend. The application has a general chat socket at
`/api/v1/ws/chat/{user_id}` and a separate company-interview WebRTC signaling
socket at `/api/v1/ws/video-signal/{interview_id}`. These are unrelated to the
AI Studio's video capture/recording; its recording is uploaded over HTTP
multipart chunks.

## 4. Database tables and columns

The following is the current ORM model shape in
[`backend/app/models/interview_studio.py`](../backend/app/models/interview_studio.py),
not a live `information_schema` dump. Important relational behavior: user
deletion cascades sessions/recordings; session deletion cascades questions,
reports, consent and proctoring rows; answer deletion cascades evaluations;
mock test question assignments are versioned.

| Table | Columns |
|---|---|
| `interview_sessions` | `id`, `student_id`, `mock_test_id`, `mock_test_version`, `session_type`, `interview_mode`, `current_question_position`, `category`, `difficulty`, `practice_context` (JSON: role, level, interview type, skills), `legacy_category`, `legacy_difficulty`, `question_count`, `time_limit_seconds`, `status`, `consent_acknowledged`, `consent_acknowledged_at`, `proctoring_consent_acknowledged`, `proctoring_consent_acknowledged_at`, `video_storage_consent`, `video_storage_consent_at`, `proctoring_max_violations`, `retake_of_session_id`, `created_at`, `started_at`, `expires_at`, `completed_at`. |
| `interview_question_bank` | `id`, `seed_key`, `category`, `difficulty`, `legacy_category`, `legacy_difficulty`, `prompt`, `hint`, `rubric`, `active`, `source_metadata` (JSON), `created_at`. |
| `mock_test_categories` | `id`, `slug`, `title`, `active`, `legacy_category`, `legacy_difficulty`. |
| `mock_tests` | `id`, `slug`, `title`, `description`, `category_id`, `difficulty`, `legacy_category`, `legacy_difficulty`, `format`, `default_mode`, `question_count`, `time_limit_seconds`, `question_filter` (JSON), `skill_tags` (JSON), `company_style`, `active`, `version`, `source_metadata` (JSON), `created_at`. |
| `mock_test_questions` | `id`, `mock_test_id`, `version`, `question_bank_id`, `position`, `skill_tags` (JSON). |
| `interview_studio_difficulties` | `code`, `label`, `active`, `legacy_category`, `legacy_difficulty`. |
| `interview_studio_settings` | `key`, `value` (JSON), `updated_by`, `updated_at`, `legacy_category`, `legacy_difficulty`. |
| `interview_studio_admin_audit` | `id`, `actor_id`, `action`, `entity_type`, `entity_id`, `summary` (JSON), `created_at`. |
| `interview_studio_usage_events` | `id`, `event_type`, `status`, `duration_ms`, `retry_count`, `prompt_tokens`, `completion_tokens`, `audio_seconds`, `error_code`, `provider_name`, `session_id`, `answer_id`, `http_status`, `created_at`. |
| `interview_questions` | `id`, `session_id`, `question_bank_id`, `follow_up_to_question_id`, `follow_up_to_answer_id`, `position`, `prompt`, `hint`, `rubric`, `skill_tags` (JSON), `source_metadata` (JSON), `is_follow_up`, `created_at`. |
| `interview_answers` | `id`, `question_id`, `answer_text`, `assessment_slot`, `duration_seconds`, `word_count`, `speaking_pace_wpm`, `filler_word_count`, `long_pause_count`, `submitted_at`. `answer_text` stores the student's typed or transcribed answer. |
| `interview_evaluations` | `id`, `answer_id`, `status`, legacy score fields, `dimension_scores` (JSON), `interviewer_response`, `feedback`, `strengths` (JSON), `improvements` (JSON), `score`, `suggested_answer`, `failure_code`, `provider_name`, `model_name`, `answer_hash`, `evaluating_at`, `evaluated_at`, `created_at`. |
| `interview_reports` | `id`, `session_id`, `status`, `overall_score`, `rubric_scores` (JSON), `skill_breakdown` (JSON), `top_strengths` (JSON), `top_improvements` (JSON), `next_steps` (JSON), `practice_details` (JSON: report-only scores/verdict/delivery/provider/model data), `answer_count`, `summary`, `failure_code`, `evaluating_at`, `created_at`, `completed_at`. |
| `interview_consents` | `id`, `session_id`, `student_id`, `consent_type`, `version`, `acknowledged_at`. Current consent types are `VIDEO_RECORDING` and `PROCTORING`; AI-provider consent is represented by session acknowledgement fields rather than a row in this table. |
| `interview_proctoring_events` | `id`, `session_id`, `user_id`, `event_type`, `occurred_at`, `metadata` (JSON; ORM attribute `event_metadata`), `created_at`. |
| `interview_recordings` | `id`, `session_id`, `student_id`, `storage_key`, `source_type`, `storage_backend`, `storage_file_id`, `error_code`, `upload_active`, `status`, `mime_type`, `chunk_count`, `total_bytes`, `duration_seconds`, `retention_expires_at`, `created_at`, `completed_at`, `deleted_at`. This is metadata only; media content is not a DB column. |
| `interview_recording_deletions` | `id`, `storage_key`, `storage_backend`, `storage_file_id`, `source_type`, `user_id`, `session_id`, `upload_active`, `final_status`, `attempts`, `error_code`, `created_at`. Durable deletion retry metadata; not media content. |

### Relevant migration history

- `0042_ai_interview_studio`: core session, question, answer, evaluation and
  report tables.
- `0043_interview_voice_metrics`: current question position and answer voice
  metrics.
- `0044_interview_video_recordings`: recording metadata and consent table.
- `0045_mock_test_library`: mock-test catalog, versioned assignments and
  `mock_test_id`/version on sessions.
- `0046_interview_admin_management`: settings, difficulty taxonomy, audit and
  usage-event tables.
- `0049_interview_proctoring`: proctoring consent and event rows.
- `0050_interview_ai_snapshots`: session question source metadata.
- `0051_skill_topic_repair` and `0052_interview_two_categories`: taxonomy
  repair/reduction to HR and Technical; one supported difficulty,
  `INTERMEDIATE`, plus legacy-value columns.
- `0053_interview_eval_queue`: evaluation claim/provider metadata and status
  index.
- `0054_interview_question_approval`: data backfill disables unapproved
  questions and affected tests.
- `0055_interview_recording_storage`: storage backend/file/error metadata,
  source type backfill, upload state and deletion queue; adds session video
  storage consent.
- `0056_profile_asset_storage`: profile asset storage metadata (not Studio
  media).
- `0057_interview_attempt_report`: per-answer score/suggested answer and
  attempt-level strengths, improvements and next steps.
- `0058_interview_ai_interviewer`: optional practice context, six-dimension
  evaluations, interviewer response, report-only practice details, report
  claim timestamp and timestamp-derived long-pause count.
- `0059_resume_profile_parser`: optional resume parse preview/profile fields
  for the separate student profile feature.
- `0060_studio_schema_repair`: idempotently adds the nullable columns expected
  from revisions 0058/0059 when absent. Its downgrade intentionally leaves
  those columns in place to avoid dropping existing data. The separate
  `interview_evaluations.evaluating_at` field is a worker claim timestamp used
  to recover evaluations stuck in `EVALUATING`; migration 0060 does not remove
  it.

## 5. Libraries and versions

Versions below are the declarations in `frontend/package.json` and
`backend/requirements.txt`; frontend `^`/`~` ranges are not claims about the
installed lockfile resolution. “App-wide” means the library supports another
platform area as well as, or instead of, Interview Studio.

### Frontend

| Package | Declared version | Use |
|---|---:|---|
| `@hookform/resolvers` | `^3.9.0` | Connects Zod schemas to React Hook Form on app forms. |
| `@tanstack/react-query` | `^5.102.8` | Query caching/invalidation; used for admin Studio query caching. |
| `axios` | `^1.20.0` | HTTP API client, bearer auth and retries; Studio API calls use it. |
| `clsx` | `^2.1.1` | Conditional CSS class composition. |
| `lucide-react` | `^0.475.0` | UI icons. |
| `react` | `^19.2.8` | UI framework. |
| `react-dom` | `^19.2.8` | Browser DOM renderer. |
| `react-hook-form` | `^7.54.2` | App forms; not the Studio answer editor. |
| `react-router-dom` | `^7.18.3` | Client routes and navigation, including Studio routes. |
| `recharts` | `^3.10.1` | App analytics charts; Studio currently uses labelled tables/aggregates. |
| `tailwind-merge` | `^3.0.1` | Resolves conflicting Tailwind utility classes. |
| `zod` | `^3.24.2` | App form schema validation. |
| `zustand` | `^5.0.15` | App-wide auth and UI state. |

Frontend development/test dependencies:

| Package | Declared version | Use |
|---|---:|---|
| `@tailwindcss/vite` | `^4.3.3` | Tailwind Vite plugin. |
| `@testing-library/jest-dom` | `^6.8.0` | DOM assertions. |
| `@testing-library/react` | `^16.3.0` | React component tests. |
| `@types/node` | `^24.13.3` | Node type definitions for tooling. |
| `@types/react` | `^19.2.18` | React type definitions. |
| `@types/react-dom` | `^19.2.4` | React DOM type definitions. |
| `@vitejs/plugin-react` | `^6.1.0` | React integration for Vite. |
| `jsdom` | `^26.1.0` | Browser-like test environment. |
| `oxlint` | `^1.79.0` | Frontend lint command. |
| `tailwindcss` | `^4.3.3` | Utility CSS framework. |
| `typescript` | `~6.0.2` | Static typing/build. |
| `vite` | `^8.2.2` | Development server and production bundler. |
| `vitest` | `^3.2.4` | Frontend tests. |

### Backend

| Package | Declared version | Use |
|---|---:|---|
| `alembic` | `==1.16.5` | Database migrations. |
| `argon2-cffi` | `==25.1.0` | Password hashing in app security. |
| `asyncpg` | `==0.30.0` | Async PostgreSQL driver. |
| `aiosqlite` | `==0.21.0` | SQLite-backed tests. |
| `fastapi` | `==0.116.1` | HTTP API and multipart routes. |
| `boto3` | `>=1.35,<2` | S3-compatible profile/document/avatar asset storage. |
| `google-api-python-client` | `==2.179.0` | Google Drive recording operations. |
| `google-auth` | `==2.45.0` | Drive service-account credentials/authorized requests. |
| `httpx` | `==0.28.1` | Outbound LLM/STT requests and provider tests. |
| `python-multipart` | `==0.0.20` | Multipart audio and video chunk parsing. |
| `pydantic-settings` | `==2.10.1` | Environment-based settings. |
| `python-dotenv` | `==1.2.3` | Chatbot environment-file loading. |
| `pydantic[email]` | `==2.8.2` | API schemas/settings and email validation. |
| `python-jose[cryptography]` | `==3.5.0` | JWT token handling. |
| `pyotp` | `==2.9.0` | App MFA/one-time passwords. |
| `pytest` | `==8.4.1` | Backend tests. |
| `sqlalchemy[asyncio]` | `==2.0.43` | ORM and asynchronous DB sessions. |
| `uvicorn[standard]` | `==0.35.0` | ASGI server. |
| `pypdf` | `==4.3.1` | App resume PDF parsing. |
| `redis` | `==5.2.1` | Optional Redis-backed rate limiting. |
| `fastembed` | `==0.7.4` | Optional chatbot/RAG embeddings. |
| `pgvector` | `==0.4.1` | PostgreSQL vector type for RAG. |
| `openpyxl` | `==3.1.5` | Spreadsheet import/export, including question/skill workflows. |
| `xlrd` | `==2.0.1` | Legacy Excel spreadsheet reading. |
| `odfpy` | `==1.4.1` | OpenDocument spreadsheet import. |

## 6. AI, voice, video and proctoring

### AI providers, schemas and prompts

The provider adapter supports Groq, Gemini and OpenRouter via configured
OpenAI-compatible endpoints. It validates configured hosts against
`INTERVIEW_ALLOWED_PROVIDER_HOSTS` plus the built-in provider host allowlist.
Per-provider token budgets and concurrency limits are separate in-process
limiters; failure cooldown state is also in-process. Provider requests have a
configured timeout. Provider error messages are redacted before logging, and
usage events retain provider/status/error metadata rather than prompt content.

Question-generation prompts use the student's role, level, technical/behavioral/
mixed interview type and selected skills. The direct-practice persona is Priya;
she asks one question at a time, reacts without revealing scores, and can
generate a follow-up/adaptive next question. Evaluation prompts treat answers
as untrusted data and request strict compact JSON. Pydantic schemas reject
unknown fields and out-of-range dimensions. The report's numeric scores and
verdict are derived in code; the LLM supplies written feedback only.

The attempt-batch path still uses the configured batch-token estimate and
splitting behavior described above. Direct practice uses one evaluator request
per submitted answer and a separate report-feedback request after completion.

### Voice and transcripts

Voice mode uses `MediaRecorder` with explicit consent and lets the student
review/edit the transcript before submitting. Video mode reuses its live
camera/microphone stream for the answer and server-side audio transcription;
browser SpeechRecognition remains a fallback. Clips are sent as multipart to
`/api/v1/interviews/sessions/{id}/audio`, validated with `ffprobe`, and sent to
the configured Whisper-compatible STT endpoint/model (default model
`whisper-large-v3-turbo`) using timestamped segment output. The endpoint returns
the transcript, duration, optional long-pause count and a signed token binding
those measurements to the student/session/question. The answer clip is not
stored by this flow. On submission, the transcript is saved in
`interview_answers.answer_text`; word count, fillers, pace and pause count are
available to the report. Sentence units are counted from confirmed transcript
punctuation as a limited text-structure signal.

Long pauses count gaps of at least two seconds between timestamped STT
segments; they are unavailable when the STT provider omits segments or the
student uses text/browser fallback. **UNVERIFIED:** browser SpeechRecognition
implementation/provider and its retention/data-handling behavior depend on the
browser and are not controlled by this backend.

### Video recording and retention

Video capture uses browser `MediaRecorder` and uploads multipart chunks over
HTTP. It requires both the session's video-storage consent flag and a separate,
versioned `VIDEO_RECORDING` consent. It is optional and does not start
automatically. New recordings use `source_type=mock` regardless of whether the
session came from the catalog or direct practice. Existing `real` source-type
values can remain on legacy Studio recording rows.

`INTERVIEW_VIDEO_STORAGE_BACKEND` selects local or Drive storage independently
when set; otherwise `STORAGE_BACKEND=gdrive` selects Drive for interview video
and the default remains local. The local adapter stages chunks and assembled
recordings below `INTERVIEW_VIDEO_STORAGE_PATH` (default
`storage/interview_recordings`, commonly configured as
`backend/storage/interview_recordings`). Chunk files are assembled to a
`recording` file. Drive uploads are resumable and streamed from that staged
file; new practice recordings use
`<root>/mock/<user_id>/<session_id>/` (legacy `real` folders may remain).
The worker verifies the remote size before removing the local staging folder.
Drive calls run through `asyncio.to_thread`; 429/5xx are retried with bounded
backoff, while 401/403 are treated as storage configuration errors.

`interview_recordings` stores metadata and storage keys/IDs, not media bytes.
Students stream media through the authenticated owner-checked endpoint, which
supports HTTP byte ranges and returns private/no-store headers. The backend
proxies Drive bytes; it does not give the browser a public Drive URL. Deletion
and expiry use a durable `interview_recording_deletions` queue. Retention runs
every ten minutes; the configured policy defaults to 30 days. Recording size,
chunk size, media type and duration limits are enforced from settings.

### Proctoring

The client records browser-reported visibility/focus, fullscreen and
clipboard/shortcut-related events with timestamps, question index and focus
duration. Events are stored as metadata, not screen/video evidence. Configured
maximum violations default to three; crossing the threshold terminates the
session. The UI explicitly warns that this browser-side deterrent may be
bypassed and that flags are not proof of misconduct. Only TEXT and VIDEO
sessions are accepted by the proctoring event service; VOICE is not proctored
by this path.

## 7. Consent, privacy, admin access and authentication

- Student API requests use OAuth2 bearer access tokens. The dependency decodes
  an access token, resolves an active user, and returns 401 when invalid.
  `require_roles` enforces `STUDENT` or `ADMIN` as appropriate.
- The frontend protects the student routes with `allowedRoles={['STUDENT']}`
  and the admin route with `allowedRoles={['ADMIN']}`.
- Session/report/recording services query by both entity ID and student ID.
  A student cannot use these endpoints to access another student's session.
- AI-provider consent is required by the session-create schema and recorded as
  `consent_acknowledged` plus timestamp on the session. Video storage and
  proctoring have separate consent fields/records.
- Admin routes return questions, tests, taxonomy, operational settings,
  aggregated analytics, failure identifiers/codes and audit summaries. The
  routes do not return student answer/transcript/report/recording content.
- Recording content is private, streamed only after bearer auth and ownership
  checks, and marked `Cache-Control: private, no-store`. Google Drive files
  are not made public by the storage adapter.
- Student answers and reports are relational DB content. Video is stored in
  the configured private file backend. Raw audio for STT is transient request
  content; the transcript is persisted only when submitted as an answer.
- **UNVERIFIED:** the live secret values, runtime CORS configuration, active
  provider account/data-retention terms, live Drive permissions and production
  database revision were not checked. Do not treat template environment files
  as proof of deployment configuration.

## 8. Settings and limits

Interview-related settings are defined in
[`backend/app/core/config.py`](../backend/app/core/config.py). Values below
describe code defaults; `.env` may override them.

| Setting | Code default / role |
|---|---|
| `LLM_PROVIDERS` | `groq`; ordered comma-separated provider candidates. |
| `LLM_TPM_LIMIT`, `LLM_CONCURRENCY` | `6000`, `1`; default per-provider limiter values. |
| `LLM_MAX_RETRIES` | `5`; upper bound on provider candidates/attempts. |
| `LLM_BATCH_MAX_PROMPT_TOKENS` | `5000`; batch prompt budget. |
| `LLM_BATCH_LARGE_PROMPT_TOKENS` | `2000`; threshold for preferred large-batch provider order. |
| `LLM_BATCH_PROVIDER_ORDER` | `gemini,groq,openrouter`; preferred order for large prompts. |
| `GROQ_API_KEY`, `GROQ_BASE_URL`, `GROQ_MODEL`, `GROQ_TPM_LIMIT`, `GROQ_CONCURRENCY` | Provider configuration; API key/model may fall back to legacy `INTERVIEW_LLM_*`. |
| `GEMINI_API_KEY`, `GEMINI_BASE_URL`, `GEMINI_MODEL`, `GEMINI_TPM_LIMIT`, `GEMINI_CONCURRENCY` | Gemini provider configuration; model default `gemini-2.0-flash`. |
| `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL`, `OPENROUTER_MODEL`, `OPENROUTER_TPM_LIMIT`, `OPENROUTER_CONCURRENCY` | OpenRouter provider configuration; model default empty. |
| `INTERVIEW_LLM_PROVIDER`, `INTERVIEW_LLM_API_KEY`, `INTERVIEW_LLM_BASE_URL`, `INTERVIEW_LLM_MODEL` | Legacy Groq-compatible settings. |
| `INTERVIEW_LLM_TIMEOUT_SECONDS` | `12`; evaluation/question generation request timeout. |
| `INTERVIEW_ALLOWED_PROVIDER_HOSTS` | Allowlist for outbound provider hosts. |
| `RATE_LIMIT_REQUESTS`, `RATE_LIMIT_WINDOW_SECONDS` | General Studio AI submit/report and video-chunk limits, enforced in per-user endpoint buckets. |
| `INTERVIEW_STT_BASE_URL`, `INTERVIEW_STT_API_KEY`, `INTERVIEW_STT_MODEL` | Audio transcription provider; default model `whisper-large-v3-turbo`. |
| `INTERVIEW_STT_TIMEOUT_SECONDS` | `45`. |
| `INTERVIEW_STT_MAX_AUDIO_BYTES` | `10 MiB`; endpoint also caps read size at 10 MiB. |
| `INTERVIEW_STT_MAX_DURATION_SECONDS` | `180` seconds. |
| `INTERVIEW_STT_REQUESTS_PER_MINUTE` | `5`; enforced per authenticated user by the security middleware on the Studio audio transcription endpoint. |
| `INTERVIEW_FFPROBE_PATH` | `ffprobe`; validates audio/video duration. |
| `INTERVIEW_VIDEO_STORAGE_PATH` | `storage/interview_recordings`. |
| `INTERVIEW_VIDEO_MAX_CHUNK_BYTES` | `5 MiB`. |
| `INTERVIEW_VIDEO_MAX_BYTES` | `250 MiB`. |
| `INTERVIEW_VIDEO_MAX_DURATION_SECONDS` | `1200` seconds. |
| `INTERVIEW_VIDEO_RETENTION_DAYS` | `30`; fallback retention setting. |
| `STORAGE_BACKEND` | `local`; supports local/gdrive/s3 for storage selection. |
| `INTERVIEW_VIDEO_STORAGE_BACKEND` | Optional local/gdrive override for recordings. |
| `GOOGLE_SERVICE_ACCOUNT_JSON`, `GDRIVE_FOLDER_ID` | Drive service-account JSON file path/base64 and private root folder ID. |
| `VIDEO_RETENTION_DAYS`, `VIDEO_MAX_MB`, `VIDEO_MAX_SECONDS` | Optional environment overrides for recording retention/limits. |
| `INTERVIEW_PROCTORING_MAX_VIOLATIONS` | `3`. |
| Database settings | `DATABASE_URL`; connection configuration is shared with the rest of the app. |
| Frontend settings | `VITE_API_URL` and `VITE_WS_URL`; API client defaults to local API in development and requires API URL in production builds. |

Admin-editable settings are stored in the database: `voice_enabled`,
`video_enabled`, `recording_enabled`, `retention_days` (default 30), and
`sessions_per_day` (default 5). Backend session creation also enforces a
daily-session limit. The current model check constraints allow question counts
5/10/15/20 for catalog sessions; the direct setup UI offers 5 or 10.

## 9. Tests and known gaps

Relevant backend test modules include:

- `tests/test_interview_studio.py`
- `tests/test_interview_llm_batch.py`
- `tests/test_interview_voice.py`
- `tests/test_interview_video_gdrive.py`
- `tests/test_interview_expiry.py`
- `tests/test_interview_two_categories_migration.py`
- `tests/test_migration_integrity.py`
- `tests/test_startup_migrations.py`
- `tests/test_websocket_auth.py`

Relevant frontend test modules include:

- `frontend/src/pages/interviews/InterviewPages.test.tsx`
- `frontend/src/components/interviews/MockTestsLibrary.test.tsx`
- `frontend/src/components/interviews/VoiceRoom.test.tsx`
- `frontend/src/components/interviews/VideoInterviewRoom.test.tsx`
- `frontend/src/pages/admin/InterviewStudioAdminPage.test.tsx`

The backend tests also cover the Studio's per-user rate-limit buckets,
worker retry backoff, transcript handling, and separation from Meetings.

Verified limitations:

1. Rate-limit counters are only cross-process when Redis is configured;
   in-memory counters reset on restart.
2. The Priya response guard rejects common score/verdict language and
   out-of-character meta phrases. It is a lightweight heuristic, not a
   semantic guarantee for every possible model output.
3. Live configured/healthy LLM and STT providers, current database revision,
   effective production retention settings, and actual Drive accessibility are
   **UNVERIFIED**.
4. Browser Web Speech API implementation/provider and its audio handling are
   **UNVERIFIED** and outside backend control.

## 10. Run and test the Studio

For local development, configure the existing backend environment, database,
LLM provider and STT provider settings without committing `.env` files. From
the repository root, run:

```powershell
.\run-app.ps1
```

The script starts the local services, upgrades the database to the current
Alembic head, starts the API on port 8010 and the frontend on port 5174. To run
or inspect migrations explicitly, run these commands from `backend`:

```powershell
alembic upgrade head
alembic current
```

The safe one-revision rollback for 0060 is:

```powershell
alembic downgrade 0059_resume_profile_parser
```

This 0060 downgrade is intentionally a no-op; the nullable compatibility
columns remain. A rollback through 0058 is different and destructive:

```powershell
alembic downgrade 0057_interview_attempt_report
```

That command also reverses 0059 and drops the six Studio columns from 0058
(`practice_context`, `dimension_scores`, `interviewer_response`,
`long_pause_count`, `practice_details`, and report `evaluating_at`), as well
as the two 0059 profile parser columns. Existing data in those columns is
lost; do not run it unless that data loss is intended.

Sign in as a student at `http://localhost:5174`, open **AI Interview Studio**,
create a practice session, and select **Text**, **Voice**, or **Video**:

1. **Text:** answer the displayed question and submit. Priya reacts briefly;
   evaluation scores remain hidden while the interview continues. Practice
   sessions do not display a proctoring banner or warnings.
2. **Voice:** accept the microphone/transcription notice, record an answer or
   use browser speech recognition, stop, review/edit the transcript, then
   submit it.
3. **Video:** allow camera/microphone access and answer using the live preview.
   Video recording is optional and requires separate recording consent. Audio
   transcription is reviewed/edited before submission.
4. Finish the five selected questions (including a vague answer to exercise
   follow-up behavior) and open the report. It displays the Practice
   / Mock header, role/level/type/mode, date/duration, all six dimensions,
   numeric scores and written coaching feedback. Numeric scores are averaged
   in code; the LLM writes feedback only. Failed answers can be retried or
   advanced past; any that remain unavailable appear as not evaluated. The
   verdict thresholds are documented above.

Run the backend suite from the repository root (the repository's pytest
collection guard requires the full suite):

```powershell
python -m pytest tests -q --no-header -rf
```

Run focused frontend coverage and the production build:

```powershell
Set-Location frontend
npm test -- --pool=forks --maxWorkers=1 --minWorkers=1 src/pages/interviews/InterviewPages.test.tsx src/components/interviews/VoiceRoom.test.tsx src/components/interviews/VideoInterviewRoom.test.tsx
npm run build
```

The real PostgreSQL migration/model comparison tests use a disposable database
set as `TEST_POSTGRES_URL` and create/drop temporary schemas. They apply all
migrations on a fresh schema and separately upgrade a schema through
`0057_interview_attempt_report` to head. Without that dedicated PostgreSQL
setting, those integration tests are skipped.

