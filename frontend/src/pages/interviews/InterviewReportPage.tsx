import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { Button } from '../../components/ui/Button'
import { Card, CardContent } from '../../components/ui/Card'
import { InterviewErrorNotice, useInterviewError } from '../../components/interviews/InterviewErrorNotice'
import { InterviewFeedback } from '../../components/interviews/InterviewFeedback'
import { InterviewPageLayout } from '../../components/interviews/InterviewPageLayout'
import { InterviewVideoRecordingPanel } from '../../components/interviews/InterviewVideoRecordingPanel'
import { useToast } from '../../components/ui/ToastProvider'
import { routes } from '../../lib/routes'
import {
  retryAfterSecondsFromError,
  studentProviderFailureMessage,
} from '../../lib/interviewProviderErrors'
import {
  getInterviewReport,
  getInterviewSession,
  retryInterviewEvaluation,
} from '../../services/interviewService'
import type {
  InterviewReport,
  InterviewSession,
  LegacyPracticeInterviewType,
} from '../../types/interview'
import { useAutoRefresh } from '../../hooks/useAutoRefresh'

function interviewTypeLabel(value: LegacyPracticeInterviewType): string {
  if (value === 'BEHAVIORAL' || value === 'HR') return 'HR'
  if (value === 'MIXED') return 'Mixed'
  return 'Technical'
}

