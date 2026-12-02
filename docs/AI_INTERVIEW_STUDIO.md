# AI Interview Studio

This guide describes the checked-in implementation. A citation names the
source file and the function, class, or route that supports the statement.
“Not found” means the inspected source does not establish the detail.

## 1. Overview

The Studio is a student-facing practice and assessment feature. Students can
create a role-focused attempt, choose text, voice, or video mode, answer
questions, and review an evaluated report. Practice sessions can give private,
adaptive coaching while the attempt is in progress; assessments defer feedback
until completion. Administrators curate questions, mock tests, settings, and
operational reports. ([`InterviewSetupPage`](../frontend/src/pages/interviews/InterviewSetupPage.tsx),
[`InterviewSessionPage`](../frontend/src/pages/interviews/InterviewSessionPage.tsx),
[`InterviewReportPage`](../frontend/src/pages/interviews/InterviewReportPage.tsx),
[`interview_studio_admin.py`](../backend/app/api/v1/interview_studio_admin.py),
`create_session`, `submit_answer`, `complete_session` in
[`interview_studio.py`](../backend/app/services/interview_studio.py))

**Student journey:** open the Studio overview or mock-test library, configure
an attempt and consent, answer the questions one at a time, submit the attempt,
then open the report from the report page or history. History also supports
retaking and deleting attempts. ([`InterviewStudioPage`](../frontend/src/pages/interviews/InterviewStudioPage.tsx),
[`MockTestsLibrary`](../frontend/src/components/interviews/MockTestsLibrary.tsx),
[`InterviewSetupPage`](../frontend/src/pages/interviews/InterviewSetupPage.tsx),
[`InterviewHistoryPage`](../frontend/src/pages/interviews/InterviewHistoryPage.tsx))

| Browser route | Purpose |
|---|---|
| `/interview-studio` | Recent attempts and embedded mock-test library. |
| `/interview-studio/setup` | Configure a new attempt or retake. |
| `/interview-studio/session/:sessionId` | Work through an active attempt. |
| `/interview-studio/report/:sessionId` | View report, evaluation state, retry, and retake. |
| `/interview-studio/history` | Browse, open, retake, and delete attempts. |

These pages are registered inside the frontend's `STUDENT` protected route
group. ([`App.tsx`](../frontend/src/App.tsx), `InterviewStudioPage`,
`InterviewSetupPage`, `InterviewSessionPage`, `InterviewReportPage`,
`InterviewHistoryPage`)

## 2. Architecture

### Components and providers

- **Frontend:** React pages call `interviewService.ts`; `VoiceRoom` handles
  audio capture, question speech, transcript review, and upload;
  `VideoInterviewRoom` handles camera preview and optional recording.
  ([`InterviewStudioPage`](../frontend/src/pages/interviews/InterviewStudioPage.tsx),
  [`InterviewSessionPage`](../frontend/src/pages/interviews/InterviewSessionPage.tsx),
  [`interviewService.ts`](../frontend/src/services/interviewService.ts),
  [`VoiceRoom`](../frontend/src/components/interviews/VoiceRoom.tsx),
  [`VideoInterviewRoom`](../frontend/src/components/interviews/VideoInterviewRoom.tsx))
- **API:** FastAPI routes under `/api/v1/interviews` delegate to
  `interview_studio.py`, `interview_voice.py`, and `interview_video.py`.
  ([`interviews.py`](../backend/app/api/v1/interviews.py),
  `api_router` in [`router.py`](../backend/app/api/v1/router.py))
- **Database:** SQLAlchemy models in `models/interview_studio.py` hold
  sessions, question snapshots, answers, evaluations, reports, consents,
  proctoring events, usage events, and recording metadata. ([Studio ORM
  classes](../backend/app/models/interview_studio.py))
- **LLM:** `InterviewLLMProvider` uses OpenAI-compatible chat-completions
  endpoints. The default configuration is Groq with
  `openai/gpt-oss-20b`; Gemini and OpenRouter can be configured as providers.
  Provider order, keys, models, URLs, request limits, and allowed hosts come
  from settings/environment variables. ([`InterviewLLMProvider`](../backend/app/services/interview_llm.py),
  `Settings` in [`config.py`](../backend/app/core/config.py),
  [`.env.example`](../.env.example))
- **Speech-to-text (STT):** `InterviewSTTProvider` sends converted WAV audio
  to the configured Whisper-compatible transcription endpoint. Defaults are
  Groq's OpenAI-compatible endpoint and `whisper-large-v3-turbo`; the default
  language is `en-IN`. ([`InterviewSTTProvider`,
  `transcribe_audio_clip`](../backend/app/services/interview_voice.py),
  `Settings` in [`config.py`](../backend/app/core/config.py))
- **Text-to-speech (TTS):** question speech uses the browser
  `speechSynthesis` API in `VoiceRoom`. A server-side TTS route/provider was
  not found. ([`VoiceRoom`](../frontend/src/components/interviews/VoiceRoom.tsx))
- **Video storage:** optional recordings use local storage or Google Drive,
  selected by backend settings; the configured Docker volume is persistent.
  ([`interview_video.py`](../backend/app/services/interview_video.py),
  [`config.py`](../backend/app/core/config.py),
  [`docker-compose.yml`](../doc/docker-compose.yml))

```mermaid
flowchart LR
  Student --> React["React Studio pages"]
  React --> Service["interviewService.ts"]
  Service --> API["FastAPI /api/v1/interviews"]
  API --> Studio["interview_studio.py"]
  API --> Voice["interview_voice.py"]
  API --> Video["interview_video.py"]
  Studio --> DB[(PostgreSQL)]
  Voice --> FFmpeg["ffprobe + ffmpeg"]
  Voice --> STT["Configured Whisper-compatible STT"]
  Studio --> LLM["Configured chat-completions LLM"]
  Video --> Storage["Local or Google Drive storage"]
  React --> BrowserTTS["Browser speechSynthesis"]
```

The diagram follows the route registrations and the service/provider calls
described above. ([`interviews.py`](../backend/app/api/v1/interviews.py),
[`interview_studio.py`](../backend/app/services/interview_studio.py),
[`interview_voice.py`](../backend/app/services/interview_voice.py),
[`interview_video.py`](../backend/app/services/interview_video.py),
[`VoiceRoom`](../frontend/src/components/interviews/VoiceRoom.tsx))

### Provider configuration

| Purpose | Current defaults and relevant settings |
|---|---|
| LLM provider selection | `LLM_PROVIDERS=groq` by settings default; `.env.example` shows `groq,gemini,openrouter`. Provider-specific keys, base URLs, model names, TPM limits, and concurrency use `GROQ_*`, `GEMINI_*`, and `OPENROUTER_*`; legacy `INTERVIEW_LLM_*` settings remain supported. |
| LLM model | Default legacy model is `openai/gpt-oss-20b`; Gemini's configured default is `gemini-2.0-flash`; OpenRouter model is unset by default. A provider must have a usable key and model to be called. |
| LLM request limits | Default timeout 12 seconds per HTTP request; default provider TPM limit 6,000; concurrency 1; provider retry/fallback cap 5; batch prompt ceiling 5,000 estimated tokens. |
| STT | `INTERVIEW_STT_BASE_URL`, `INTERVIEW_STT_API_KEY`, `INTERVIEW_STT_MODEL`, `INTERVIEW_STT_LANGUAGE`, `INTERVIEW_STT_TIMEOUT_SECONDS`, audio size/duration limits, and `INTERVIEW_STT_POSTPROCESS_ENABLED`. Defaults include `whisper-large-v3-turbo`, `en-IN`, 45 seconds, 10 MiB, 180 seconds, and post-processing off. |
| Audio tools | `INTERVIEW_FFPROBE_PATH` and `INTERVIEW_FFMPEG_PATH`, both defaulting to executable names on `PATH`. |
| Video | `INTERVIEW_VIDEO_STORAGE_BACKEND`, `INTERVIEW_VIDEO_STORAGE_PATH`, size, chunk, duration, and retention settings. Defaults include local storage, 5 MiB chunks, 250 MiB total, 1,200 seconds, and 30 days. |

These are settings defaults and example values, not proof of deployed runtime
configuration. `get_settings()` loads cached settings from environment and
`.env`; Docker Compose passes only a subset of the available variables, so
check the Compose environment block before expecting an `.env` override to
reach the container. ([`Settings`, `get_settings`](../backend/app/core/config.py),
[`InterviewLLMProvider`](../backend/app/services/interview_llm.py),
[`docker-compose.yml`](../doc/docker-compose.yml),
[`.env.example`](../.env.example))

## 3. Data model

The Studio has 17 ORM tables. The lists below give every mapped column in
`models/interview_studio.py`; JSON fields are shown as JSON, but their internal
keys are not relational columns. Foreign-key relationships are stated after
the table inventory. ([Studio ORM classes](../backend/app/models/interview_studio.py))

