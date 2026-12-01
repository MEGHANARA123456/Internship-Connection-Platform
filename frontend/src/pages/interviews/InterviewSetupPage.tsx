import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { Button } from '../../components/ui/Button'
import { Card, CardContent } from '../../components/ui/Card'
import { InterviewErrorNotice, useInterviewError } from '../../components/interviews/InterviewErrorNotice'
import { InterviewPageLayout } from '../../components/interviews/InterviewPageLayout'
import { routes } from '../../lib/routes'
import { showToast } from '../../lib/feedback'
import { useToast } from '../../components/ui/ToastProvider'
import {
  acknowledgeInterviewProctoringConsent,
  createInterviewSession,
  getInterviewVideoRecordingPolicy,
  getInterviewSession,
  setInterviewVideoStorageConsent,
  startInterviewSession,
} from '../../services/interviewService'
import {
  INTERVIEW_CATEGORIES,
  type InterviewCategory,
  type InterviewMode,
  type PracticeInterviewType,
  type PracticeLevel,
  type InterviewSessionType,
} from '../../types/interview'

const levelOptions: Array<{ value: PracticeLevel; label: string }> = [
  { value: 'INTERN', label: 'Intern' },
  { value: 'ENTRY', label: 'Entry level' },
  { value: 'JUNIOR', label: 'Junior' },
  { value: 'MID', label: 'Mid-level' },
  { value: 'SENIOR', label: 'Senior' },
]
const modeOptions: Array<{ value: InterviewMode; label: string }> = [
  { value: 'TEXT', label: 'Text' },
  { value: 'VOICE', label: 'Voice' },
  { value: 'VIDEO', label: 'Video' },
]

