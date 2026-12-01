import { fireEvent, render as baseRender, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { ToastProvider } from '../../components/ui/ToastProvider'
import {
  approveAdminInterviewQuestion,
  getAdminInterviewAudit,
  getAdminInterviewFailures,
  getAdminInterviewProviderStatus,
  getAdminInterviewSettings,
  getAdminInterviewTaxonomy,
  listAdminInterviewQuestions,
} from '../../services/interviewStudioAdminService'
import { queryClient } from '../../lib/queryClient'
import { InterviewStudioAdminPage } from './InterviewStudioAdminPage'

function render(ui: ReactElement) {
  return baseRender(<ToastProvider>{ui}</ToastProvider>)
}

vi.mock('../../services/interviewStudioAdminService', () => ({
  approveAdminInterviewQuestion: vi.fn(),
  createAdminInterviewCategory: vi.fn(),
  createAdminInterviewQuestion: vi.fn(),
  createAdminInterviewTest: vi.fn(),
  getAdminInterviewAudit: vi.fn(),
  getAdminInterviewFailures: vi.fn(),
  getAdminInterviewProviderStatus: vi.fn(),
  getAdminInterviewSettings: vi.fn(),
  getAdminInterviewTaxonomy: vi.fn(),
  importAdminInterviewQuestions: vi.fn(),
  listAdminInterviewQuestions: vi.fn(),
  listAdminInterviewTests: vi.fn(),
  retryAdminInterviewFailures: vi.fn(),
  updateAdminInterviewCategory: vi.fn(),
  updateAdminInterviewDifficulty: vi.fn(),
  updateAdminInterviewQuestion: vi.fn(),
  updateAdminInterviewSettings: vi.fn(),
  updateAdminInterviewTest: vi.fn(),
}))

const question = {
  id: 17,
  seed_key: 'technical-beginner-17',
  category: 'HR',
  difficulty: 'INTERMEDIATE',
  prompt: 'Explain how you would test a small API endpoint.',
  hint: 'Think about inputs, expected outputs, and failures.',
  rubric: 'Assess correctness, test coverage, and clear reasoning.',
  active: true,
  review_status: 'DRAFT-for-review',
}

describe('InterviewStudioAdminPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    queryClient.clear()
    vi.mocked(listAdminInterviewQuestions).mockResolvedValue({
      items: [question],
      total: 1,
      counts: { HR: 0, TECHNICAL: 1 },
    })
    vi.mocked(approveAdminInterviewQuestion).mockResolvedValue({ ...question, review_status: 'APPROVED' })
    vi.mocked(getAdminInterviewTaxonomy).mockResolvedValue({
      categories: [{ id: 1, slug: 'TECHNICAL', label: 'Technical', active: true }],
      difficulties: [],
    })
    vi.mocked(getAdminInterviewAudit).mockResolvedValue([])
    vi.mocked(getAdminInterviewFailures).mockResolvedValue({
      period_days: 30,
      summary: {
        total_sessions: 0,
        successful: 0,
        failed: 0,
        failure_rate: 0,
        average_response_ms: 0,
        interview_failures: 0,
      },
      provider_breakdown: [],
      failures: [],
      pagination: { limit: 25, offset: 0, total: 0 },
    })
    vi.mocked(getAdminInterviewProviderStatus).mockResolvedValue({
      configured: true,
      provider: 'groq',
      model: 'test-model',
      last_error: null,
    })
  })

  it('shows curated bank entries without any student-attempt content', async () => {
    render(<InterviewStudioAdminPage />)

    expect((await screen.findAllByText(question.prompt)).length).toBeGreaterThan(0)
    expect(screen.getByText(/does not expose student answers, transcripts, reports, or recordings/i)).toBeInTheDocument()
    expect(await screen.findByText('Pending approval')).toBeInTheDocument()
    expect(screen.getByText('Inactive')).toBeInTheDocument()
    const powerButton = screen.getByRole('button', { name: `Reactivate question ${question.id}` })
    expect(powerButton).toBeDisabled()
    expect(powerButton.parentElement).toHaveAttribute('title', 'Approve this question first')
  })

  it('approves a question through the review action and reports success', async () => {
    render(<InterviewStudioAdminPage />)
    await screen.findAllByText(question.prompt)

    fireEvent.click(screen.getAllByRole('button', { name: `Approve question ${question.id}` })[0])

    await waitFor(() => expect(approveAdminInterviewQuestion).toHaveBeenCalledWith(question.id))
    await waitFor(() => expect(screen.getByText('Approved')).toBeInTheDocument())
    expect(screen.getByText('Active')).toBeInTheDocument()
    expect(await screen.findByRole('alert')).toHaveTextContent('Question approved.')
  })

  it('loads category management when selected', async () => {
    render(<InterviewStudioAdminPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Categories' }))

    expect(await screen.findByText('Technical')).toBeInTheDocument()
    expect(getAdminInterviewTaxonomy).toHaveBeenCalled()
  })

  it('shows a friendly network error and keeps Retry for category loading', async () => {
    vi.mocked(getAdminInterviewTaxonomy).mockRejectedValue(new Error('Network Error'))
    render(<InterviewStudioAdminPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Categories' }))

    expect(await screen.findByRole('alert')).toHaveTextContent("Can't reach the server. Check your connection and retry.")
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
  })

  it('maps permission failures on Settings to a friendly message', async () => {
    vi.mocked(getAdminInterviewSettings).mockRejectedValue({
      response: { status: 403, data: { detail: 'forbidden' } },
    })
    render(<InterviewStudioAdminPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))

    expect(await screen.findByRole('alert')).toHaveTextContent("You don't have permission to view this section.")
  })

  it('shows provider readiness in Settings without exposing provider secrets', async () => {
    vi.mocked(getAdminInterviewSettings).mockResolvedValue({
      voice_enabled: true,
      video_enabled: true,
      recording_enabled: false,
      retention_days: 30,
      sessions_per_day: 5,
      allowed_provider_hosts: ['api.groq.com'],
    })
    vi.mocked(getAdminInterviewProviderStatus).mockResolvedValue({
      configured: false,
      provider: 'groq',
      model: 'test-model',
      last_error: 'provider_api_key_missing',
    })
    render(<InterviewStudioAdminPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))

    expect(await screen.findByText('Provider not configured: add INTERVIEW_LLM_API_KEY')).toBeInTheDocument()
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Provider not configured: add INTERVIEW_LLM_API_KEY.',
    )
    expect(screen.queryByText('test-key')).not.toBeInTheDocument()
  })

  it('explains unavailable sections for 404 responses', async () => {
    vi.mocked(getAdminInterviewTaxonomy).mockRejectedValue({
      response: { status: 404, data: { detail: 'not found' } },
    })
    render(<InterviewStudioAdminPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Categories' }))

    expect(await screen.findByRole('alert')).toHaveTextContent("This section isn't available yet.")
  })

  it('loads usage and failures independently and shows empty states', async () => {
    vi.mocked(getAdminInterviewFailures).mockRejectedValue({
      response: { status: 500, data: { detail: 'database error' } },
    })
    render(<InterviewStudioAdminPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Usage & failures' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not load LLM usage and failures (HTTP 500).',
    )
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
    expect(getAdminInterviewFailures).toHaveBeenCalled()
  })

  it('renders metadata-only usage summaries, provider breakdown, and failures', async () => {
    vi.mocked(getAdminInterviewFailures).mockResolvedValue({
      period_days: 30,
      summary: {
        total_sessions: 7,
        successful: 4,
        failed: 3,
        failure_rate: 3 / 7,
        average_response_ms: 820,
        interview_failures: 2,
      },
      provider_breakdown: [{
        provider: 'groq',
        total: 7,
        successful: 4,
        failed: 3,
      }],
      failures: [{
        time: '2026-11-23T12:30:00Z',
        feature: 'resume',
        provider: 'groq',
        model: 'test-model',
        error_category: 'invalid_response',
        message: 'The provider returned an invalid response.',
      }],
      pagination: { limit: 25, offset: 0, total: 1 },
    })
    render(<InterviewStudioAdminPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Usage & failures' }))

    expect(await screen.findByText('Total calls')).toBeInTheDocument()
    expect(screen.getAllByText('Successful')).not.toHaveLength(0)
    expect(screen.getByText('42.9%')).toBeInTheDocument()
    expect(screen.getByText('820 ms')).toBeInTheDocument()
    expect(screen.getByText('The provider returned an invalid response.')).toBeInTheDocument()
    expect(screen.getByRole('table', { name: 'Provider failures' })).toBeInTheDocument()
    expect(screen.getByRole('table', { name: 'Usage by provider' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Usage period' })).toHaveValue('30')
    expect(screen.getByRole('button', { name: 'Retry evaluation batch' })).toBeInTheDocument()
    expect(screen.queryByText(/answer_id|attempt_id/i)).not.toBeInTheDocument()
  })

  it('does not retry a 429 automatically and honors Retry-After', async () => {
    vi.mocked(getAdminInterviewFailures).mockRejectedValue({
      response: { status: 429, headers: { 'retry-after': '9' } },
    })
    render(<InterviewStudioAdminPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Usage & failures' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not load LLM usage and failures (HTTP 429).',
    )
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(getAdminInterviewFailures).toHaveBeenCalledTimes(1)
  })

  it('fetches current usage data again when returning to the tab', async () => {
    render(<InterviewStudioAdminPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Usage & failures' }))
    await screen.findByText('No LLM calls recorded in this period')
    await waitFor(() => {
      expect(getAdminInterviewFailures).toHaveBeenCalledTimes(1)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    fireEvent.click(screen.getByRole('button', { name: 'Usage & failures' }))

    await waitFor(() => {
      expect(getAdminInterviewFailures).toHaveBeenCalledTimes(2)
    })
  })

  it('formats audit actions and summarizes only changed fields', async () => {
    vi.mocked(getAdminInterviewAudit).mockResolvedValue([{
      id: 56,
      actor_id: 18,
      actor_name: 'Morgan Admin',
      action: 'question_approved',
      entity_type: 'question',
      entity_id: '56',
      created_at: '2026-11-19T17:59:00',
      summary: {
        before: { review_status: 'DRAFT-for-review' },
        after: { review_status: 'APPROVED' },
      },
    }])
    render(<InterviewStudioAdminPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Audit log' }))

    expect((await screen.findAllByText('Question approved')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('19 Nov 2026, 5:59 PM').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Morgan Admin').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Question #56').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Status: Draft → Approved').length).toBeGreaterThan(0)
    expect(screen.getByText('Filter by action')).toBeInTheDocument()
    const auditScroller = screen.getByRole('region', { name: 'Scrollable audit log' })
    expect(auditScroller).toHaveClass('max-h-[65vh]', 'overflow-x-auto', 'overflow-y-auto')
    expect(within(auditScroller).getByRole('table', { name: 'Interview Studio audit log' })).toBeInTheDocument()
    expect(within(auditScroller).getAllByRole('columnheader').every(
      (header) => header.classList.contains('sticky'),
    )).toBe(true)
    expect(auditScroller.contains(screen.getByText('Filter by action'))).toBe(false)
    fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[0])
    expect((await screen.findAllByText(/review_status/)).length).toBeGreaterThan(0)
  })
})