| Table / model | Columns |
|---|---|
| `interview_sessions` / `InterviewSession` | `id`, `student_id`, `mock_test_id`, `mock_test_version`, `session_type`, `interview_mode`, `current_question_position`, `category`, `difficulty`, `practice_context` (JSON), `legacy_category`, `legacy_difficulty`, `question_count`, `time_limit_seconds`, `status`, `consent_acknowledged`, `consent_acknowledged_at`, `proctoring_consent_acknowledged`, `proctoring_consent_acknowledged_at`, `video_storage_consent`, `video_storage_consent_at`, `proctoring_max_violations`, `retake_of_session_id`, `created_at`, `started_at`, `expires_at`, `completed_at`. |
| `interview_question_bank` / `InterviewQuestionBank` | `id`, `seed_key`, `category`, `difficulty`, `legacy_category`, `legacy_difficulty`, `prompt`, `hint`, `rubric`, `active`, `source_metadata` (JSON), `created_at`. |
| `mock_test_categories` / `MockTestCategory` | `id`, `slug`, `title`, `active`, `legacy_category`, `legacy_difficulty`. |
| `mock_tests` / `MockTest` | `id`, `slug`, `title`, `description`, `category_id`, `difficulty`, `legacy_category`, `legacy_difficulty`, `format`, `default_mode`, `question_count`, `time_limit_seconds`, `question_filter` (JSON), `skill_tags` (JSON), `company_style`, `active`, `version`, `source_metadata` (JSON), `created_at`. |
| `mock_test_questions` / `MockTestQuestion` | `id`, `mock_test_id`, `version`, `question_bank_id`, `position`, `skill_tags` (JSON). |
| `interview_studio_difficulties` / `InterviewStudioDifficulty` | `code`, `label`, `active`, `legacy_category`, `legacy_difficulty`. |
| `interview_studio_settings` / `InterviewStudioSetting` | `key`, `value` (JSON), `updated_by`, `updated_at`, `legacy_category`, `legacy_difficulty`. |
| `interview_studio_admin_audit` / `InterviewStudioAdminAudit` | `id`, `actor_id`, `action`, `entity_type`, `entity_id`, `summary` (JSON), `created_at`. |
| `interview_studio_usage_events` / `InterviewStudioUsageEvent` | `id`, `event_type`, `status`, `duration_ms`, `retry_count`, `prompt_tokens`, `completion_tokens`, `audio_seconds`, `feature_name`, `error_code`, `provider_name`, `model_name`, `session_id`, `answer_id`, `http_status`, `created_at`. |
| `interview_questions` / `InterviewQuestion` | `id`, `session_id`, `question_bank_id`, `follow_up_to_question_id`, `follow_up_to_answer_id`, `position`, `prompt`, `hint`, `rubric`, `skill_tags` (JSON), `source_metadata` (JSON), `is_follow_up`, `created_at`. |
| `interview_answers` / `InterviewAnswer` | `id`, `question_id`, `answer_text`, `assessment_slot`, `duration_seconds`, `word_count`, `speaking_pace_wpm`, `filler_word_count`, `long_pause_count`, `submitted_at`. |
| `interview_evaluations` / `InterviewEvaluation` | `id`, `answer_id`, `status`, `relevance`, `technical_correctness`, `completeness`, `communication`, `structure`, `feedback`, `strengths` (JSON), `improvements` (JSON), `score`, `dimension_scores` (JSON), `interviewer_response`, `suggested_answer`, `failure_code`, `provider_name`, `model_name`, `answer_hash`, `evaluating_at`, `evaluated_at`, `created_at`. |
| `interview_reports` / `InterviewReport` | `id`, `session_id`, `status`, `overall_score`, `rubric_scores` (JSON), `skill_breakdown` (JSON), `top_strengths` (JSON), `top_improvements` (JSON), `next_steps` (JSON), `practice_details` (JSON), `answer_count`, `summary`, `failure_code`, `evaluating_at`, `created_at`, `completed_at`. |
| `interview_consents` / `InterviewConsent` | `id`, `session_id`, `student_id`, `consent_type`, `version`, `acknowledged_at`. |
| `interview_proctoring_events` / `InterviewProctoringEvent` | `id`, `session_id`, `user_id`, `event_type`, `occurred_at`, `metadata` (JSON; Python attribute `event_metadata`), `created_at`. |
| `interview_recordings` / `InterviewRecording` | `id`, `session_id`, `student_id`, `storage_key`, `source_type`, `storage_backend`, `storage_file_id`, `error_code`, `upload_active`, `status`, `mime_type`, `chunk_count`, `total_bytes`, `duration_seconds`, `retention_expires_at`, `created_at`, `completed_at`, `deleted_at`. |
| `interview_recording_deletions` / `InterviewRecordingDeletion` | `id`, `storage_key`, `storage_backend`, `storage_file_id`, `source_type`, `user_id`, `session_id`, `upload_active`, `final_status`, `attempts`, `error_code`, `created_at`. |

**Purpose and relationships**

- A session belongs to a `users.id`; it can refer to a mock test and to a
  prior session for retakes. ([`InterviewSession`](../backend/app/models/interview_studio.py),
  `create_session`, `create_mock_test_session` in
  [`interview_studio.py`](../backend/app/services/interview_studio.py))
- Mock-test categories own tests; tests have versioned question selections
  that refer to approved question-bank rows. ([`MockTestCategory`,
  `MockTest`, `MockTestQuestion`](../backend/app/models/interview_studio.py))
- A question belongs to a session and may refer to a bank question or another
  question as its follow-up parent. An answer belongs to a question; one
  evaluation belongs to an answer; one report belongs to a session. The
  question-to-follow-up-answer ID is a plain integer column, not a declared FK.
  ([`InterviewQuestion`, `InterviewAnswer`, `InterviewEvaluation`,
  `InterviewReport`](../backend/app/models/interview_studio.py))
- Consent and proctoring rows belong to a session and user. A recording
  belongs to a session and user. The deletion queue stores storage identifiers
  for retries and has no declared foreign keys. Usage-event `session_id` and
  `answer_id` are also plain integer columns, not declared foreign keys.
  ([`InterviewConsent`, `InterviewProctoringEvent`, `InterviewRecording`,
  `InterviewRecordingDeletion`, `InterviewStudioUsageEvent`](../backend/app/models/interview_studio.py))
- `InterviewStudioSetting` contains operations toggles/limits;
  `InterviewStudioAdminAudit` records admin actions;
  `InterviewStudioUsageEvent` records provider/processing metadata.
  ([Studio operational models](../backend/app/models/interview_studio.py),
  [`interview_studio_settings.py`](../backend/app/services/interview_studio_settings.py),
  [`interview_studio_admin.py`](../backend/app/services/interview_studio_admin.py))

```mermaid
erDiagram
  USERS ||--o{ INTERVIEW_SESSIONS : owns
  MOCK_TEST_CATEGORIES ||--o{ MOCK_TESTS : categorizes
  MOCK_TESTS ||--o{ MOCK_TEST_QUESTIONS : versions
  INTERVIEW_QUESTION_BANK ||--o{ MOCK_TEST_QUESTIONS : selects
  MOCK_TESTS o|--o{ INTERVIEW_SESSIONS : starts
  INTERVIEW_SESSIONS ||--o{ INTERVIEW_QUESTIONS : snapshots
  INTERVIEW_QUESTION_BANK o|--o{ INTERVIEW_QUESTIONS : sources
  INTERVIEW_QUESTIONS ||--o{ INTERVIEW_ANSWERS : receives
  INTERVIEW_ANSWERS ||--o| INTERVIEW_EVALUATIONS : evaluated_by
  INTERVIEW_SESSIONS ||--o| INTERVIEW_REPORTS : summarizes
  INTERVIEW_SESSIONS ||--o{ INTERVIEW_CONSENTS : records
  INTERVIEW_SESSIONS ||--o{ INTERVIEW_PROCTORING_EVENTS : records
  INTERVIEW_SESSIONS ||--o{ INTERVIEW_RECORDINGS : stores_metadata
  INTERVIEW_STUDIO_SETTINGS }o--|| USERS : updated_by
  INTERVIEW_STUDIO_ADMIN_AUDIT }o--|| USERS : actor
```

The ER diagram includes only declared foreign keys; plain integer references
listed above are intentionally not drawn as FK relations. ([Studio ORM
classes](../backend/app/models/interview_studio.py))

### Migrations 0058–0061

| Revision | What the migration changes |
|---|---|
| `0058_interview_ai_interviewer` | Adds nullable `practice_context`, evaluation `dimension_scores` and `interviewer_response`, answer `long_pause_count`, and report `practice_details` and `evaluating_at`. |
| `0059_resume_profile_parser` | Adds resume parsing columns to `resumes` and `student_profiles`; this migration is not specific to Interview Studio. |
| `0060_studio_schema_repair` | Idempotently ensures the 0058 Studio columns and 0059 resume columns exist. PostgreSQL uses `ADD COLUMN IF NOT EXISTS`; other dialects inspect columns. Downgrade intentionally does nothing to avoid dropping possibly pre-existing data. |
| `0061_ai_usage_metadata` | Adds `feature_name` and `model_name` to `interview_studio_usage_events`; `feature_name` is backfilled/defaulted to `interview` during the migration. |

