export type ResumeRecord = Record<string, string | number | string[] | null>

export type ResumeData = {
  name: string | null
  email: string | null
  phone: string | null
  headline: string | null
  summary: string | null
  skills: string[]
  education: ResumeRecord[]
  experience: ResumeRecord[]
  projects: ResumeRecord[]
  certifications: ResumeRecord[]
  links: { github: string | null; linkedin: string | null; portfolio: string | null }
}

export type ProfileValues = {
  full_name?: string
  bio?: string
  skills?: string
  university?: string
  major?: string
  graduation_year?: number
  github_username?: string
}

export type ResumeFieldAction = 'replace' | 'keep' | 'merge'
export type ResumeJsonSection = 'education' | 'experience' | 'projects' | 'certifications' | 'links'

export type ResumeReviewDraft = {
  kind: 'resume-review-draft-v1'
  resumeId: number | null
  parsed: ResumeData
  profile: ProfileValues
  actions: Record<string, ResumeFieldAction>
  rawJson: Record<ResumeJsonSection, string>
  rawMode: Partial<Record<ResumeJsonSection, boolean>>
}

const JSON_SECTIONS: ResumeJsonSection[] = [
  'education',
  'experience',
  'projects',
  'certifications',
  'links',
]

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

function isResumeData(value: unknown): value is ResumeData {
  if (!isRecord(value)) return false
  const nullableStrings = ['name', 'email', 'phone', 'headline', 'summary']
  if (!nullableStrings.every((key) => value[key] === null || typeof value[key] === 'string')) return false
  if (!Array.isArray(value.skills) || !value.skills.every((skill) => typeof skill === 'string')) return false
  if (!['education', 'experience', 'projects', 'certifications'].every((key) => (
    Array.isArray(value[key]) && (value[key] as unknown[]).every(isResumeRecord)
  ))) return false
  const links = value.links
  return isRecord(links)
    && ['github', 'linkedin', 'portfolio'].every((key) => (
      links[key] === null || typeof links[key] === 'string'
    ))
}

export function createResumeReviewDraft(
  parsed: ResumeData,
  profile: ProfileValues,
  resumeId: number | null = null,
): ResumeReviewDraft {
  return {
    kind: 'resume-review-draft-v1',
    resumeId,
    parsed,
    profile,
    actions: {},
    rawJson: {
      education: JSON.stringify(parsed.education, null, 2),
      experience: JSON.stringify(parsed.experience, null, 2),
      projects: JSON.stringify(parsed.projects, null, 2),
      certifications: JSON.stringify(parsed.certifications, null, 2),
      links: JSON.stringify(parsed.links, null, 2),
    },
    rawMode: {},
  }
}

export function readResumeReviewDraft(value: unknown): ResumeReviewDraft | null {
  if (
    !isRecord(value)
    || value.kind !== 'resume-review-draft-v1'
    || (value.resumeId !== null && typeof value.resumeId !== 'number')
    || !isResumeData(value.parsed)
    || !isRecord(value.profile)
    || !isRecord(value.actions)
    || !isRecord(value.rawJson)
    || !isRecord(value.rawMode)
  ) {
    return null
  }
  const actions = value.actions
  const rawJson = value.rawJson
  const rawMode = value.rawMode
  if (
    !Object.values(actions).every((action) => (
      action === 'replace' || action === 'keep' || action === 'merge'
    ))
    || !JSON_SECTIONS.every((section) => typeof rawJson[section] === 'string')
    || !Object.values(rawMode).every((enabled) => typeof enabled === 'boolean')
  ) {
    return null
  }
  return value as ResumeReviewDraft
}

export function resumeRequestErrorMessage(error: unknown, fallback: string): string {
  if (!isRecord(error)) return fallback
  const response = isRecord(error.response) ? error.response : null
  const responseData = response && isRecord(response.data) ? response.data : null
  const detail = responseData?.detail
  const nestedDetail = isRecord(detail) ? detail : null
  const detailText = typeof detail === 'string'
    ? detail
    : typeof nestedDetail?.message === 'string'
      ? nestedDetail.message
      : ''
  const codeValue = responseData?.error_code
    ?? responseData?.code
    ?? nestedDetail?.error_code
    ?? nestedDetail?.code
  const code = typeof codeValue === 'string' ? `Code: ${codeValue}` : ''
  const status = typeof response?.status === 'number' ? `HTTP ${response.status}` : ''
  const message = detailText || (typeof error.message === 'string' ? error.message : fallback)
  return [message, code, status].filter(Boolean).join(' · ')
}