export function InterviewSetupPage() {
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const { toast } = useToast()
  const submitLock = useRef(false)
  const requestError = useInterviewError()
  const retakeIdValue = Number(searchParams.get('retake_of_session_id'))
  const retakeId = Number.isInteger(retakeIdValue) && retakeIdValue > 0 ? retakeIdValue : undefined
  const [interviewType, setInterviewType] = useState<PracticeInterviewType>('TECHNICAL')
  const [role, setRole] = useState('Software Engineer')
  const [level, setLevel] = useState<PracticeLevel>('INTERN')
  const [skills, setSkills] = useState('')
  const [sessionType, setSessionType] = useState<InterviewSessionType>('PRACTICE')
  const [interviewMode, setInterviewMode] = useState<InterviewMode>('VIDEO')
  const category: InterviewCategory = interviewType
  const proctoringRequired = sessionType === 'ASSESSMENT'
    && (interviewMode === 'TEXT' || interviewMode === 'VIDEO')
  const [questionCount, setQuestionCount] = useState<5 | 10>(5)
  const [consent, setConsent] = useState(false)
  const [videoStorageConsent, setVideoStorageConsent] = useState(false)
  const [retentionDays, setRetentionDays] = useState<number | null>(null)
  const [storageBackend, setStorageBackend] = useState<'local' | 'gdrive'>('local')
  const [videoPolicyError, setVideoPolicyError] = useState('')
  const [proctoringConsent, setProctoringConsent] = useState(false)
  const [loadingRetake, setLoadingRetake] = useState(Boolean(retakeId))
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [createdSessionId, setCreatedSessionId] = useState<number | null>(null)
  const selectedSkills = skills.split(',').map((skill) => skill.trim()).filter(Boolean)
  const skillsValid = selectedSkills.length <= 10
    && selectedSkills.every((skill) => skill.length <= 60)
    && new Set(selectedSkills.map((skill) => skill.toLocaleLowerCase())).size === selectedSkills.length

  const loadRetakeSettings = useCallback(async () => {
    if (!retakeId) {
      setLoadingRetake(false)
      return
    }
    setLoadingRetake(true)
    setError('')
    try {
      const { session } = await getInterviewSession(retakeId)
      const savedInterviewType = session.practice_context?.interview_type
      setInterviewType(
        savedInterviewType === 'BEHAVIORAL'
          ? 'HR'
          : savedInterviewType === 'MIXED'
            ? session.category
            : savedInterviewType ?? session.category,
      )
      setRole(session.practice_context?.role ?? 'Software Engineer')
      setLevel(session.practice_context?.level ?? 'INTERN')
      setSkills(session.practice_context?.skills.join(', ') ?? '')
      setSessionType(session.session_type)
      setInterviewMode(session.interview_mode)
      setQuestionCount(session.question_count === 10 ? 10 : 5)
      setVideoStorageConsent(session.video_storage_consent)
    } catch (loadError) {
      setError(requestError(loadError, routes.interviewSetup()))
    } finally {
      setLoadingRetake(false)
    }
  }, [requestError, retakeId])

  useEffect(() => {
    void loadRetakeSettings()
  }, [loadRetakeSettings])

  useEffect(() => {
    void getInterviewVideoRecordingPolicy()
      .then((policy) => {
        setRetentionDays(policy.retention_days)
        setStorageBackend(policy.storage_backend)
        setVideoPolicyError('')
      })
      .catch(() => {
        setVideoPolicyError('Storage retention settings could not be loaded. You can continue without recording.')
      })
  }, [])

  const start = async () => {
    if (!consent || (proctoringRequired && !proctoringConsent) || submitLock.current) return
    if (interviewMode === 'VIDEO' && videoStorageConsent && retentionDays === null) return
    submitLock.current = true
    if (proctoringRequired) {
      const request = document.fullscreenEnabled
        ? document.documentElement.requestFullscreen?.()
        : undefined
      if (request) {
        void request.catch(() => {
          showToast('Fullscreen is unavailable; proctoring will continue without fullscreen enforcement.', 'info')
        })
      } else {
        showToast('Fullscreen is unavailable; proctoring will continue without fullscreen enforcement.', 'info')
      }
    }
    setSubmitting(true)
    setError('')
    let attemptId = createdSessionId
    try {
      if (attemptId === null) {
        const created = await createInterviewSession({
          session_type: sessionType,
          category,
          question_count: questionCount,
          interview_mode: interviewMode,
          practice_context: {
            role: role.trim(),
            level,
            interview_type: interviewType,
            skills: selectedSkills,
          },
          consent_acknowledged: true,
          video_storage_consent: interviewMode === 'VIDEO' && videoStorageConsent,
          ...(retakeId ? { retake_of_session_id: retakeId } : {}),
        })
        attemptId = created.id
        setCreatedSessionId(created.id)
      } else {
        await setInterviewVideoStorageConsent(attemptId, videoStorageConsent)
      }
      if (proctoringRequired) {
        const { session } = await getInterviewSession(attemptId)
        if (!session.proctoring_consent_acknowledged) {
          await acknowledgeInterviewProctoringConsent(attemptId)
        }
      }
      await startInterviewSession(attemptId)
      navigate(routes.interviewSession(attemptId))
    } catch (startError) {
      const message = requestError(startError, routes.interviewSetup())
      if (message) {
        const savedAttemptId = attemptId
        toast(message, {
          kind: 'error',
          actions: [
            { label: 'Try again', onClick: () => void start() },
            ...(savedAttemptId === null ? [] : [{
              label: 'Continue attempt',
              onClick: () => navigate(routes.interviewSession(savedAttemptId)),
            }]),
          ],
        })
      }
    } finally {
      submitLock.current = false
      setSubmitting(false)
    }
  }

  return (
    <InterviewPageLayout
      title={retakeId ? 'Set up your retake' : 'Set up your interview'}
      description="Choose your role, level, interview type and answer mode. Each session is limited to 20 minutes."
      actions={<Link to={routes.interviewStudio} className="rounded-lg px-3 py-2 text-sm font-semibold text-indigo-700 hover:bg-indigo-50 dark:text-indigo-300 dark:hover:bg-indigo-950/40">Back to Studio</Link>}
    >
      {error && <InterviewErrorNotice message={error} onRetry={() => void loadRetakeSettings()} retrying={loadingRetake} />}
      <form onSubmit={(event) => { event.preventDefault(); void start() }} className="space-y-5">
        <Card>
          <CardContent className="grid gap-5 py-5 sm:grid-cols-2">
            <label className="space-y-2 text-sm font-semibold text-slate-800 dark:text-slate-200">
              <span>Interview type</span>
              <select value={interviewType} onChange={(event) => setInterviewType(event.target.value as PracticeInterviewType)} disabled={loadingRetake || submitting} className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white">
                {INTERVIEW_CATEGORIES.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <label className="space-y-2 text-sm font-semibold text-slate-800 dark:text-slate-200">
              <span>Number of questions</span>
              <select value={questionCount} onChange={(event) => setQuestionCount(Number(event.target.value) as 5 | 10)} disabled={loadingRetake || submitting} className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-800 dark:text-white">
                <option value={5}>5 questions</option>
                <option value={10}>10 questions</option>
              </select>
            </label>
            <label className="space-y-2 text-sm font-semibold text-slate-800 dark:text-slate-200">
              <span>Role</span>
              <input value={role} onChange={(event) => setRole(event.target.value)} maxLength={100} required disabled={loadingRetake || submitting} className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white" placeholder="e.g. Software Engineer" />
            </label>
            <label className="space-y-2 text-sm font-semibold text-slate-800 dark:text-slate-200">
              <span>Experience level</span>
              <select value={level} onChange={(event) => setLevel(event.target.value as PracticeLevel)} disabled={loadingRetake || submitting} className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white">
                {levelOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <label className="space-y-2 text-sm font-semibold text-slate-800 dark:text-slate-200 sm:col-span-2">
              <span>Skills (comma-separated, up to 10)</span>
              <input value={skills} onChange={(event) => setSkills(event.target.value)} disabled={loadingRetake || submitting} className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white" placeholder="e.g. Python, SQL, problem solving" />
            </label>
            {!skillsValid && <p role="alert" className="sm:col-span-2 text-sm text-rose-700 dark:text-rose-300">Enter up to 10 unique skills, each 60 characters or fewer.</p>}
          </CardContent>
        </Card>

        <fieldset className="space-y-3">
          <legend className="mb-3 text-sm font-semibold text-slate-900 dark:text-white">Interview mode</legend>
          <div className="grid gap-3 sm:grid-cols-3">
            {modeOptions.map((option) => (
              <label key={option.value} className={`cursor-pointer rounded-xl border p-4 focus-within:ring-2 focus-within:ring-indigo-500 ${interviewMode === option.value ? 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-950/30' : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'}`}>
                <input type="radio" name="interviewMode" value={option.value} checked={interviewMode === option.value} onChange={() => setInterviewMode(option.value)} disabled={submitting} className="sr-only" />
                <span className="font-semibold text-slate-900 dark:text-white">{option.label}</span>
                <span className="mt-1 block text-sm text-slate-600 dark:text-slate-400">
                  {option.value === 'TEXT'
                    ? 'Type and submit your answers.'
                    : option.value === 'VOICE'
                      ? 'Record speech and review the transcript before submitting.'
                      : 'Use your webcam and microphone; private recording is optional.'}
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="space-y-3">
          <legend className="mb-3 text-sm font-semibold text-slate-900 dark:text-white">Session type</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={`cursor-pointer rounded-xl border p-4 focus-within:ring-2 focus-within:ring-indigo-500 ${sessionType === 'PRACTICE' ? 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-950/30' : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'}`}>
              <input type="radio" name="sessionType" value="PRACTICE" checked={sessionType === 'PRACTICE'} onChange={() => setSessionType('PRACTICE')} disabled={submitting} className="sr-only" />
              <span className="font-semibold text-slate-900 dark:text-white">Practice</span>
              <span className="mt-1 block text-sm text-slate-600 dark:text-slate-400">Priya reacts briefly after each answer. Scores stay private until your report; you can resubmit answers.</span>
            </label>
            <label className={`cursor-pointer rounded-xl border p-4 focus-within:ring-2 focus-within:ring-indigo-500 ${sessionType === 'ASSESSMENT' ? 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-950/30' : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'}`}>
              <input type="radio" name="sessionType" value="ASSESSMENT" checked={sessionType === 'ASSESSMENT'} onChange={() => setSessionType('ASSESSMENT')} disabled={submitting} className="sr-only" />
              <span className="font-semibold text-slate-900 dark:text-white">Assessment</span>
              <span className="mt-1 block text-sm text-slate-600 dark:text-slate-400">No hints or feedback during the interview. Results are evaluated after completion.</span>
            </label>
          </div>
        </fieldset>

        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 dark:border-amber-900 dark:bg-amber-950/30">
          <label htmlFor="interview-consent" className="flex cursor-pointer items-start gap-3 text-sm leading-6 text-amber-950 dark:text-amber-100">
            <input id="interview-consent" type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} disabled={submitting} required className="mt-1 h-4 w-4 rounded border-amber-400 text-indigo-600 focus:ring-indigo-500" />
            <span>
              I understand that my interview answers may be sent to any AI provider configured by the platform (such as Groq, Gemini, or OpenRouter) for evaluation.
              {' Spoken answers are transcribed by the configured speech service or browser fallback; you can review each transcript before submitting.'}
              {' Video recording requires separate, optional storage and recording consent.'}
            </span>
          </label>
        </div>

        {interviewMode === 'VIDEO' && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 dark:border-amber-900 dark:bg-amber-950/30">
            <label htmlFor="video-storage-consent" className="flex cursor-pointer items-start gap-3 text-sm leading-6 text-amber-950 dark:text-amber-100">
              <input
                id="video-storage-consent"
                type="checkbox"
                checked={videoStorageConsent}
                onChange={(event) => setVideoStorageConsent(event.target.checked)}
                disabled={submitting || retentionDays === null}
                className="mt-1 h-4 w-4 rounded border-amber-400 text-indigo-600 focus:ring-indigo-500"
              />
              <span>
                I agree to store my video recording in secure {storageBackend === 'gdrive' ? 'cloud' : 'local'} storage for up to {retentionDays ?? 'the configured'} days. Recording remains off unless separately started in the interview room.
              </span>
            </label>
            {videoPolicyError && <p role="status" className="mt-2 text-sm text-amber-900 dark:text-amber-200">{videoPolicyError}</p>}
          </div>
        )}

        {proctoringRequired && (
          <div className="rounded-xl border border-indigo-200 bg-indigo-50 p-4 dark:border-indigo-900 dark:bg-indigo-950/30">
            <label htmlFor="interview-proctoring-consent" className="flex cursor-pointer items-start gap-3 text-sm leading-6 text-indigo-950 dark:text-indigo-100">
              <input
                id="interview-proctoring-consent"
                type="checkbox"
                checked={proctoringConsent}
                onChange={(event) => setProctoringConsent(event.target.checked)}
                disabled={submitting}
                required
                className="mt-1 h-4 w-4 rounded border-indigo-400 text-indigo-600 focus:ring-indigo-500"
              />
              <span>
                I consent to proctoring for this interview. InternSphere records tab visibility and focus changes, fullscreen exits, and blocked clipboard/shortcut attempts, with timestamps, question number, and time away. No screen content is recorded. This browser-side monitoring is a deterrent, may be bypassed, and flags events for review rather than proving misconduct.
              </span>
            </label>
          </div>
        )}

        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <Link to={routes.interviewStudio} className="inline-flex min-h-11 items-center justify-center rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-white dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-900">Cancel</Link>
          <Button
            type="submit"
            size="lg"
            isLoading={submitting}
            disabled={!consent || loadingRetake || !role.trim() || !skillsValid || (proctoringRequired && !proctoringConsent)}
          >
            {retakeId ? 'Create retake' : 'Start interview'}
          </Button>
        </div>
      </form>
    </InterviewPageLayout>
  )
}