The checked-in chain is `0058 -> 0059 -> 0060 -> 0061`. ([Migration
0058](../backend/alembic/versions/0058_interview_ai_interviewer.py),
[migration 0059](../backend/alembic/versions/0059_resume_profile_parser.py),
[migration 0060](../backend/alembic/versions/0060_studio_schema_repair.py),
[migration 0061](../backend/alembic/versions/0061_ai_usage_metadata.py))

## 4. End-to-end flow

### a. Starting a session

The setup page collects category, role, level, up to 10 skills, 5 or 10
questions, PRACTICE or ASSESSMENT, and TEXT/VOICE/VIDEO. It requires the
general AI-processing consent checkbox. Assessment in TEXT or VIDEO additionally
requires proctoring consent; VIDEO storage consent is separate and optional.
([`InterviewSetupPage`](../frontend/src/pages/interviews/InterviewSetupPage.tsx),
`InterviewSessionCreate` in
[`interview.py`](../backend/app/schemas/interview.py))

`POST /api/v1/interviews/sessions` validates the request schema and requires a
student. `create_session()` enforces category/mode feature flags, the
database-backed daily session limit (default 5), ownership of a retake source,
and sufficient approved question-bank rows. Difficulty is set to
`INTERMEDIATE`. ([`create_interview_session`](../backend/app/api/v1/interviews.py),
`create_session` in
[`interview_studio.py`](../backend/app/services/interview_studio.py),
[`interview_studio_settings.py`](../backend/app/services/interview_studio_settings.py),
`InterviewSessionCreate` in
[`interview.py`](../backend/app/schemas/interview.py))

The service asks the LLM for exactly the requested number of questions, using
a Priya-interviewer prompt and the supplied category, role/context, skills,
level, and adaptive level. Generation uses `temperature=0.4` and
`max_tokens=1800`; schema validation requires prompt, hint, rubric, and
skill tag. Successful questions are stored as session-specific snapshots. If
generation fails for a contextual PRACTICE session, creation returns an
explicit provider error; other sessions can fall back to approved question
bank entries as they are requested. Mock-test questions are selected from the
test's saved version and snapshotted as delivered. ([`generate_questions`,
`_with_provider_fallback`](../backend/app/services/interview_llm.py),
`create_session`, `_next_bank_question`, `next_question` in
[`interview_studio.py`](../backend/app/services/interview_studio.py))

`POST /start` changes CREATED to IN_PROGRESS and sets `started_at` and
`expires_at`; the standard limit is 20 minutes. Assessment TEXT/VIDEO cannot
start until proctoring consent is recorded. ([`start_session`,
`acknowledge_proctoring_consent`](../backend/app/services/interview_studio.py),
`InterviewSessionCreate` in
[`interview.py`](../backend/app/schemas/interview.py))

### b. Asking a question

The frontend calls `POST /sessions/{id}/next-question`; the service returns
the next unanswered stored question, or creates one from the bank/mock-test
version when needed. Hints are included for PRACTICE and hidden for
ASSESSMENT. The frontend displays one question at a time. ([`get_next_interview_question`](../backend/app/api/v1/interviews.py),
`next_question`, `_question_view`, `_next_bank_question` in
[`interview_studio.py`](../backend/app/services/interview_studio.py),
[`InterviewSessionPage`](../frontend/src/pages/interviews/InterviewSessionPage.tsx))

In VOICE mode, `VoiceRoom` speaks the question with browser
`speechSynthesis`, unless muted; students can stop or replay it. The Record
answer control is disabled during TTS, and recording also cancels speech.
VIDEO mode uses the same voice-answer component beside a static interviewer
avatar; generated interviewer video was not found. ([`VoiceRoom`](../frontend/src/components/interviews/VoiceRoom.tsx),
[`VideoInterviewRoom`](../frontend/src/components/interviews/VideoInterviewRoom.tsx))

### c. Answering by voice

The UI asks for voice consent, requests microphone access with echo
cancellation, noise suppression, automatic gain control, and mono channel
constraints, offers input-device selection and a live level meter, and uses
MediaRecorder with a supported WebM/Opus or MP4 type. It gathers chunks until
the user stops, rejects recordings under one second or 1 KiB, and lets the
student review/edit the transcript before submitting it. Browser
SpeechRecognition is also offered as an alternate input path and uses
`en-US`. ([`VoiceRoom`](../frontend/src/components/interviews/VoiceRoom.tsx))

The multipart upload goes to
`POST /api/v1/interviews/sessions/{id}/audio` with `question_id` and audio.
The backend verifies ownership, active state, voice/video mode, feature flags,
and that the question is current. It commits before calling the speech service,
so the STT request does not hold that transaction open. It validates media
type, emptiness, maximum 10 MiB size, and duration (default maximum 180
seconds), then logs content type, size, and measured duration. ([`transcribe_interview_audio`](../backend/app/api/v1/interviews.py),
`transcribe_voice_answer` in
[`interview_studio.py`](../backend/app/services/interview_studio.py),
[`transcribe_audio_clip`](../backend/app/services/interview_voice.py),
`Settings` in [`config.py`](../backend/app/core/config.py))

`ffprobe` measures duration; `ffmpeg` decodes/converts the clip to 16 kHz
mono WAV without silence trimming. The STT request passes the configured
language (default `en-IN`, empty value falls back to `en-US`), a technical
vocabulary prompt, and the current question as a recognition hint. Empty
transcripts and provider/conversion failures become explicit API errors.
Optional LLM correction is off by default, receives question plus raw
transcript when enabled, and returns raw text if correction fails or is not
conservative. ([`_audio_duration`, `_convert_audio_to_wav`,
`InterviewSTTProvider`, `_correct_transcript`, `transcribe_audio_clip`](../backend/app/services/interview_voice.py),
`transcribe_voice_answer` in
[`interview_studio.py`](../backend/app/services/interview_studio.py))

The response contains corrected/review transcript, raw transcript, duration,
pause count, and a signed duration token bound to student/session/question.
The UI appends each new transcript to the current text. The answer is only
persisted after the student submits it; the raw transcript has no separate
database column. ([`InterviewAudioTranscriptView`](../backend/app/schemas/interview.py),
`create_audio_duration_token`, `verify_audio_delivery_metrics_token` in
[`interview_voice.py`](../backend/app/services/interview_voice.py),
`transcribe`, `submitAnswer` in
[`VoiceRoom`](../frontend/src/components/interviews/VoiceRoom.tsx) and
[`InterviewSessionPage`](../frontend/src/pages/interviews/InterviewSessionPage.tsx),
[`InterviewAnswer`](../backend/app/models/interview_studio.py))

The setup consent is stored on the session. The separate VoiceRoom recording
checkbox is client-side; a separate persisted voice-consent endpoint/model was
not found. Video recording has its own server-recorded, versioned consent and
storage consent. ([`InterviewSetupPage`](../frontend/src/pages/interviews/InterviewSetupPage.tsx),
`InterviewSessionCreate` in
[`interview.py`](../backend/app/schemas/interview.py),
`InterviewSession`, `InterviewConsent` in
[`interview_studio.py`](../backend/app/models/interview_studio.py),
`acknowledge_recording_consent`, `set_video_storage_consent` in
[`interview_video.py`](../backend/app/services/interview_video.py))

### d. Answering by text and submitting

Text answers are entered in a textarea; all answers are trimmed, must be
non-empty, and are limited to 5,000 characters. Voice/video answers also send
the signed audio-duration token, which the backend verifies before recording
duration, word count, speaking pace, fillers, and long pauses. ([`InterviewAnswerSubmit`](../backend/app/schemas/interview.py),
`submitAnswer` in
[`InterviewSessionPage`](../frontend/src/pages/interviews/InterviewSessionPage.tsx),
`submit_answer` in
[`interview_studio.py`](../backend/app/services/interview_studio.py))

Submission creates an `InterviewAnswer` and pending evaluation. ASSESSMENT
submissions are unique per question; PRACTICE can resubmit, and older
evaluations for that question are superseded. The student answer remains saved
if later evaluation fails. ([`submit_answer`](../backend/app/services/interview_studio.py),
`InterviewAnswer`, `InterviewEvaluation` in
[`interview_studio.py`](../backend/app/models/interview_studio.py))

### e. Evaluation

ASSESSMENT evaluation is queued when the student completes the session. The
worker claims pending evaluations, selects the latest answer per question,
and evaluates them in a batch. The LLM prompt requests 0–10 relevance,
technical-correctness, completeness, communication, and structure scores,
plus concise feedback, strengths, improvements, and suggested answers. The
attempt report prompt requests a 0–100 overall score, summary, top strengths,
top improvements, and next steps. Schema validation rejects malformed output
and hiring-decision language. ([`complete_session`,
`_claim_pending_evaluation_batch`, `_process_attempt_evaluation_batch` in
`interview_studio.py`](../backend/app/services/interview_studio.py),
`evaluate_attempt_with_usage`, `_attempt_messages` in
[`interview_llm.py`](../backend/app/services/interview_llm.py),
`InterviewAttemptLLMResponse`, `InterviewAttemptReport` in
[`interview.py`](../backend/app/schemas/interview.py))

