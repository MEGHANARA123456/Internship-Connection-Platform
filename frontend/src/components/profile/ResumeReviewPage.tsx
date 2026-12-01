import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ArrowLeft, Check, Plus, Trash2, X } from 'lucide-react'
import { useLocation, useNavigate } from 'react-router-dom'
import { api } from '../../api/client'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { Textarea } from '../ui/Textarea'
import { routes } from '../../lib/routes'
import { showToast } from '../../lib/feedback'
import {
  type ProfileValues,
  type ResumeData,
  type ResumeFieldAction,
  type ResumeJsonSection,
  type ResumeRecord,
  type ResumeReviewDraft,
  createResumeReviewDraft,
  readResumeReviewDraft,
  resumeRequestErrorMessage,
} from './resumeReviewState'

type CollectionField = Exclude<ResumeJsonSection, 'links'>

const FIELD_LABELS: Record<string, string> = {
  full_name: 'Name',
  email: 'Email',
  phone: 'Phone',
  headline: 'Headline',
  bio: 'Summary',
  skills: 'Skills',
  university: 'University',
  major: 'Major / field',
  graduation_year: 'Graduation year',
  education: 'Education',
  experience: 'Experience',
  projects: 'Projects',
  certifications: 'Certifications',
  github: 'GitHub',
  linkedin: 'LinkedIn',
  portfolio: 'Portfolio',
}

const COLLECTION_LABELS: Record<CollectionField, string> = {
  education: 'Education',
  experience: 'Experience',
  projects: 'Projects',
  certifications: 'Certifications',
}

const ROW_FIELDS: Record<CollectionField, Array<{ key: string; label: string; type?: 'number' | 'list' | 'textarea' }>> = {
  education: [
    { key: 'institution', label: 'Institution' },
    { key: 'degree', label: 'Degree' },
    { key: 'field', label: 'Field of study' },
    { key: 'start_date', label: 'Start date' },
    { key: 'end_date', label: 'End date' },
    { key: 'graduation_year', label: 'Graduation year', type: 'number' },
  ],
  experience: [
    { key: 'company', label: 'Company' },
    { key: 'title', label: 'Title' },
    { key: 'start_date', label: 'Start date' },
    { key: 'end_date', label: 'End date' },
    { key: 'description', label: 'Description', type: 'textarea' },
  ],
  projects: [
    { key: 'name', label: 'Project name' },
    { key: 'description', label: 'Description', type: 'textarea' },
    { key: 'technologies', label: 'Technologies', type: 'list' },
    { key: 'url', label: 'URL' },
  ],
  certifications: [
    { key: 'name', label: 'Certification' },
    { key: 'issuer', label: 'Issuer' },
    { key: 'date', label: 'Date' },
  ],
}

const EMPTY_ROWS: Record<CollectionField, ResumeRecord> = {
  education: {
    institution: '',
    degree: '',
    field: '',
    start_date: '',
    end_date: '',
    graduation_year: null,
  },
  experience: {
    company: '',
    title: '',
    start_date: '',
    end_date: '',
    description: '',
  },
  projects: {
    name: '',
    description: '',
    technologies: [],
    url: '',
  },
  certifications: {
    name: '',
    issuer: '',
    date: '',
  },
}

function isPresent(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.some((entry) => isPresent(entry))
  return value !== null && value !== undefined
}

function fieldValues(parsed: ResumeData): Record<string, unknown> {
  const firstEducation = parsed.education[0]
  return {
    full_name: parsed.name,
    email: parsed.email,
    phone: parsed.phone,
    headline: parsed.headline,
    bio: parsed.summary,
    skills: parsed.skills.filter((skill) => skill.trim()),
    university: firstEducation?.institution ?? null,
    major: firstEducation?.field || firstEducation?.degree || null,
    graduation_year: firstEducation?.graduation_year ?? null,
    education: parsed.education,
    experience: parsed.experience,
    projects: parsed.projects,
    certifications: parsed.certifications,
    github: parsed.links.github,
    linkedin: parsed.links.linkedin,
    portfolio: parsed.links.portfolio,
  }
}

