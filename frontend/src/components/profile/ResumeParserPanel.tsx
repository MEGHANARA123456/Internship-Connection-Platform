import { useEffect, useState } from 'react'
import { FileSearch, Trash2 } from 'lucide-react'
import { useLocation, useNavigate } from 'react-router-dom'
import { api } from '../../api/client'
import { routes } from '../../lib/routes'
import { Button } from '../ui/Button'
import {
  type ProfileValues,
  type ResumeData,
  createResumeReviewDraft,
  readResumeReviewDraft,
  resumeRequestErrorMessage,
} from './resumeReviewState'

export function ResumeParserPanel({
  resume,
  profile,
  consentAccepted,
  onConsentChange,
  onNotice,
}: {
  resume: { id: number; original_filename: string } | null
  profile: ProfileValues
  consentAccepted: boolean
  onConsentChange: (accepted: boolean) => void
  onNotice: (message: string, type: 'success' | 'error') => void
}) {
  const location = useLocation()
  const navigate = useNavigate()
  const [parsed, setParsed] = useState<ResumeData | null>(null)
  const [savedParsed, setSavedParsed] = useState<ResumeData | null>(null)
  const [isParsing, setIsParsing] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    void api.get<{ parsed: ResumeData | null; is_preview: boolean }>('/profiles/student/resume/parsed')
      .then(({ data }) => {
        if (!active || !data.parsed) return
        if (data.is_preview) setParsed(data.parsed)
        else setSavedParsed(data.parsed)
      })
      .catch((requestError: unknown) => {
        if (active) {
          setError(resumeRequestErrorMessage(requestError, 'Saved resume data could not be loaded.'))
        }
      })
    return () => { active = false }
  }, [])

  const getCurrentDraft = () => {
    const draft = readResumeReviewDraft(location.state)
    return draft && draft.resumeId === (resume?.id ?? null) ? draft : null
  }

  const openReview = (resumeData: ResumeData, reuseCurrentDraft = true) => {
    const draft = (reuseCurrentDraft ? getCurrentDraft() : null)
      ?? createResumeReviewDraft(resumeData, profile, resume?.id ?? null)
    navigate(routes.studentResumeReview, { state: draft })
  }

  const parseResume = async () => {
    setIsParsing(true)
    setError('')
    try {
      const { data } = await api.post<{ parsed: ResumeData }>('/profiles/student/resume/preview')
      const nextParsed = data.parsed
      setParsed(nextParsed)
      setSavedParsed(null)
      openReview(nextParsed, false)
    } catch (requestError: unknown) {
      setError(resumeRequestErrorMessage(requestError, 'Could not parse this resume. Try again.'))
    } finally {
      setIsParsing(false)
    }
  }

  const clearParsedData = async () => {
    setIsDeleting(true)
    setError('')
    try {
      await api.delete('/profiles/student/resume/parsed')
      setParsed(null)
      setSavedParsed(null)
      if (getCurrentDraft()) {
        navigate(location.pathname, { replace: true, state: null })
      }
      onNotice('Saved parsed resume data deleted.', 'success')
    } catch (requestError: unknown) {
      onNotice(
        resumeRequestErrorMessage(requestError, 'Could not delete parsed resume data.'),
        'error',
      )
    } finally {
      setIsDeleting(false)
    }
  }

  return (
    <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
      <div className="space-y-2 text-xs text-slate-600 dark:text-slate-300">
        <p>
          Your resume is stored privately and sent to the configured AI provider only to
          extract profile details. Review every field before anything is added.
        </p>
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            checked={consentAccepted}
            onChange={(event) => onConsentChange(event.target.checked)}
            className="mt-0.5"
          />
          <span>I consent to private resume storage and AI-assisted extraction.</span>
        </label>
      </div>
      {resume && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            isLoading={isParsing}
            disabled={!consentAccepted || isDeleting}
            onClick={parseResume}
            leftIcon={<FileSearch className="h-3.5 w-3.5" />}
          >
            Parse resume for review
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            isLoading={isDeleting}
            onClick={clearParsedData}
            leftIcon={<Trash2 className="h-3.5 w-3.5" />}
          >
            Delete parsed data
          </Button>
        </div>
      )}
      {!resume && (
        <p role="status" className="text-sm text-slate-500 dark:text-slate-400">
          Upload a PDF or DOCX resume to parse profile details.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}
      {parsed && resume && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-indigo-50 p-3 text-sm text-indigo-900 dark:bg-indigo-950/30 dark:text-indigo-200">
          <span>Resume preview ready. Continue reviewing before confirming.</span>
          <Button type="button" size="sm" variant="outline" onClick={() => openReview(parsed)}>
            Continue review
          </Button>
        </div>
      )}
      {savedParsed && !parsed && (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-emerald-50 p-2 text-xs text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300">
          <span>Parsed resume data is saved in your profile.</span>
          <Button type="button" size="sm" variant="ghost" onClick={clearParsedData} isLoading={isDeleting}>
            Delete data
          </Button>
        </div>
      )}
    </section>
  )
}