PRACTICE evaluates each submitted answer asynchronously. It requests six
0–10 dimensions (technical knowledge, correctness, problem solving,
communication, practical understanding, question comprehension), feedback,
strengths/gaps, a suggested answer, an in-character interviewer reply, and
possibly an adaptive follow-up. Once answer evaluations finish, a report call
can write the summary and study plan. The report score and component scores
are calculated from saved dimensions; if no answer could be evaluated, the
report can be completed with a static “scores unavailable” summary rather
than invented scores. ([`_process_practice_answer`,
`_process_pending_practice_report`, `_finish_report_if_ready` in
[`interview_studio.py`](../backend/app/services/interview_studio.py),
`evaluate_practice_answer_with_usage`, `generate_practice_report` in
[`interview_llm.py`](../backend/app/services/interview_llm.py))

Batch requests estimate tokens, enforce a prompt ceiling, keep a 10% TPM
safety margin, use configured per-provider TPM/concurrency, trim oversized
answers/rubrics, split oversized attempts into chunks, and re-ask missing
answer results. Provider calls use configured timeouts and can fall through
configured providers; invalid schema output gets one stricter retry per
provider. The application stores reported prompt/completion tokens and retry
counts, but a currency cost calculation was not found. ([`_estimate_tokens`,
`_batch_provider_order`, `_batch_request_fits`, `evaluate_attempt_with_usage`,
`_with_provider_fallback`](../backend/app/services/interview_llm.py),
`Settings` in [`config.py`](../backend/app/core/config.py),
[`InterviewStudioUsageEvent`](../backend/app/models/interview_studio.py))

If evaluation fails, saved answers remain and the report exposes failure
status; students can retry. A practice report can include completed answers
alongside not-evaluated answers. An assessment attempt does not show a partial
overall score when its evaluation fails. The `deterministic_overall_score`
helper exists. The normal assessment batch stores the LLM report; when all
evaluation rows are complete but the report is still pending,
`_finish_report_if_ready` can complete it through `_complete_report`, which
uses the deterministic score helper. Provider failures instead mark an
assessment report failed; that path does not create a deterministic score.
([`retry_evaluation`,
`_finish_report_if_ready`, `_process_attempt_evaluation_batch`,
`_complete_report`, `_process_pending_practice_report`](../backend/app/services/interview_studio.py),
[`InterviewReportPage`](../frontend/src/pages/interviews/InterviewReportPage.tsx))

### f. Report

`InterviewReport` persists status, scores, rubric/skill summaries, narrative
feedback, answer count, failure state, practice details, and timestamps.
`GET /sessions/{id}/report` returns a typed report with per-answer reviews,
evaluation counts, voice/video metrics, and proctoring summary where
applicable. The frontend polls while evaluation is pending and displays
retry/retake controls. ([`InterviewReport`](../backend/app/models/interview_studio.py),
[`_report_view`, `get_report`, `complete_session`](../backend/app/services/interview_studio.py),
`InterviewReportView` in
[`interview.py`](../backend/app/schemas/interview.py),
[`InterviewReportPage`](../frontend/src/pages/interviews/InterviewReportPage.tsx))

### g. History, opening, retaking, and deleting

History calls `GET /sessions`, then fetches reports for attempts that have
reached evaluation/report states. It keeps an account-keyed in-memory result
visible during revalidation, cancels stale requests, times out at 15 seconds,
and provides Retry and “No attempts yet” states. Backend `list_sessions()`
selects only the columns needed by the response; it does not select optional
`practice_context`. ([`InterviewHistoryPage`](../frontend/src/pages/interviews/InterviewHistoryPage.tsx),
`listInterviewSessions`, `getInterviewReport`, `INTERVIEW_HISTORY_TIMEOUT_MS`
in [`interviewService.ts`](../frontend/src/services/interviewService.ts),
`list_sessions` in
[`interview_studio.py`](../backend/app/services/interview_studio.py))

History opens a report when available, routes unfinished sessions back to the
session page, and starts a retake using the prior session ID. Mock-test
retakes are constrained to the same test version. Deleting a session removes
the session's dependent database rows through cascades and queues recording
storage deletion so external-file cleanup can retry. ([`InterviewHistoryPage`](../frontend/src/pages/interviews/InterviewHistoryPage.tsx),
`create_session`, `create_mock_test_session`, `delete_session` in
[`interview_studio.py`](../backend/app/services/interview_studio.py),
`_mark_for_deletion`, `process_recording_deletions` in
[`interview_video.py`](../backend/app/services/interview_video.py),
`InterviewSession`, `InterviewRecordingDeletion` in
[`interview_studio.py`](../backend/app/models/interview_studio.py))

### h. Practice mode, video, and proctoring

Practice mode provides hints and per-answer coaching while withholding scores
until the report; students can resubmit and receive adaptive follow-up
questions. Assessment hides hints and in-progress feedback and accepts one
answer per question. ([`InterviewSessionPage`](../frontend/src/pages/interviews/InterviewSessionPage.tsx),
`_question_view`, `submit_answer`, `_process_practice_answer` in
[`interview_studio.py`](../backend/app/services/interview_studio.py))

Proctoring is browser-side event monitoring for tab visibility, window focus,
fullscreen exits, clipboard/context-menu/drag/drop events, and restricted
shortcuts. Events carry timestamps and question index; focus-return events can
include time away. The active UI guard is enabled for non-practice TEXT/VIDEO
sessions, not VOICE. Reaching the configured violation threshold terminates
non-practice sessions. The UI explicitly warns that this can be bypassed and
is not proof of misconduct; no screen content is recorded. ([`useProctoring`](../frontend/src/hooks/useProctoring.ts),
[`ProctorGuard`](../frontend/src/components/interviews/ProctorGuard.tsx),
`record_proctoring_event`, `get_proctoring_summary` in
[`interview_studio.py`](../backend/app/services/interview_studio.py))

VIDEO mode previews local camera/microphone and supports voice/text answers.
Recording is off unless explicitly started after separate recording and
storage consent. The client sends chunks, the backend validates/assembles
them, and recordings can be streamed privately, deleted, retried, and expired
under retention settings. The interviewer is a static avatar; automated
facial, emotion, honesty, appearance, or hiring analysis was not found.
([`VideoInterviewRoom`](../frontend/src/components/interviews/VideoInterviewRoom.tsx),
`create_recording`, `upload_recording_chunk`, `finalize_recording`,
`open_recording`, `delete_recording`, `expire_video_recordings` in
[`interview_video.py`](../backend/app/services/interview_video.py))

### i. Sequence diagram

```mermaid
sequenceDiagram
  actor Student
  participant UI as React Studio
  participant API as FastAPI interviews routes
  participant DB as PostgreSQL
  participant LLM as Configured LLM
  participant STT as Configured STT
  participant Worker as Evaluation worker

  Student->>UI: Configure attempt and consent
  UI->>API: POST /interviews/sessions
  API->>DB: Validate limits and create session
  API->>LLM: Generate contextual questions
  LLM-->>API: Validated question JSON
  API->>DB: Save question snapshots
  API-->>UI: Session
  UI->>API: POST /sessions/{id}/start
  UI->>API: POST /sessions/{id}/next-question
  API-->>UI: Current question
  opt Voice or video answer
    Student->>UI: Record, stop, review transcript
    UI->>API: POST /sessions/{id}/audio
    API->>STT: 16 kHz mono WAV + language/prompt
    STT-->>API: Raw transcript and segments
    API-->>UI: Transcript + duration token
  end
  Student->>UI: Review/edit and submit answer
  UI->>API: POST /sessions/{id}/answers
  API->>DB: Save answer and pending evaluation
  opt Practice coaching
    Worker->>DB: Claim latest answer
    Worker->>LLM: Evaluate and possibly adapt next question
    LLM-->>Worker: Validated coaching result
    Worker->>DB: Save evaluation
  end
  Student->>UI: Complete attempt
  UI->>API: POST /sessions/{id}/complete
  API->>DB: Queue report/evaluations
  Worker->>LLM: Batch assessment or practice report
  LLM-->>Worker: Validated result
  Worker->>DB: Persist report
  UI->>API: GET /sessions/{id}/report
  API-->>UI: Report and answer reviews
```

The routes, service transitions, and worker/provider calls shown here are
implemented in the interview API, service, and LLM adapter. ([`interviews.py`](../backend/app/api/v1/interviews.py),
[`interview_studio.py`](../backend/app/services/interview_studio.py),
[`interview_llm.py`](../backend/app/services/interview_llm.py),
[`interview_voice.py`](../backend/app/services/interview_voice.py))

## 5. Cross-cutting concerns

### Authentication and authorization

All student Interview Studio routes use `require_roles(UserRole.STUDENT)`;
admin interview routes have an `ADMIN` router dependency. Frontend Studio
pages are also inside `ProtectedRoute` for `STUDENT`. Session services scope
reads and mutations to the authenticated student and return not-found for
another student's session. ([`interviews.py`](../backend/app/api/v1/interviews.py),
[`interview_studio_admin.py`](../backend/app/api/v1/interview_studio_admin.py),
`_owned_session` in
[`interview_studio.py`](../backend/app/services/interview_studio.py),
[`App.tsx`](../frontend/src/App.tsx))