function currentProfileValues(profile: ProfileValues): Record<string, unknown> {
  return {
    full_name: profile.full_name,
    bio: profile.bio,
    skills: profile.skills,
    university: profile.university,
    major: profile.major,
    graduation_year: profile.graduation_year,
    github: profile.github_username,
  }
}

function displayValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(', ')
  return String(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isResumeRecord(value: unknown): value is ResumeRecord {
  return isRecord(value) && Object.values(value).every((item) => (
    item === null
    || typeof item === 'string'
    || typeof item === 'number'
    || (Array.isArray(item) && item.every((entry) => typeof entry === 'string'))
  ))
}

function isResumeLinks(value: unknown): value is ResumeData['links'] {
  if (!isRecord(value)) return false
  const keys = ['github', 'linkedin', 'portfolio'] as const
  const allowedKeys = new Set<string>(keys)
  return !Object.keys(value).some((key) => !allowedKeys.has(key))
    && keys.every((key) => value[key] === null || typeof value[key] === 'string')
}

function parseResumeRows(value: string, field: CollectionField): ResumeRecord[] | null {
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || !parsed.every(isResumeRecord)) return null
    const allowedKeys = new Set(ROW_FIELDS[field].map(({ key }) => key))
    for (const row of parsed) {
      if (Object.keys(row).some((key) => !allowedKeys.has(key))) return null
      for (const { key, type } of ROW_FIELDS[field]) {
        const item = row[key]
        if (
          type === 'number'
            ? item !== null && !Number.isInteger(item)
            : type === 'list'
              ? item !== undefined && item !== null && (!Array.isArray(item) || !item.every((entry) => typeof entry === 'string'))
              : item !== undefined && item !== null && typeof item !== 'string'
        ) return null
      }
    }
    return parsed
  } catch {
    return null
  }
}

function parseResumeLinks(value: string): ResumeData['links'] | null {
  try {
    const parsed: unknown = JSON.parse(value)
    return isResumeLinks(parsed) ? parsed : null
  } catch {
    return null
  }
}

function ActionSelect({
  field,
  value,
  currentValue,
  action,
  onChange,
}: {
  field: string
  value: unknown
  currentValue: unknown
  action?: ResumeFieldAction
  onChange: (field: string, value: string) => void
}) {
  if (!isPresent(value)) return null
  const label = FIELD_LABELS[field] ?? field
  return (
    <div className="w-full space-y-1 md:max-w-64">
      <label className="block text-xs font-medium text-slate-600 dark:text-slate-300" htmlFor={`${field}-action`}>
        {label} action
      </label>
      {isPresent(currentValue) && (
        <p className="truncate text-[11px] text-slate-500 dark:text-slate-400" title={displayValue(currentValue)}>
          Current: {displayValue(currentValue)}
        </p>
      )}
      <select
        id={`${field}-action`}
        aria-label={`${label} action`}
        value={action ?? ''}
        onChange={(event) => onChange(field, event.target.value)}
        className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100"
      >
        <option value="">Choose an action</option>
        <option value="replace">Replace with resume value</option>
        <option value="keep">Keep existing</option>
        {field === 'skills' && <option value="merge">Merge with existing</option>}
      </select>
    </div>
  )
}

function Section({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: ReactNode
}) {
  return (
    <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-700 dark:bg-slate-900">
      <div>
        <h2 className="text-lg font-semibold text-slate-900 dark:text-white">{title}</h2>
        {description && <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{description}</p>}
      </div>
      {children}
    </section>
  )
}