export function InterviewReportPage() {
  const { sessionId: rawSessionId } = useParams()
  const sessionId = Number(rawSessionId)
  const requestError = useInterviewError()
  const { toast } = useToast()
  const noScoreNoticeRef = useRef(false)
  const [session, setSession] = useState<InterviewSession | null>(null)
  const [report, setReport] = useState<InterviewReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [retrying, setRetrying] = useState(false)
  const [retryResultShownInToast, setRetryResultShownInToast] = useState(false)
  const [error, setError] = useState('')
  const [retryWait, setRetryWait] = useState(0)

  useEffect(() => {
    if (retryWait <= 0) return
    const timer = window.setTimeout(() => setRetryWait((seconds) => Math.max(0, seconds - 1)), 1000)
    return () => window.clearTimeout(timer)
  }, [retryWait])

  const loadReport = useCallback(async (silent = false) => {
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      if (!silent) {
        setError('This report URL is invalid.')
        setLoading(false)
      }
      return
    }
    if (!silent) {
      setLoading(true)
      setError('')
    }
    try {
      const detail = await getInterviewSession(sessionId)
      setSession(detail.session)
      setError('')
      if (detail.session.status === 'EXPIRED') {
        setReport(null)
        return
      }
      if (!['EVALUATION_PENDING', 'EVALUATION_FAILED', 'COMPLETED', 'TERMINATED'].includes(detail.session.status)) {
        setReport(null)
        return
      }
      const reportData = await getInterviewReport(sessionId)
      setReport(reportData)
      setRetryWait(reportData.retry_after_seconds ?? 0)
    } catch (loadError) {
      if (!silent) setError(requestError(loadError, routes.interviewReport(sessionId)))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [requestError, sessionId])

  useEffect(() => {
    void loadReport()
  }, [loadReport])
  useAutoRefresh(
    () => loadReport(true),
    3_000,
    (
      session?.status === 'EVALUATION_PENDING'
      || report?.evaluations.some((item) =>
        item.evaluation_status === 'PENDING' || item.evaluation_status === 'EVALUATING')
    ) && !retrying,
  )

  const retryEvaluation = useCallback(async () => {
    setRetrying(true)
    setRetryResultShownInToast(false)
    setError('')
    try {
      const result = await retryInterviewEvaluation(sessionId)
      const total = result.queued + result.evaluated + result.failed
      toast(
        `${result.evaluated} of ${total} evaluated, ${result.queued} still queued, ${result.failed} failed.`,
        { kind: result.failed ? 'error' : 'info' },
      )
      setRetryResultShownInToast(true)
      setRetryWait(0)
      await loadReport(true)
    } catch (retryError) {
      setRetryWait(retryAfterSecondsFromError(retryError))
      setRetryResultShownInToast(true)
      toast('Retry could not be queued. Please try again.', { kind: 'error' })
    } finally {
      setRetrying(false)
    }
  }, [loadReport, sessionId, toast])

  useEffect(() => {
    const hasNoScore = Boolean(
      session?.status === 'COMPLETED'
      && report?.status === 'COMPLETED'
      && typeof report.overall_score !== 'number',
    )
    if (!hasNoScore) {
      noScoreNoticeRef.current = false
      return
    }
    if (noScoreNoticeRef.current) return
    noScoreNoticeRef.current = true
    toast('The report is marked complete but does not contain a score. No score will be displayed until the server provides one.', {
      kind: 'warning',
    })
  }, [report, session, toast])

  const studySuggestions = useMemo(() => {
    const suggestions = report?.evaluations.flatMap((item) => item.evaluation?.improvements ?? []) ?? []
    return [...new Set(suggestions)]
  }, [report])

  if (loading) {
    return <main className="mx-auto w-full max-w-4xl px-4 py-10"><p role="status">Loading your report…</p></main>
  }

  if (session?.status === 'EXPIRED') {
    return (
      <InterviewPageLayout title="Interview expired" description="This session passed its time limit. Its saved answers remain in your history.">
        {error && <InterviewErrorNotice message={error} onRetry={() => void loadReport()} />}
        {session.interview_mode === 'VIDEO' && <InterviewVideoRecordingPanel sessionId={session.id} />}
        <Link to={routes.interviewHistory} className="font-semibold text-indigo-700 hover:underline dark:text-indigo-300">Back to interview history</Link>
      </InterviewPageLayout>
    )
  }

  if (session && !report && ['CREATED', 'IN_PROGRESS'].includes(session.status)) {
    return (
      <InterviewPageLayout title="Interview not completed" description="Finish the interview before opening its report.">
        {error && <InterviewErrorNotice message={error} onRetry={() => void loadReport()} />}
        <Link to={routes.interviewSession(session.id)} className="font-semibold text-indigo-700 hover:underline dark:text-indigo-300">Continue interview</Link>
      </InterviewPageLayout>
    )
  }

  if (!session || !report) {
    return (
      <InterviewPageLayout title="Report unavailable">
        <InterviewErrorNotice message={error || 'A report could not be loaded for this session.'} onRetry={() => void loadReport()} retrying={loading} />
        <Link to={routes.interviewHistory} className="text-sm font-semibold text-indigo-700 hover:underline dark:text-indigo-300">Back to interview history</Link>
      </InterviewPageLayout>
    )
  }

  const pending = session.status === 'EVALUATION_PENDING' || report.status === 'PENDING'
  const terminated = session.status === 'TERMINATED'
  const failed = !terminated && (session.status === 'EVALUATION_FAILED' || report.status === 'FAILED')
  const completed = session.status === 'COMPLETED' && report.status === 'COMPLETED'
  const completedEvaluations = report.evaluations.filter((item) => item.evaluation_status === 'COMPLETED')
  const failedEvaluations = report.evaluations.filter((item) => item.evaluation_status === 'FAILED')
  const showEvaluationDetails = completed

  return (
    <InterviewPageLayout
      title="Interview report"
      description={`Practice / Mock · ${session.category.replaceAll('_', ' ')} · ${session.session_type === 'PRACTICE' ? 'Practice' : 'Assessment'} · ${report.answer_count} answer(s)`}
      actions={(
        <>
          <Link to={routes.interviewHistory} className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-white dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-900">History</Link>
          <Link to={routes.interviewSetup({ retake_of_session_id: session.id })} className="rounded-lg bg-indigo-600 px-3 py-2 text-sm font-semibold text-white hover:bg-indigo-700">Retake</Link>
        </>
      )}
    >
      {error && <InterviewErrorNotice message={error} onRetry={() => void loadReport()} retrying={loading} />}
      {report.is_legacy && (
        <section role="status" className="rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-950 dark:border-sky-900 dark:bg-sky-950/30 dark:text-sky-100">
          This is a legacy practice report. Some newer coaching details are unavailable; your saved answers remain accessible below.
        </section>
      )}
      {session.interview_mode === 'VIDEO' && report.video_metrics && (
        <section aria-label="Video interview duration" className="rounded-xl border border-violet-200 bg-violet-50/70 p-4 dark:border-violet-900 dark:bg-violet-950/30">
          <h2 className="font-semibold text-violet-950 dark:text-violet-100">Video session duration</h2>
          <p className="mt-1 text-sm text-slate-700 dark:text-slate-300">
            {(report.video_metrics.session_duration_seconds / 60).toFixed(1)} minutes. This is session elapsed time, not an appearance or performance score.
          </p>
        </section>
      )}

      {pending && (
        <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
          <p className="flex items-center gap-2">
            <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-amber-700 border-t-transparent dark:border-amber-300 dark:border-t-transparent" aria-hidden="true" />
            Evaluating your answers...
          </p>
        </div>
      )}

      {failed && (
        <div className="flex justify-end">
          <Button variant="outline" isLoading={retrying} disabled={retrying || loading || retryWait > 0} onClick={() => void retryEvaluation()}>
            {retrying ? 'Retrying...' : retryWait > 0 ? `Try again in ${retryWait}s` : 'Retry evaluation'}
          </Button>
        </div>
      )}

      {terminated && (
        <section aria-label="Proctoring termination" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
          <h2 className="font-semibold">Terminated – proctoring violations</h2>
          <p className="mt-1">Events are flagged for review and are not treated as proof of misconduct.</p>
        </section>
      )}

      {showEvaluationDetails && report.proctoring_summary && (
        <section aria-label="Proctoring violations summary" className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="font-semibold text-slate-900 dark:text-white">Proctoring summary</h2>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
            {report.proctoring_summary.violation_count} violation(s) recorded · {Math.round(report.proctoring_summary.total_time_away_ms / 1000)} seconds away
          </p>
          {Object.keys(report.proctoring_summary.types).length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600 dark:text-slate-300">
              {Object.entries(report.proctoring_summary.types).map(([type, count]) => (
                <li key={type}>{type.replaceAll('_', ' ').toLowerCase()}: {count}</li>
              ))}
            </ul>
          )}
        </section>
      )}

      {completed && typeof report.overall_score === 'number' && (
        <Card>
          <CardContent className="flex flex-col gap-3 py-6 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <p className="text-sm font-semibold text-slate-500 dark:text-slate-400">Practice score</p>
              <p className="mt-1 text-4xl font-bold text-indigo-700 dark:text-indigo-300">{report.overall_score}<span className="text-xl text-slate-500">/100</span></p>
              {report.verdict && <p className="mt-2 inline-flex rounded-full bg-indigo-100 px-3 py-1 text-sm font-semibold text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200">{report.verdict} · practice verdict</p>}
            </div>
            {report.summary && <p className="max-w-xl text-sm leading-6 text-slate-600 dark:text-slate-300">{report.summary}</p>}
          </CardContent>
        </Card>
      )}

      {completed && (
        <section aria-label="Practice score breakdown" className="grid gap-3 sm:grid-cols-3">
          {[
            { label: 'Technical', score: report.technical_score },
            { label: 'Communication', score: report.communication_score },
            { label: 'Problem solving', score: report.problem_solving_score },
          ].map(({ label, score }) => (
            <div key={label} className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <p className="text-sm text-slate-500 dark:text-slate-400">{label}</p>
              <p className="mt-1 text-2xl font-bold text-slate-900 dark:text-white">{typeof score === 'number' ? `${score}/100` : 'Not available'}</p>
            </div>
          ))}
        </section>
      )}

      {completed && (
        <section aria-label="Practice attempt details" className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="font-semibold text-slate-900 dark:text-white">Practice / Mock attempt</h2>
          <dl className="mt-2 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            <div><dt className="text-slate-500 dark:text-slate-400">Role</dt><dd>{report.practice_context?.role ?? session.practice_context?.role ?? 'General'}</dd></div>
            <div><dt className="text-slate-500 dark:text-slate-400">Level</dt><dd>{report.practice_context?.level ?? session.practice_context?.level ?? 'Not specified'}</dd></div>
            <div><dt className="text-slate-500 dark:text-slate-400">Interview type</dt><dd>{interviewTypeLabel(report.practice_context?.interview_type ?? session.practice_context?.interview_type ?? session.category)}</dd></div>
            <div><dt className="text-slate-500 dark:text-slate-400">Mode</dt><dd>{report.interview_mode}</dd></div>
            <div><dt className="text-slate-500 dark:text-slate-400">Date</dt><dd>{new Date(report.created_at).toLocaleDateString()}</dd></div>
            <div><dt className="text-slate-500 dark:text-slate-400">Duration</dt><dd>{report.duration_seconds === null ? 'Not available' : `${Math.round(report.duration_seconds / 60)} min`}</dd></div>
            <div><dt className="text-slate-500 dark:text-slate-400">Questions answered</dt><dd>{report.answer_count}</dd></div>
            <div><dt className="text-slate-500 dark:text-slate-400">Evaluated</dt><dd>{report.evaluated_count ?? completedEvaluations.length} / {report.answer_count}</dd></div>
          </dl>
        </section>
      )}

      {completed && report.trend && (
        <p role="status" className="rounded-lg border border-slate-200 p-3 text-sm text-slate-700 dark:border-slate-800 dark:text-slate-300">
          Compared with your previous practice report: {report.trend.score_change >= 0 ? '+' : ''}{report.trend.score_change} points.
        </p>
      )}

      {failed && !retryResultShownInToast && (
        <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
          <p className="font-semibold">Evaluation is temporarily unavailable.</p>
          <p className="mt-1">{studentProviderFailureMessage(report.failure_code)}</p>
          <p className="mt-1">
            {completedEvaluations.length} of {report.answer_count} answers evaluated; {failedEvaluations.length} need a retry. No overall score is shown for a partial report.
          </p>
        </div>
      )}

      {completed && report.rubric_scores && (
        <section aria-labelledby="rubric-summary-title">
          <h2 id="rubric-summary-title" className="mb-3 text-lg font-semibold text-slate-900 dark:text-white">Rubric averages</h2>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {Object.entries(report.rubric_scores).map(([name, value]) => (
              <div key={name} className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                <dt className="text-xs capitalize text-slate-500 dark:text-slate-400">{name.replaceAll('_', ' ')}</dt>
                <dd className="mt-1 text-xl font-bold text-slate-900 dark:text-white">{value}/10</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      {completed && Object.keys(report.skill_breakdown ?? {}).length > 0 && (
        <section aria-labelledby="skill-breakdown-title">
          <h2 id="skill-breakdown-title" className="mb-3 text-lg font-semibold text-slate-900 dark:text-white">Skill breakdown</h2>
          <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {Object.entries(report.skill_breakdown ?? {}).map(([skill, score]) => (
              <div key={skill} className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                <dt className="text-sm font-medium text-slate-600 dark:text-slate-300">{skill.replaceAll('-', ' ').replaceAll('_', ' ')}</dt>
                <dd className="mt-1 text-xl font-bold text-indigo-700 dark:text-indigo-300">{score}/100</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      {completed && (
        <section className="grid gap-4 sm:grid-cols-3">
          {[
            { title: 'Top strengths', items: report.top_strengths ?? [] },
            { title: 'Weaknesses', items: report.weaknesses?.length ? report.weaknesses : report.top_improvements ?? [] },
            { title: 'Personalized study plan', items: report.study_plan?.length ? report.study_plan : report.next_steps ?? [] },
          ].map(({ title, items }) => (
            <div key={title} className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <h2 className="font-semibold text-slate-900 dark:text-white">{title}</h2>
              <ul className="mt-2 list-inside list-disc space-y-1 text-sm text-slate-700 dark:text-slate-300">
                {items.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </div>
          ))}
        </section>
      )}

      {completed && report.delivery_feedback && report.delivery_feedback.length > 0 && (
        <section className="rounded-xl border border-sky-200 bg-sky-50/70 p-4 dark:border-sky-900 dark:bg-sky-950/30">
          <h2 className="font-semibold text-sky-950 dark:text-sky-100">Measured delivery feedback</h2>
          <ul className="mt-2 list-inside list-disc space-y-1 text-sm text-slate-700 dark:text-slate-300">
            {report.delivery_feedback.map((item) => <li key={item}>{item}</li>)}
          </ul>
          <p className="mt-2 text-xs text-slate-600 dark:text-slate-300">Only transcript-based duration, word count, speaking pace and filler-word counts are reported. No emotion or personality inference is used.</p>
        </section>
      )}
      {completed && report.next_interview_focus && (
        <section className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-4 dark:border-indigo-900 dark:bg-indigo-950/30">
          <h2 className="font-semibold text-indigo-950 dark:text-indigo-100">Suggested next interview focus</h2>
          <p className="mt-1 text-sm text-slate-700 dark:text-slate-300">{report.next_interview_focus}</p>
        </section>
      )}

      {showEvaluationDetails && (session.interview_mode === 'VOICE' || session.interview_mode === 'VIDEO') && report.voice_metrics && (
        <section aria-labelledby="voice-metrics-title" className="rounded-xl border border-sky-200 bg-sky-50/70 p-4 dark:border-sky-900 dark:bg-sky-950/30">
          <h2 id="voice-metrics-title" className="font-semibold text-sky-950 dark:text-sky-100">Speaking insights</h2>
          <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div>
              <dt className="text-xs text-slate-600 dark:text-slate-300">Recorded time</dt>
              <dd className="mt-1 font-semibold">{report.voice_metrics.total_duration_seconds.toFixed(1)} sec</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-600 dark:text-slate-300">Transcript words</dt>
              <dd className="mt-1 font-semibold">{report.voice_metrics.total_word_count}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-600 dark:text-slate-300">Speaking pace</dt>
              <dd className="mt-1 font-semibold">
                {report.voice_metrics.average_speaking_pace_wpm === null
                  ? 'Not available'
                  : `${report.voice_metrics.average_speaking_pace_wpm} words/min`}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-600 dark:text-slate-300">Filler words</dt>
              <dd className="mt-1 font-semibold">{report.voice_metrics.total_filler_word_count}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-600 dark:text-slate-300">Long pauses</dt>
              <dd className="mt-1 font-semibold">
                {report.voice_metrics.total_long_pause_count ?? 'Not available'}
              </dd>
            </div>
          </dl>
          <p className="mt-3 text-xs text-slate-600 dark:text-slate-300">These deterministic counts use the confirmed transcript; they are practice signals, not personality or hiring judgments.</p>
        </section>
      )}
      {showEvaluationDetails && session.interview_mode === 'VIDEO' && (
        <InterviewVideoRecordingPanel sessionId={session.id} />
      )}

      {showEvaluationDetails && studySuggestions.length > 0 && (
        <section className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-4 dark:border-indigo-900 dark:bg-indigo-950/30">
          <h2 className="font-semibold text-indigo-950 dark:text-indigo-100">Study suggestions</h2>
          <ul className="mt-2 list-inside list-disc space-y-1 text-sm text-slate-700 dark:text-slate-300">
            {studySuggestions.map((suggestion) => <li key={suggestion}>{suggestion}</li>)}
          </ul>
        </section>
      )}

      {showEvaluationDetails && (
      <section aria-labelledby="answer-reviews-title" className="space-y-4">
        <h2 id="answer-reviews-title" className="text-lg font-semibold text-slate-900 dark:text-white">Question-by-question review</h2>
        {report.evaluations.map((item) => (
          <Card key={`${item.question_id}-${item.position}`}>
            <CardContent className="space-y-4 py-5">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-indigo-600 dark:text-indigo-300">Question {item.position}</p>
                <h3 className="mt-1 font-semibold text-slate-900 dark:text-white">{item.prompt}</h3>
                {item.skill_tags && item.skill_tags.length > 0 && (
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Skills: {item.skill_tags.map((skill) => skill.replaceAll('-', ' ').replaceAll('_', ' ')).join(', ')}</p>
                )}
                <p className="mt-3 whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-sm leading-6 text-slate-700 dark:bg-slate-800 dark:text-slate-300">{item.answer_text}</p>
                {(session.interview_mode === 'VOICE' || session.interview_mode === 'VIDEO') && item.word_count !== null && (
                  <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                    {item.word_count} words · {item.filler_word_count ?? 0} filler words
                    {item.duration_seconds !== null
                      ? ` · ${item.duration_seconds.toFixed(1)} sec · ${item.speaking_pace_wpm ?? '—'} words/min`
                      : ' · duration not recorded (text fallback)'}
                    {item.long_pause_count !== null && item.long_pause_count !== undefined
                      ? ` · ${item.long_pause_count} long pause(s)`
                      : ''}
                  </p>
                )}
              </div>
              {item.evaluation?.dimension_scores
                ? (
                  <div className="space-y-4 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
                    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                      {Object.entries(item.evaluation.dimension_scores).map(([name, score]) => (
                        <div key={name}>
                          <dt className="text-xs capitalize text-slate-500 dark:text-slate-400">{name.replaceAll('_', ' ')}</dt>
                          <dd className="font-semibold text-slate-900 dark:text-white">{score}/10</dd>
                        </div>
                      ))}
                    </dl>
                    <p className="text-sm leading-6 text-slate-700 dark:text-slate-300">{item.evaluation.feedback}</p>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <h4 className="text-sm font-semibold">Strengths</h4>
                        <ul className="mt-1 list-inside list-disc text-sm">{item.evaluation.strengths.map((text) => <li key={text}>{text}</li>)}</ul>
                      </div>
                      <div>
                        <h4 className="text-sm font-semibold">Gaps</h4>
                        <ul className="mt-1 list-inside list-disc text-sm">{item.evaluation.improvements.map((text) => <li key={text}>{text}</li>)}</ul>
                      </div>
                    </div>
                    {item.evaluation.suggested_answer && (
                      <div>
                        <h4 className="text-sm font-semibold">Sample improved answer</h4>
                        <p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-slate-700 dark:text-slate-300">{item.evaluation.suggested_answer}</p>
                      </div>
                    )}
                  </div>
                )
                : item.evaluation
                  ? <InterviewFeedback evaluation={item.evaluation} />
                : <p role="status" className="rounded-lg bg-slate-100 p-3 text-sm text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    {item.evaluation_status === 'PENDING' || item.evaluation_status === 'EVALUATING'
                      ? <span className="inline-flex items-center gap-2">
                          <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-slate-600 border-t-transparent dark:border-slate-300 dark:border-t-transparent" aria-hidden="true" />
                          Evaluation pending...
                        </span>
                      : item.evaluation_status === 'FAILED'
                        ? 'Not evaluated. Retry evaluation from this report when you are ready.'
                        : 'Evaluation pending...'}
                  </p>}
            </CardContent>
          </Card>
        ))}
        {report.evaluations.length === 0 && (
          <Card><CardContent className="py-5 text-sm text-slate-600 dark:text-slate-300">No answer reviews are available yet.</CardContent></Card>
        )}
      </section>
      )}
    </InterviewPageLayout>
  )
}