### Rate limiting

`SecurityMiddleware` skips WebSockets and health endpoints. Defaults are 300
requests per 60 seconds for the general user/IP bucket and 10 per 60 seconds
for strict authentication routes. Interview audio has its own 5-per-minute
user/IP bucket; POST answer, complete, and evaluation-retry operations have
operation-specific buckets using the general configured limit; video chunks
also use a user/IP bucket. Authenticated admin Studio GETs are explicitly
exempted by assigning an empty key list. The backend can use in-memory
process-local state or Redis. ([`SecurityMiddleware`, `_interview_audio_route`,
`_interview_ai_operation`, `_interview_video_chunk_route`](../backend/app/middleware/security.py),
`Settings` in [`config.py`](../backend/app/core/config.py))

The middleware also rejects oversized audio/video requests when a
`Content-Length` header exceeds the configured body limit plus 64 KiB; the
endpoint/service still performs the definitive size validation. ([`SecurityMiddleware`](../backend/app/middleware/security.py),
`transcribe_interview_audio` in
[`interviews.py`](../backend/app/api/v1/interviews.py),
`upload_recording_chunk` in
[`interview_video.py`](../backend/app/services/interview_video.py))

### AI usage tracking

`record_ai_usage_event()` adds metadata-only LLM events. Evaluation workers
also record status, duration, token counts, retries, provider/model, error
code, HTTP status, and optional session/answer IDs. STT events record
success/failure, duration, and audio seconds. No answer or transcript text is
written into these usage-event constructors. A currency cost field or
calculation was not found. ([`record_ai_usage_event`](../backend/app/services/ai_usage.py),
`_add_llm_usage_event`, `transcribe_voice_answer` in
[`interview_studio.py`](../backend/app/services/interview_studio.py),
`InterviewStudioUsageEvent`](../backend/app/models/interview_studio.py))

### Errors, timeouts, and fallbacks

Provider errors are normalized to public error codes; answer data stays
persisted and failed evaluation can be retried. LLM request timeout defaults
to 12 seconds per HTTP request; STT timeout defaults to 45 seconds; audio
probing and conversion have their own subprocess timeouts. These are not a
single end-to-end request deadline when providers/fallbacks run sequentially.
([`InterviewLLMProvider`](../backend/app/services/interview_llm.py),
[`InterviewSTTProvider`, `_audio_duration`, `_convert_audio_to_wav`](../backend/app/services/interview_voice.py),
`submit_answer`, `retry_evaluation` in
[`interview_studio.py`](../backend/app/services/interview_studio.py),
[`config.py`](../backend/app/core/config.py))

The history page and its list/report API calls use a 15-second timeout; loading
state is cleared in `finally`, and an error state offers Retry. Question
generation can use bank questions as a fallback outside contextual practice;
assessment provider failures do not have a deterministic fallback score.
([`InterviewHistoryPage`](../frontend/src/pages/interviews/InterviewHistoryPage.tsx),
[`interviewService.ts`](../frontend/src/services/interviewService.ts),
`create_session`, `_process_attempt_evaluation_batch` in
[`interview_studio.py`](../backend/app/services/interview_studio.py))

### Privacy and retained data

- The setup notice says answers may be sent to configured AI providers.
  Question-generation context can include role, level, skills, and the
  student's profile name; evaluation requests include question, rubric, and
  answer text. ([`InterviewSetupPage`](../frontend/src/pages/interviews/InterviewSetupPage.tsx),
  `create_session` in
  [`interview_studio.py`](../backend/app/services/interview_studio.py),
  `generate_questions`, `evaluate_attempt_with_usage` in
  [`interview_llm.py`](../backend/app/services/interview_llm.py))
- Audio clips are converted and sent to the configured STT provider; this
  path does not create an audio-file database/storage record. The raw
  transcript is returned to the browser but is not a separate persisted
  database field. Optional post-processing sends the question and raw
  transcript to the configured LLM. ([`transcribe_audio_clip`, `_correct_transcript`](../backend/app/services/interview_voice.py),
  [`InterviewAnswer`](../backend/app/models/interview_studio.py),
  [`VoiceRoom`](../frontend/src/components/interviews/VoiceRoom.tsx))
- Submitted answer text, evaluation, reports, proctoring metadata, and
  consents are persisted. Optional video recording is stored only after
  separate consent; the user can delete it, and retention cleanup is
  implemented. ([Studio models](../backend/app/models/interview_studio.py),
  [`interview_video.py`](../backend/app/services/interview_video.py),
  `_interview_video_retention_worker` in
  [`main.py`](../backend/app/main.py))
- TTS and browser SpeechRecognition use browser APIs. The application code
  does not specify whether a given browser sends its speech processing to a
  vendor. ([`VoiceRoom`](../frontend/src/components/interviews/VoiceRoom.tsx))

## 6. API reference

Paths below are relative to `/api/v1`; prepend `/api/v1` to each path to get
the full HTTP path. Student Studio routes require an authenticated STUDENT;
admin routes require an authenticated ADMIN. The `Auth` column states the
required role for each route. “No body” means the route does not declare a
request body. The route and response types below are taken from the FastAPI
decorators and handler signatures. ([`interviews.py`](../backend/app/api/v1/interviews.py),
[`interview_studio_admin.py`](../backend/app/api/v1/interview_studio_admin.py),
`api_router` in [`router.py`](../backend/app/api/v1/router.py))

### Student routes