export function ResumeReviewPage() {
  const location = useLocation()
  const navigate = useNavigate()
  const [draft, setDraft] = useState<ResumeReviewDraft | null>(
    () => readResumeReviewDraft(location.state),
  )
  const [isLoading, setIsLoading] = useState(() => !readResumeReviewDraft(location.state))
  const [isSaving, setIsSaving] = useState(false)
  const [isDiscarding, setIsDiscarding] = useState(false)
  const [error, setError] = useState('')
  const [empty, setEmpty] = useState(false)

  useEffect(() => {
    if (draft) return
    let active = true
    void api.get<{ parsed: ResumeData | null; is_preview: boolean }>('/profiles/student/resume/parsed')
      .then(({ data }) => {
        if (!active) return
        if (!data.is_preview || !data.parsed) {
          setEmpty(true)
          return
        }
        const nextDraft = createResumeReviewDraft(data.parsed, {})
        setDraft(nextDraft)
        navigate(routes.studentResumeReview, { replace: true, state: nextDraft })
      })
      .catch((requestError: unknown) => {
        if (active) {
          setError(resumeRequestErrorMessage(requestError, 'Resume preview could not be loaded.'))
        }
      })
      .finally(() => {
        if (active) setIsLoading(false)
      })
    return () => { active = false }
  }, [draft, navigate])

  const saveDraft = useCallback((nextDraft: ResumeReviewDraft) => {
    setDraft(nextDraft)
    navigate(routes.studentResumeReview, { replace: true, state: nextDraft })
  }, [navigate])

  const values = useMemo(() => draft ? fieldValues(draft.parsed) : {}, [draft])
  const currentValues = useMemo(
    () => currentProfileValues(draft?.profile ?? {}),
    [draft],
  )

  const setAction = (field: string, value: string) => {
    if (!draft) return
    setError('')
    const actions = { ...draft.actions }
    if (value === 'replace' || value === 'keep' || value === 'merge') actions[field] = value
    else delete actions[field]
    saveDraft({ ...draft, actions })
  }

  const updateBasic = (field: 'name' | 'email' | 'phone' | 'headline' | 'summary', value: string) => {
    if (!draft) return
    setError('')
    saveDraft({ ...draft, parsed: { ...draft.parsed, [field]: value || null } })
  }

  const updateLinks = (field: keyof ResumeData['links'], value: string) => {
    if (!draft) return
    const links = { ...draft.parsed.links, [field]: value || null }
    saveDraft({
      ...draft,
      parsed: { ...draft.parsed, links },
      rawJson: { ...draft.rawJson, links: JSON.stringify(links, null, 2) },
    })
  }

  const updateSkills = (index: number, value: string) => {
    if (!draft) return
    const skills = [...draft.parsed.skills]
    skills[index] = value
    saveDraft({ ...draft, parsed: { ...draft.parsed, skills } })
  }

  const updateCollection = (
    field: CollectionField,
    rows: ResumeRecord[],
  ) => {
    if (!draft) return
    const parsed = { ...draft.parsed, [field]: rows }
    saveDraft({
      ...draft,
      parsed,
      rawJson: draft.rawMode[field]
        ? draft.rawJson
        : { ...draft.rawJson, [field]: JSON.stringify(rows, null, 2) },
    })
  }

  const updateRow = (field: CollectionField, index: number, key: string, value: string | number | string[] | null) => {
    if (!draft) return
    const rows = [...draft.parsed[field]]
    rows[index] = { ...rows[index], [key]: value }
    updateCollection(field, rows)
  }

  const addRow = (field: CollectionField) => {
    if (!draft) return
    updateCollection(field, [...draft.parsed[field], { ...EMPTY_ROWS[field] }])
  }

  const removeRow = (field: CollectionField, index: number) => {
    if (!draft) return
    updateCollection(field, draft.parsed[field].filter((_, rowIndex) => rowIndex !== index))
  }

  const updateRawJson = (field: ResumeJsonSection, value: string) => {
    if (!draft) return
    let parsed = draft.parsed
    if (field === 'links') {
      const links = parseResumeLinks(value)
      if (links) parsed = { ...parsed, links }
    } else {
      const rows = parseResumeRows(value, field)
      if (rows) parsed = { ...parsed, [field]: rows }
    }
    setError('')
    saveDraft({
      ...draft,
      parsed,
      rawJson: { ...draft.rawJson, [field]: value },
    })
  }

  const toggleRawJson = (field: ResumeJsonSection) => {
    if (!draft) return
    if (draft.rawMode[field]) {
      const isValid = field === 'links'
        ? parseResumeLinks(draft.rawJson.links) !== null
        : parseResumeRows(draft.rawJson[field], field) !== null
      if (!isValid) {
        setError(`${FIELD_LABELS[field]} JSON must be valid before switching to structured editing.`)
        return
      }
    }
    setError('')
    saveDraft({
      ...draft,
      rawMode: { ...draft.rawMode, [field]: !draft.rawMode[field] },
    })
  }

  const confirmParsedData = async () => {
    if (!draft) return
    let updatedParsed = draft.parsed
    for (const field of Object.keys(draft.rawMode) as ResumeJsonSection[]) {
      if (!draft.rawMode[field]) continue
      if (field === 'links') {
        const links = parseResumeLinks(draft.rawJson.links)
        if (!links) {
          setError('Links JSON must be a valid object with github, linkedin, and portfolio values.')
          return
        }
        updatedParsed = { ...updatedParsed, links }
      } else {
        const rows = parseResumeRows(draft.rawJson[field], field)
        if (!rows) {
          setError(`${COLLECTION_LABELS[field]} JSON must be a valid array of objects.`)
          return
        }
        updatedParsed = { ...updatedParsed, [field]: rows }
      }
    }
    const missingChoice = Object.entries(fieldValues(updatedParsed)).find(
      ([field, value]) => isPresent(value) && !draft.actions[field],
    )
    if (missingChoice) {
      setError(`Choose an action for ${FIELD_LABELS[missingChoice[0]] ?? missingChoice[0]} before confirming.`)
      return
    }

    setIsSaving(true)
    setError('')
    try {
      await api.post('/profiles/student/resume/confirm', {
        parsed: updatedParsed,
        field_actions: draft.actions,
      })
      showToast('Resume details added to your profile.', 'success')
      navigate(routes.studentProfile, { replace: true, state: null })
    } catch (requestError: unknown) {
      setError(resumeRequestErrorMessage(requestError, 'Could not save parsed resume details.'))
    } finally {
      setIsSaving(false)
    }
  }

  const discardPreview = async () => {
    setIsDiscarding(true)
    setError('')
    try {
      await api.delete('/profiles/student/resume/preview')
      navigate(routes.studentProfile, { replace: true, state: null })
    } catch (requestError: unknown) {
      setError(resumeRequestErrorMessage(requestError, 'Could not discard the resume preview.'))
    } finally {
      setIsDiscarding(false)
    }
  }

  const returnToProfile = () => {
    navigate(routes.studentProfile, { state: draft })
  }

  const renderAction = (field: string, value: unknown) => (
    <ActionSelect
      field={field}
      value={value}
      currentValue={currentValues[field]}
      action={draft?.actions[field]}
      onChange={setAction}
    />
  )

  const renderCollection = (field: CollectionField) => {
    if (!draft) return null
    const rows = draft.parsed[field]
    const raw = Boolean(draft.rawMode[field])
    return (
      <Section
        title={COLLECTION_LABELS[field]}
        description="Edit each entry directly, or switch to raw JSON if you need more control."
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          {renderAction(field, rows)}
          <Button type="button" size="sm" variant="outline" onClick={() => toggleRawJson(field)}>
            {raw ? 'Use structured rows' : 'Edit raw JSON'}
          </Button>
        </div>
        {field === 'education' && (
          <div className="grid gap-3 sm:grid-cols-3">
            {(['university', 'major', 'graduation_year'] as const).map((profileField) => (
              <div key={profileField}>{renderAction(profileField, values[profileField])}</div>
            ))}
          </div>
        )}
        {raw ? (
          <Textarea
            label={`${COLLECTION_LABELS[field]} JSON`}
            value={draft.rawJson[field]}
            rows={Math.min(14, Math.max(5, rows.length * 3))}
            onChange={(event) => updateRawJson(field, event.target.value)}
            error={parseResumeRows(draft.rawJson[field], field) === null ? 'Enter a valid JSON array of matching objects.' : undefined}
          />
        ) : (
          <div className="space-y-3">
            {rows.map((row, index) => (
              <article key={`${field}-${index}`} className="rounded-lg border border-slate-200 p-4 dark:border-slate-700">
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="text-sm font-medium text-slate-800 dark:text-slate-100">
                    {COLLECTION_LABELS[field]} {index + 1}
                  </h3>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`Remove ${COLLECTION_LABELS[field].toLowerCase()} ${index + 1}`}
                    onClick={() => removeRow(field, index)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  {ROW_FIELDS[field].map(({ key, label, type }) => {
                    const rowValue = row[key]
                    const value = Array.isArray(rowValue)
                      ? rowValue.join(', ')
                      : rowValue == null
                        ? ''
                        : String(rowValue)
                    const onChange = (inputValue: string) => {
                      const nextValue = type === 'list'
                        ? inputValue.split(',').map((item) => item.trim()).filter(Boolean)
                        : type === 'number'
                          ? inputValue === '' ? null : Number(inputValue)
                          : inputValue
                      updateRow(field, index, key, nextValue)
                    }
                    return (
                      <div key={key}>
                        {type === 'textarea' ? (
                          <Textarea
                            label={label}
                            rows={3}
                            value={value}
                            onChange={(event) => onChange(event.target.value)}
                          />
                        ) : (
                          <Input
                            label={label}
                            type={type === 'number' ? 'number' : 'text'}
                            value={value}
                            onChange={(event) => onChange(event.target.value)}
                          />
                        )}
                      </div>
                    )
                  })}
                </div>
              </article>
            ))}
            {!rows.length && (
              <p className="rounded-lg border border-dashed border-slate-300 p-4 text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
                No {COLLECTION_LABELS[field].toLowerCase()} entries were found.
              </p>
            )}
            <Button type="button" size="sm" variant="outline" onClick={() => addRow(field)}>
              <Plus className="mr-1.5 h-4 w-4" />
              Add {COLLECTION_LABELS[field].toLowerCase().replace(/s$/, '')}
            </Button>
          </div>
        )}
      </Section>
    )
  }

  return (
    <div className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
      <div className="mb-5">
        <Button type="button" size="sm" variant="ghost" onClick={returnToProfile}>
          <ArrowLeft className="mr-2 h-4 w-4" />
          Back to profile
        </Button>
      </div>
      <header className="mb-6">
        <p className="text-sm font-semibold uppercase tracking-wide text-indigo-600 dark:text-indigo-400">
          Resume review
        </p>
        <h1 className="mt-1 text-2xl font-bold text-slate-900 dark:text-white sm:text-3xl">
          Review and edit before confirming
        </h1>
        <p className="mt-2 max-w-3xl text-sm text-slate-600 dark:text-slate-300">
          Choose an action for each populated field. Existing profile values stay unchanged unless you choose to replace or merge them.
          Your draft stays in this tab’s navigation state and is not written to local or session storage.
        </p>
      </header>

      {error && (
        <div role="alert" className="mb-5 rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
          {error}
        </div>
      )}

      {isLoading ? (
        <div role="status" aria-label="Loading resume preview" className="space-y-4">
          {[1, 2, 3].map((item) => (
            <div key={item} className="animate-pulse rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-700 dark:bg-slate-900">
              <div className="mb-4 h-5 w-40 rounded bg-slate-200 dark:bg-slate-700" />
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="h-10 rounded bg-slate-100 dark:bg-slate-800" />
                <div className="h-10 rounded bg-slate-100 dark:bg-slate-800" />
              </div>
            </div>
          ))}
        </div>
      ) : empty ? (
        <section className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center dark:border-slate-700 dark:bg-slate-900">
          <h2 className="font-semibold text-slate-900 dark:text-white">No resume preview to review</h2>
          <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
            Return to your profile and choose “Parse resume for review” to create a preview.
          </p>
        </section>
      ) : draft ? (
        <div className="space-y-5">
          <Section title="Basics" description="Review contact details and profile summary.">
            <div className="grid gap-4 lg:grid-cols-2">
              {([
                ['name', 'Name', draft.parsed.name],
                ['email', 'Email', draft.parsed.email],
                ['phone', 'Phone', draft.parsed.phone],
                ['headline', 'Headline', draft.parsed.headline],
                ['summary', 'Summary', draft.parsed.summary],
              ] as const).map(([field, label, value]) => {
                const actionKey = field === 'name' ? 'full_name' : field === 'summary' ? 'bio' : field
                return (
                  <div key={field} className="grid gap-3 md:grid-cols-[minmax(0,1fr)_16rem] md:items-end">
                    {field === 'summary' ? (
                      <Textarea
                        label={label}
                        rows={4}
                        value={value ?? ''}
                        onChange={(event) => updateBasic(field, event.target.value)}
                      />
                    ) : (
                      <Input
                        label={label}
                        value={value ?? ''}
                        onChange={(event) => updateBasic(field, event.target.value)}
                      />
                    )}
                    {renderAction(actionKey, values[actionKey])}
                  </div>
                )
              })}
            </div>
            <div className="border-t border-slate-200 pt-4 dark:border-slate-700">
              <h3 className="mb-3 text-sm font-semibold text-slate-800 dark:text-slate-100">Links</h3>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                <Button type="button" size="sm" variant="outline" onClick={() => toggleRawJson('links')}>
                  {draft.rawMode.links ? 'Use structured fields' : 'Edit raw JSON'}
                </Button>
              </div>
              {draft.rawMode.links ? (
                <>
                  <div className="mb-4 grid gap-3 sm:grid-cols-3">
                    {(['github', 'linkedin', 'portfolio'] as const).map((field) => (
                      <div key={field}>{renderAction(field, draft.parsed.links[field])}</div>
                    ))}
                  </div>
                  <Textarea
                    label="Links JSON"
                    rows={5}
                    value={draft.rawJson.links}
                    onChange={(event) => updateRawJson('links', event.target.value)}
                    error={parseResumeLinks(draft.rawJson.links) === null ? 'Enter a valid links JSON object.' : undefined}
                  />
                </>
              ) : (
                <div className="grid gap-4 sm:grid-cols-2">
                  {([
                    ['github', 'GitHub'],
                    ['linkedin', 'LinkedIn'],
                    ['portfolio', 'Portfolio'],
                  ] as const).map(([field, label]) => (
                    <div key={field} className="grid gap-3 md:grid-cols-[minmax(0,1fr)_16rem] md:items-end">
                      <Input
                        label={label}
                        value={draft.parsed.links[field] ?? ''}
                        onChange={(event) => updateLinks(field, event.target.value)}
                      />
                      {renderAction(field, draft.parsed.links[field])}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Section>

          <Section title="Skills" description="Add, edit, or remove individual skills.">
            <div className="space-y-3">
              <div className="flex flex-wrap items-end justify-between gap-3">
                {renderAction('skills', values.skills)}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => saveDraft({ ...draft, parsed: { ...draft.parsed, skills: [...draft.parsed.skills, ''] } })}
                >
                  <Plus className="mr-1.5 h-4 w-4" />
                  Add skill
                </Button>
              </div>
              {draft.parsed.skills.map((skill, index) => (
                <div key={`skill-${index}`} className="flex flex-wrap items-end gap-3">
                  <Input
                    label={`Skill ${index + 1}`}
                    value={skill}
                    onChange={(event) => updateSkills(index, event.target.value)}
                    className="min-w-[12rem] flex-1"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`Remove skill ${index + 1}`}
                    onClick={() => {
                      const skills = draft.parsed.skills.filter((_, skillIndex) => skillIndex !== index)
                      saveDraft({ ...draft, parsed: { ...draft.parsed, skills } })
                    }}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              ))}
              {!draft.parsed.skills.some((skill) => skill.trim()) && (
                <p className="text-sm text-slate-500 dark:text-slate-400">No skills were found in this resume.</p>
              )}
            </div>
          </Section>

          {renderCollection('education')}
          {renderCollection('experience')}
          {renderCollection('projects')}
          {renderCollection('certifications')}

          <div className="sticky bottom-0 flex flex-wrap justify-end gap-3 border-t border-slate-200 bg-slate-50/95 py-4 backdrop-blur dark:border-slate-700 dark:bg-slate-950/95">
            <Button type="button" variant="outline" isLoading={isDiscarding} onClick={discardPreview}>
              <X className="mr-2 h-4 w-4" />
              Discard preview
            </Button>
            <Button type="button" isLoading={isSaving} onClick={confirmParsedData}>
              <Check className="mr-2 h-4 w-4" />
              Confirm profile updates
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