| Method and path | Request | Response | Auth | Handler |
|---|---|---|---|---|
| `GET /interviews/provider-status` | No body | `{available, retry_after_seconds}` | STUDENT | [`get_student_interview_provider_status`](../backend/app/api/v1/interviews.py) |
| `GET /interviews/video-recording-policy` | No body | `{retention_days, storage_backend}` | STUDENT | [`get_student_video_recording_policy`](../backend/app/api/v1/interviews.py) |
| `GET /interviews/mock-tests/recommendation` | No body | `MockTestRecommendationView` | STUDENT | [`get_mock_test_recommendation`](../backend/app/api/v1/interviews.py) |
| `GET /interviews/mock-tests` | Query: `category`, `difficulty`, `format` | `list[MockTestView]` | STUDENT | [`get_mock_tests`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/mock-tests/{test_id}/attempts` | `MockTestAttemptCreate` | `InterviewSessionView` (201) | STUDENT | [`create_mock_test_attempt`](../backend/app/api/v1/interviews.py) |
| `GET /interviews/mock-tests/{test_id}/attempts` | No body | `list[MockTestAttemptSummary]` | STUDENT | [`get_mock_test_attempts`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/mock-tests/{test_id}/compare` | `MockTestComparisonRequest` (`attempt_ids`, 2–10 unique IDs) | `MockTestComparisonView` | STUDENT | [`compare_interview_test_attempts`](../backend/app/api/v1/interviews.py) |
| `GET /interviews/mock-tests/{test_id}` | No body | `MockTestDetailView` | STUDENT | [`get_mock_test`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions` | `InterviewSessionCreate` | `InterviewSessionView` (201) | STUDENT | [`create_interview_session`](../backend/app/api/v1/interviews.py) |
| `GET /interviews/sessions` | No body | `list[InterviewSessionView]` | STUDENT | [`get_interview_sessions`](../backend/app/api/v1/interviews.py) |
| `GET /interviews/sessions/{session_id}` | No body | `{session, answered_question_count}` | STUDENT | [`get_interview_session`](../backend/app/api/v1/interviews.py) |
| `GET /interviews/sessions/{session_id}/answers` | No body | `list[InterviewAnswerRecord]` | STUDENT | [`get_interview_answers`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/proctoring-consent` | No body | `InterviewSessionView` | STUDENT | [`post_interview_proctoring_consent`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/proctoring-events` | `InterviewProctoringEventCreate` | `InterviewProctoringEventResult` | STUDENT | [`post_interview_proctoring_event`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/start` | No body | `InterviewSessionView` | STUDENT | [`start_interview_session`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/next-question` | No body | `InterviewNextQuestionView` | STUDENT | [`get_next_interview_question`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/answers` | `InterviewAnswerSubmit` | `InterviewAnswerView` | STUDENT | [`submit_interview_answer`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/audio` | Multipart: `question_id`, `audio` file | `InterviewAudioTranscriptView` | STUDENT | [`transcribe_interview_audio`](../backend/app/api/v1/interviews.py) |
| `GET /interviews/sessions/{session_id}/recordings` | No body | `InterviewVideoRecordingState` | STUDENT | [`get_interview_recording_state`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/recordings/consent` | `InterviewRecordingConsentRequest` | `InterviewRecordingConsentView` | STUDENT | [`acknowledge_interview_recording_consent`](../backend/app/api/v1/interviews.py) |
| `PUT /interviews/sessions/{session_id}/recordings/storage-consent` | `InterviewVideoStorageConsentRequest` | `{acknowledged, acknowledged_at}` | STUDENT | [`update_interview_video_storage_consent`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/recordings` | No body | `InterviewRecordingView` (201) | STUDENT | [`create_interview_recording`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/recordings/{recording_id}/chunks` | Multipart: `chunk_index`, `chunk` file | `InterviewVideoChunkResult` | STUDENT | [`upload_interview_recording_chunk`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/recordings/{recording_id}/finalize` | No body | `InterviewRecordingView` | STUDENT | [`finalize_interview_recording`](../backend/app/api/v1/interviews.py) |
| `GET /interviews/sessions/{session_id}/recordings/{recording_id}/content` | Optional `Range` header | Video byte stream (`200`/`206`) | STUDENT | [`stream_interview_recording`](../backend/app/api/v1/interviews.py) |
| `DELETE /interviews/sessions/{session_id}/recordings/{recording_id}` | No body | Empty (`204`, or `202` if deletion remains pending) | STUDENT | [`delete_interview_recording`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/recordings/{recording_id}/retry` | No body | `InterviewRecordingView` (202) | STUDENT | [`retry_interview_recording_upload`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/complete` | No body | `InterviewReportView` | STUDENT | [`complete_interview_session`](../backend/app/api/v1/interviews.py) |
| `GET /interviews/sessions/{session_id}/report` | No body | `InterviewReportView` | STUDENT | [`get_interview_report`](../backend/app/api/v1/interviews.py) |
| `POST /interviews/sessions/{session_id}/evaluation/retry` | No body | `InterviewEvaluationRetryView` (202) | STUDENT | [`retry_interview_evaluation`](../backend/app/api/v1/interviews.py) |
| `DELETE /interviews/sessions/{session_id}` | No body | Empty (204) | STUDENT | [`delete_interview_session`](../backend/app/api/v1/interviews.py) |

Two legacy student aliases remain mounted: `GET
/interview-sessions/{session_id}/answers` and `POST
/interview-sessions/{session_id}/proctoring-events`. They use the same
handlers and response/request schemas as the corresponding current routes;
their auth requirement is STUDENT.
([`legacy_router` and endpoint decorators](../backend/app/api/v1/interviews.py),
`api_router` in [`router.py`](../backend/app/api/v1/router.py))

### Admin routes

All routes have an ADMIN router-level dependency. `QuestionCreate`,
`QuestionUpdate`, `MockTestCreate`, `MockTestUpdate`, `CategoryCreate`,
`LabelUpdate`, and `InterviewStudioSettingsUpdate` are request schemas in
`schemas/interview_admin.py`. Response shapes are route signatures or
service-defined dictionaries where the route does not declare a response
model. ([`interview_studio_admin.py`](../backend/app/api/v1/interview_studio_admin.py),
[`interview_admin.py`](../backend/app/schemas/interview_admin.py))

| Method and path | Request | Response | Auth | Handler |
|---|---|---|---|---|
| `GET /admin/interview-studio/questions` | Query: `search`, `category`, `difficulty`, `review_status`, `active`, `limit` (1–200), `offset` | Dictionary with question page data | ADMIN | [`get_questions`](../backend/app/api/v1/interview_studio_admin.py) |
| `POST /admin/interview-studio/questions` | `QuestionCreate` | Question dictionary (201) | ADMIN | [`post_question`](../backend/app/api/v1/interview_studio_admin.py) |
| `PATCH /admin/interview-studio/questions/{question_id}` | `QuestionUpdate` | Question dictionary | ADMIN | [`patch_question`](../backend/app/api/v1/interview_studio_admin.py) |
| `POST /admin/interview-studio/questions/{question_id}/approve` | No body | Question dictionary | ADMIN | [`post_approve_question`](../backend/app/api/v1/interview_studio_admin.py) |
| `POST /admin/interview-studio/questions/import` | CSV text body | `{"imported": count}` | ADMIN | [`post_import_questions`](../backend/app/api/v1/interview_studio_admin.py) |
| `GET /admin/interview-studio/tests` | Query: `category` | Test dictionary | ADMIN | [`get_tests`](../backend/app/api/v1/interview_studio_admin.py) |
| `POST /admin/interview-studio/tests` | `MockTestCreate` | Test dictionary (201) | ADMIN | [`post_test`](../backend/app/api/v1/interview_studio_admin.py) |
| `PUT /admin/interview-studio/tests/{test_id}` | `MockTestUpdate` | Test dictionary | ADMIN | [`put_test`](../backend/app/api/v1/interview_studio_admin.py) |
| `GET /admin/interview-studio/taxonomy` | No body | `{categories, difficulties: []}` | ADMIN | [`get_taxonomy`](../backend/app/api/v1/interview_studio_admin.py) |
| `POST /admin/interview-studio/taxonomy/categories` | `CategoryCreate` | Category dictionary (201) | ADMIN | [`post_category`](../backend/app/api/v1/interview_studio_admin.py) |
| `PATCH /admin/interview-studio/taxonomy/categories/{category_id}` | `LabelUpdate` | Category dictionary | ADMIN | [`patch_category`](../backend/app/api/v1/interview_studio_admin.py) |
| `PATCH /admin/interview-studio/taxonomy/difficulties/{code}` | `LabelUpdate` | Difficulty dictionary | ADMIN | [`patch_difficulty`](../backend/app/api/v1/interview_studio_admin.py) |
| `GET /admin/interview-studio/settings` | No body | Settings dictionary | ADMIN | [`get_interview_settings`](../backend/app/api/v1/interview_studio_admin.py) |
| `GET /admin/interview-studio/provider-status` | No body | Provider status dictionary | ADMIN | [`get_interview_llm_status`](../backend/app/api/v1/interview_studio_admin.py) |
| `GET /admin/interview-studio/provider-diagnostics` | No body | `{providers: [...]}` sanitized diagnostics | ADMIN | [`diagnose_interview_llm_providers`](../backend/app/api/v1/interview_studio_admin.py) |
| `PATCH /admin/interview-studio/settings` | `InterviewStudioSettingsUpdate` | Settings dictionary | ADMIN | [`patch_interview_settings`](../backend/app/api/v1/interview_studio_admin.py) |
| `GET /admin/interview-studio/analytics` | Query: `days` (1–90, default 30) | Analytics dictionary | ADMIN | [`get_interview_analytics`](../backend/app/api/v1/interview_studio_admin.py) |
| `GET /admin/interview-studio/failures` | Query: `days` (7/30/90), provider, error category, limit, offset | Failure-monitor dictionary | ADMIN | [`get_interview_failures`](../backend/app/api/v1/interview_studio_admin.py) |
| `POST /admin/interview-studio/failures/retry` | Query: `limit` (1–20, default 10) | Retry count dictionary (202) | ADMIN | [`post_retry_failed_evaluations`](../backend/app/api/v1/interview_studio_admin.py) |
| `GET /admin/interview-studio/audit` | Query: action, limit, offset | Audit-event list | ADMIN | [`get_interview_audit`](../backend/app/api/v1/interview_studio_admin.py) |

### Other interview-related API routes

These are platform interview scheduling, WebRTC signaling, and an older
internship-specific mock-interview feature. They are separate from Interview
Studio, but are included here because they are interview-related routes
registered under `/api/v1`. ([`communication.py`](../backend/app/api/v1/communication.py),
[`ai.py`](../backend/app/api/v1/ai.py), [`ws.py`](../backend/app/api/v1/ws.py))

| Method and path | Request | Response | Auth | Handler |
|---|---|---|---|---|
| `POST /applications/{application_id}/interviews` | `InterviewCreate` | `InterviewResponse` (201) | COMPANY | [`schedule_interview`](../backend/app/api/v1/communication.py) |
| `GET /applications/{application_id}/interviews` | No body | `list[InterviewResponse]` | STUDENT or COMPANY with access to application | [`list_interviews`](../backend/app/api/v1/communication.py) |
| `GET /interviews`, `GET /interviews/my` (aliases) | No body | `list[InterviewResponse]` | Authenticated user | [`list_my_interviews`](../backend/app/api/v1/communication.py) |
| `GET /company/interviews` | No body | List of interview dictionaries | COMPANY | [`list_company_interviews`](../backend/app/api/v1/communication.py) |
| `PATCH /interviews/{interview_id}` | `InterviewUpdate` | `InterviewResponse` | STUDENT or COMPANY participant | [`update_interview`](../backend/app/api/v1/communication.py) |
| `PATCH /interviews/{interview_id}/feedback` | `InterviewFeedbackUpdate` | `InterviewFeedbackResponse` | COMPANY | [`update_interview_feedback`](../backend/app/api/v1/communication.py) |
| `PATCH /interviews/invites/read` | No body | Empty (`204`) | STUDENT | [`mark_interview_invites_read`](../backend/app/api/v1/communication.py) |
| `GET /ai/internships/{internship_id}/mock-interview` | No body | `{internship_id, job_title, questions}` | STUDENT | [`get_mock_interview`](../backend/app/api/v1/ai.py) |
| `POST /ai/mock-interview/evaluate` | `EvaluateAnswerRequest` (`question`, `answer`, optional `rubric`) | Evaluation dictionary | STUDENT | [`evaluate_answer`](../backend/app/api/v1/ai.py) |
| `WS /ws/video-signal/{interview_id}` | WebSocket JSON signaling messages; access token in `token` query parameter | Relayed peer signaling messages | Valid access token; user must be the application student or `interview.scheduled_by` | [`websocket_video_signal_endpoint`](../backend/app/api/v1/ws.py) |

## 7. Known issues and risks

- **History schema compatibility:** the regression test drops
  `interview_sessions.practice_context` and verifies the history endpoint
  still returns HTTP 200 with an empty list. The current projection avoids
  selecting that optional field. Databases must still apply migrations through
  the current head for the rest of the Studio schema. ([`list_sessions`](../backend/app/services/interview_studio.py),
  `test_interview_history_returns_empty_list_without_optional_migration_column`
  in [`test_interview_studio.py`](../tests/test_interview_studio.py),
  [`0060_studio_schema_repair`](../backend/alembic/versions/0060_studio_schema_repair.py))
- **Admin difficulty taxonomy response:** `GET /admin/interview-studio/taxonomy`
  currently returns an empty `difficulties` array even though a difficulty
  update route exists; difficulty options are therefore not supplied by that
  endpoint. ([`list_taxonomy`, `update_difficulty`](../backend/app/services/interview_studio_admin.py),
  [`get_taxonomy`, `patch_difficulty`](../backend/app/api/v1/interview_studio_admin.py))
- **Transcription quality is not guaranteed by code:** model, microphone,
  room noise, browser capture, and provider behavior affect output. Tests
  verify conversion/request shape with mocks, and the sample-WAV route test
  stubs transcription; they do not prove accuracy of a real 10-second
  recording against a live provider. Browser SpeechRecognition uses
  `en-US`, independently of the server's `INTERVIEW_STT_LANGUAGE`. ([`VoiceRoom`](../frontend/src/components/interviews/VoiceRoom.tsx),
  [`interview_voice.py`](../backend/app/services/interview_voice.py),
  `test_stt_converts_sample_audio_and_sends_language_and_vocabulary_prompt`
  in [`test_interview_voice.py`](../tests/test_interview_voice.py),
  `test_voice_upload_of_sample_wav_returns_a_non_empty_transcript` in
  [`test_interview_studio.py`](../tests/test_interview_studio.py))
- **Deployment variable forwarding:** the Compose file forwards legacy
  interview LLM settings but does not forward all provider-specific
  `LLM_PROVIDERS`/`GROQ_*`/`GEMINI_*`/`OPENROUTER_*` values, nor
  `INTERVIEW_STT_LANGUAGE` and `INTERVIEW_STT_POSTPROCESS_ENABLED`. The
  settings defaults still apply inside the container; custom `.env` values
  for omitted variables will not automatically be passed through by this
  Compose file. ([`docker-compose.yml`](../doc/docker-compose.yml),
  [`Settings`](../backend/app/core/config.py),
  [`.env.example`](../.env.example))
- **External binaries/providers:** STT needs `ffprobe`, `ffmpeg`, credentials,
  and network access. The checked-in `doc/Dockerfile` installs FFmpeg, but
  local runtime availability and provider credentials are environment
  dependent. ([`Dockerfile`](../doc/Dockerfile),
  [`interview_voice.py`](../backend/app/services/interview_voice.py),
  [`config.py`](../backend/app/core/config.py))
- **Request duration:** LLM timeout applies per provider request. Sequential
  fallback/retries can take longer than one timeout; the history view has an
  explicit 15-second bound, but no single end-to-end timeout for session
  creation or the complete evaluation worker was found. ([`InterviewLLMProvider`](../backend/app/services/interview_llm.py),
  [`InterviewHistoryPage`](../frontend/src/pages/interviews/InterviewHistoryPage.tsx),
  [`interviewService.ts`](../frontend/src/services/interviewService.ts))
- **Practice generation and database transaction:** `create_session()` flushes
  the new session, awaits external question generation, and commits afterward.
  This means its request-scoped database session/transaction can span the
  provider call; this differs from the voice transcription path, which commits
  before STT. ([`create_session`, `transcribe_voice_answer`](../backend/app/services/interview_studio.py))
- **WebSocket disconnect tracebacks:** the chat endpoint now treats
  `WebSocketDisconnect` as normal, guards sends with `safe_send`, and removes
  the socket in `finally`; dead peers are pruned per connection during
  broadcasts. The React hook shares one connection for subscribers, cancels
  timers on disposal, and reconnects with capped exponential backoff.
  ([`safe_send`, `ConnectionManager`, `websocket_chat_endpoint`](../backend/app/api/v1/ws.py),
  [`useWebSocketChat`](../frontend/src/lib/useWebSocketChat.ts),
  `test_chat_websocket_disconnect_before_authentication_is_clean` and
  `test_chat_websocket_disconnect_during_authentication_reply_is_clean` in
  [`test_websocket_auth.py`](../tests/test_websocket_auth.py))
- **Proctoring is client-side:** browser event handlers can be bypassed; the
  code itself warns events are review flags, not proof. Server-side event
  recording and thresholds do not make the browser monitor tamper-proof.
  ([`useProctoring`](../frontend/src/hooks/useProctoring.ts),
  `record_proctoring_event` in
  [`interview_studio.py`](../backend/app/services/interview_studio.py))
- **Video deletion can be asynchronous:** storage errors create deletion-queue
  entries for retries, so a delete request may return 202 before the file has
  been physically removed. ([`delete_interview_recording`](../backend/app/api/v1/interviews.py),
  `_mark_for_deletion`, `process_recording_deletions` in
  [`interview_video.py`](../backend/app/services/interview_video.py))

## 8. How to run and test it

### Docker Compose

From the repository root, copy `.env.example` to `.env`, set a stable
development `SECRET_KEY`, then start the stack. The Compose backend builds
`doc/Dockerfile`; the container runs `alembic upgrade head` before Uvicorn.
([`10_Installation_Guide.md`](./project-documentation/10_Installation_Guide.md),
[`docker-compose.yml`](../doc/docker-compose.yml),
[`Dockerfile`](../doc/Dockerfile))

```powershell
Copy-Item .env.example .env
# Edit .env and set SECRET_KEY before continuing.
docker compose --env-file .env -f doc/docker-compose.yml up --build
```

The documented frontend is `http://localhost:5174`, API base is
`http://localhost:8011/api/v1`, and API docs are `http://localhost:8011/docs`.
([`10_Installation_Guide.md`](./project-documentation/10_Installation_Guide.md),
[`docker-compose.yml`](../doc/docker-compose.yml))

### Local backend and frontend

Start PostgreSQL using Compose or an equivalent service. The installation
guide's host-side flow uses a Python virtual environment, installs
`backend\requirements.txt`, applies Alembic migrations from `backend`, and
starts Uvicorn on port 8010. ([`10_Installation_Guide.md`](./project-documentation/10_Installation_Guide.md),
[`main.py`](../backend/app/main.py))

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r backend\requirements.txt
$env:DATABASE_URL = "postgresql+asyncpg://postgres:<password>@localhost:55432/internship_platform"
$env:SECRET_KEY = "<stable-long-random-development-secret>"
$env:FRONTEND_URL = "http://localhost:5174"
Set-Location backend
alembic upgrade head
python -m uvicorn app.main:app --host 127.0.0.1 --port 8010 --reload --reload-dir app
```

In another terminal, install and start the frontend with its API URL pointed
at the local backend. ([`10_Installation_Guide.md`](./project-documentation/10_Installation_Guide.md),
[`package.json`](../frontend/package.json))

```powershell
Set-Location "D:\shortfundly app\Internship Connection Platform\frontend"
npm ci
$env:VITE_API_BASE_URL = "http://localhost:8010/api/v1"
npm run dev -- --host 127.0.0.1 --port 5174
```

### Focused tests

Backend tests are in the repository-root `tests\` folder. The repository test
guide uses `MIN_TEST_COUNT=0` when narrowing the suite; the command below
selects the requested Studio, LLM batch, voice, and rate-limit modules.
([`11_Testing_Documentation.md`](./project-documentation/11_Testing_Documentation.md),
[`test_interview_studio.py`](../tests/test_interview_studio.py),
[`test_interview_llm_batch.py`](../tests/test_interview_llm_batch.py),
[`test_interview_voice.py`](../tests/test_interview_voice.py),
[`test_security_rate_limits.py`](../tests/test_security_rate_limits.py))

```powershell
$env:MIN_TEST_COUNT = "0"
python -m pytest -q tests\test_interview_studio.py tests\test_interview_llm_batch.py tests\test_interview_voice.py tests\test_security_rate_limits.py
```

Frontend tests are run with Vitest through the package script. ([`package.json`](../frontend/package.json),
[`InterviewPages.test.tsx`](../frontend/src/pages/interviews/InterviewPages.test.tsx),
[`VoiceRoom.test.tsx`](../frontend/src/components/interviews/VoiceRoom.test.tsx))

```powershell
Set-Location "D:\shortfundly app\Internship Connection Platform\frontend"
npm test -- src/pages/interviews/InterviewPages.test.tsx src/components/interviews/VoiceRoom.test.tsx
```

The route sample-WAV test asserts a non-empty transcript but replaces the
transcription function with a stub; it is a contract/regression test, not a
live-provider audio-accuracy test. ([`test_voice_upload_of_sample_wav_returns_a_non_empty_transcript`](../tests/test_interview_studio.py),
[`test_stt_converts_sample_audio_and_sends_language_and_vocabulary_prompt`](../tests/test_interview_voice.py))

## 9. Review-session preparation

### Two-minute spoken summary

“The Interview Studio is a student-only feature for practice and assessment
interviews. A student configures a role, level, skills, interview category,
mode, and consent. The backend creates a session and snapshots AI-generated
questions or later pulls approved bank/mock-test questions. It stores answers
before evaluation, so a provider outage does not erase the student's work.
Practice mode evaluates each answer and can adapt a follow-up; assessment
mode batches evaluation after completion. A background worker validates
provider output and stores report state. Voice answers are recorded in the
browser, converted server-side to 16 kHz mono WAV, transcribed by a configured
Whisper-compatible provider, and reviewed by the student before submission.
Video recording is optional and requires separate consent; video is not used
for automated appearance or emotion scoring. Reports show scores, feedback,
skills, and voice metrics where available. History is student-scoped and
supports retries, retakes, and deletion. The core trade-offs are external
provider dependence versus flexible AI features, browser-side proctoring
versus low invasiveness, and persisting answer text while not persisting
transient STT audio.” ([`InterviewSetupPage`](../frontend/src/pages/interviews/InterviewSetupPage.tsx),
`create_session`, `submit_answer`, `complete_session` in
[`interview_studio.py`](../backend/app/services/interview_studio.py),
[`interview_voice.py`](../backend/app/services/interview_voice.py),
[`interview_video.py`](../backend/app/services/interview_video.py),
[`InterviewReportPage`](../frontend/src/pages/interviews/InterviewReportPage.tsx))

### Ten likely reviewer questions

1. **How do practice and assessment differ?** Practice shows hints and
   asynchronous coaching and may accept resubmissions; assessment hides
   feedback until completion and allows one answer per question.
   ([`InterviewSessionPage`](../frontend/src/pages/interviews/InterviewSessionPage.tsx),
   `submit_answer`, `_process_practice_answer` in
   [`interview_studio.py`](../backend/app/services/interview_studio.py))
2. **Where do questions come from?** Contextual generation uses the LLM and
   stores session snapshots; bank/mock-test questions are selected from an
   approved, versioned catalog and snapshotted when delivered.
   (`generate_questions` in
   [`interview_llm.py`](../backend/app/services/interview_llm.py),
   `_next_bank_question` in
   [`interview_studio.py`](../backend/app/services/interview_studio.py))
3. **What prevents one student's report being read by another?** Student
   routes require STUDENT role and session queries scope by both session ID
   and authenticated student ID. (`student_only` in
   [`interviews.py`](../backend/app/api/v1/interviews.py),
   `_owned_session` in
   [`interview_studio.py`](../backend/app/services/interview_studio.py))
4. **What happens when an LLM call fails?** Answers remain saved, evaluations
   and reports receive failure status, and student/admin retry routes can
   queue eligible work. (`submit_answer`, `retry_evaluation` in
   [`interview_studio.py`](../backend/app/services/interview_studio.py),
   [`retry_interview_evaluation`](../backend/app/api/v1/interviews.py))
5. **How is a score computed?** Assessment answer scores and overall report
   are validated LLM output; practice dimension scores are averaged and
   scaled into report metrics. A monetary cost calculation was not found.
   (`_process_attempt_evaluation_batch`, `_process_pending_practice_report`
   in [`interview_studio.py`](../backend/app/services/interview_studio.py),
   `InterviewAttemptReport` in
   [`interview.py`](../backend/app/schemas/interview.py))
6. **Is microphone audio saved?** The transcription path converts and sends
   bytes to STT but has no audio-file persistence; only a reviewed answer
   text and derived metrics are stored on submission. (`transcribe_audio_clip`
   in [`interview_voice.py`](../backend/app/services/interview_voice.py),
   `submit_answer` in
   [`interview_studio.py`](../backend/app/services/interview_studio.py),
   `InterviewAnswer` in
   [`interview_studio.py`](../backend/app/models/interview_studio.py))
7. **Can the system guarantee full transcription accuracy?** No. It sets
   capture constraints, converts to WAV, supplies language/vocabulary hints,
   and reports provider errors; real accuracy depends on provider and audio
   conditions. The sample route test mocks the provider call.
   ([`VoiceRoom`](../frontend/src/components/interviews/VoiceRoom.tsx),
   [`interview_voice.py`](../backend/app/services/interview_voice.py),
   [`test_interview_studio.py`](../tests/test_interview_studio.py))
8. **Does video mode analyze appearance or emotion?** The inspected video
   room uses a local preview, optional private recording, and a static avatar;
   automated appearance/emotion analysis was not found. ([`VideoInterviewRoom`](../frontend/src/components/interviews/VideoInterviewRoom.tsx),
   [`interview_video.py`](../backend/app/services/interview_video.py))
9. **Is proctoring tamper-proof?** No. It is browser-side event monitoring
   with server-stored events and a threshold; the UI warns it can be bypassed
   and is not proof of misconduct. ([`useProctoring`](../frontend/src/hooks/useProctoring.ts),
   `record_proctoring_event` in
   [`interview_studio.py`](../backend/app/services/interview_studio.py))
10. **How are provider load and retries controlled?** Settings cap
    concurrency and TPM, estimate token use, apply a 10% TPM margin, constrain
    batch prompts, and use configured provider fallbacks/retries.
    ([`_batch_provider_order`, `_batch_request_fits`,
    `_with_provider_fallback`](../backend/app/services/interview_llm.py),
    [`Settings`](../backend/app/core/config.py))

### Main design decisions and trade-offs

- **Server-owned state and snapshots:** session status, question snapshots,
  answers, evaluation states, and reports are persisted, making retry/history
  possible but adding lifecycle/worker complexity.
  ([`interview_studio.py`](../backend/app/services/interview_studio.py),
  Studio ORM classes in
  [`interview_studio.py`](../backend/app/models/interview_studio.py))
- **Structured LLM output:** prompts require JSON and Pydantic validation;
  malformed results are retried or surfaced as failure rather than accepted
  as scores. This improves shape validation but does not prove semantic
  correctness. ([`interview_llm.py`](../backend/app/services/interview_llm.py),
  [`interview.py`](../backend/app/schemas/interview.py))
- **Audio review before submission:** transcription is separate from answer
  submission so users can correct text; this protects user intent but makes
  transcription quality and the review step part of the workflow.
  ([`VoiceRoom`](../frontend/src/components/interviews/VoiceRoom.tsx),
  `transcribe_voice_answer`, `submit_answer` in
  [`interview_studio.py`](../backend/app/services/interview_studio.py))
- **Optional video retention:** separate consent, private storage, retention,
  and deletion queue avoid making recording mandatory, but introduce storage
  lifecycle work. ([`VideoInterviewRoom`](../frontend/src/components/interviews/VideoInterviewRoom.tsx),
  [`interview_video.py`](../backend/app/services/interview_video.py))
- **Provider flexibility:** Groq/Gemini/OpenRouter configuration and fallback
  can improve availability, but external providers, their credentials, TPM
  limits, and latency remain operational dependencies.
  ([`InterviewLLMProvider`](../backend/app/services/interview_llm.py),
  [`config.py`](../backend/app/core/config.py))

## Could not verify from the code

- Whether production environment variables, provider credentials, database
  migrations, and storage permissions match the checked-in defaults.
- Real-provider transcript accuracy for a 10-second recording; the inspected
  sample test stubs the STT result.
- Browser-specific microphone/TTS/SpeechRecognition behavior and whether the
  browser vendor processes speech remotely.
- A production user's actual report output, score calibration, or monetary
  provider cost.
- Whether a real deletion queue has completed removal from external storage.
- A live WebSocket reconnect/reload session or a running-browser validation
  during this documentation task.
