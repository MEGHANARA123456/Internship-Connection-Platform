import axios from 'axios'
import { api } from '../api/client'
import type { ChatFeedbackSourceType, ChatPage, ChatResponse, ChatRole, ChatbotStatus } from './types'

class InvalidChatbotResponseError extends Error {}

function isChatResponse(value: unknown): value is ChatResponse {
  return typeof value === 'object'
    && value !== null
    && 'answer' in value
    && typeof value.answer === 'string'
    && Boolean(value.answer.trim())
    && 'links' in value
    && Array.isArray(value.links)
    && value.links.every((link) => (
      typeof link === 'object'
      && link !== null
      && 'label' in link
      && typeof link.label === 'string'
      && 'route' in link
      && typeof link.route === 'string'
    ))
    && 'sources' in value
    && Array.isArray(value.sources)
    && value.sources.every((source) => (
      typeof source === 'object'
      && source !== null
      && 'id' in source
      && typeof source.id === 'string'
      && 'title' in source
      && typeof source.title === 'string'
      && 'route' in source
      && typeof source.route === 'string'
    ))
    && 'source_type' in value
    && (value.source_type === 'docs' || value.source_type === 'live data' || value.source_type === 'docs + live data' || value.source_type === 'none')
    && 'suggested_followups' in value
    && Array.isArray(value.suggested_followups)
    && value.suggested_followups.every((item) => typeof item === 'string')
    && 'category' in value
    && typeof value.category === 'string'
    && 'refused' in value
    && typeof value.refused === 'boolean'
    && 'needs_clarification' in value
    && (typeof value.needs_clarification === 'string' || value.needs_clarification === null)
    && (!('provider_fallback_reason' in value)
      || typeof value.provider_fallback_reason === 'string'
      || value.provider_fallback_reason === null)
    && (!('provider_retry_after' in value)
      || typeof value.provider_retry_after === 'number'
      || value.provider_retry_after === null)
}

function isChatbotStatus(value: unknown): value is ChatbotStatus {
  return typeof value === 'object'
    && value !== null
    && 'enabled' in value
    && typeof value.enabled === 'boolean'
    && 'mode' in value
    && (value.mode === 'retrieval' || value.mode === 'llm')
    && 'retrieval' in value
    && (value.retrieval === 'bm25' || value.retrieval === 'hybrid')
    && 'provider_ok' in value
    && typeof value.provider_ok === 'boolean'
    && 'provider_configured' in value
    && typeof value.provider_configured === 'boolean'
    && (!('fallback_reason' in value)
      || typeof value.fallback_reason === 'string'
      || value.fallback_reason === null)
    && 'rag_enabled' in value
    && typeof value.rag_enabled === 'boolean'
    && 'indexed_chunk_count' in value
    && typeof value.indexed_chunk_count === 'number'
    && 'last_indexed_at' in value
    && (typeof value.last_indexed_at === 'string' || value.last_indexed_at === null)
}

export interface ChatTurn {
  role: ChatRole
  content: string
}

export const MAX_CHAT_MESSAGE_CHARS = 500
const MAX_HISTORY_TURNS = 4
const MAX_HISTORY_CHARS = 500

function plainHistoryText(content: string, limit: number): string {
  return content
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/【[^】]*】/g, '')
    .replace(/\[(?:\d+|source[^\]]*|citation[^\]]*)\]/gi, '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/[*_~`>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
}

function trimmedHistory(history: ChatTurn[], limit = MAX_HISTORY_CHARS): ChatTurn[] {
  return history
    .slice(-MAX_HISTORY_TURNS)
    .map(({ role, content }) => ({ role, content: plainHistoryText(content, limit) }))
    .filter((turn) => turn.content.length > 0)
}

export async function askChatbot(
  message: string,
  history: ChatTurn[],
  page: ChatPage,
  previousSuggestions: string[] = [],
): Promise<ChatResponse> {
  const send = (turns: ChatTurn[]) => api.post<ChatResponse>(
    '/chatbot/ask',
    { message: message.slice(0, MAX_CHAT_MESSAGE_CHARS), history: turns, page, previous_suggestions: previousSuggestions.slice(-9) },
    { timeout: 10_000 },
  )
  let response: Awaited<ReturnType<typeof send>>
  try {
    response = await send(trimmedHistory(history))
  } catch (error) {
    if (axios.isAxiosError(error) && !error.response) {
      response = await send(trimmedHistory(history, 500))
    } else {
      throw error
    }
  }
  const result: unknown = response.data
  if (!isChatResponse(result)) throw new InvalidChatbotResponseError()
  return result
}

export async function getChatbotStatus(): Promise<ChatbotStatus> {
  const response = await api.get<ChatbotStatus>('/chatbot/status')
  const result: unknown = response.data
  if (!isChatbotStatus(result)) throw new InvalidChatbotResponseError()
  return result
}

export async function sendChatbotFeedback(
  turnId: string,
  rating: 'up' | 'down',
  sourceType: ChatFeedbackSourceType,
): Promise<void> {
  await api.post('/chatbot/feedback', {
    turn_id: turnId,
    rating,
    source_type: sourceType,
  })
}

export function chatbotError(error: unknown): { message: string; retryAfter?: number } {
  if (!axios.isAxiosError(error)) {
    return error instanceof InvalidChatbotResponseError
      ? { message: 'The help assistant returned an invalid response. Please retry.' }
      : { message: 'You appear to be offline. Check your connection, then retry.' }
  }
  if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
    return { message: 'The help assistant took too long to respond. Please retry.' }
  }
  const response = error.response
  if (response?.status === 429) {
    const retryAfter = Number(response.headers?.['retry-after'])
    return {
      message: `You’ve reached the help-chat limit. Please retry${Number.isFinite(retryAfter) && retryAfter > 0 ? ` in ${retryAfter} seconds` : ' shortly'}.`,
      retryAfter: Number.isFinite(retryAfter) ? retryAfter : undefined,
    }
  }
  if (response?.status === 401) {
    return { message: 'Please sign in again to continue.' }
  }
  if (response?.status === 503) {
    const detail = response.data && typeof response.data === 'object'
      && 'detail' in response.data
      ? response.data.detail
      : undefined
    const providerMessages: Record<string, string> = {
      provider_not_configured: 'The help assistant is not configured. Contact an administrator.',
      provider_invalid_key: 'The help assistant provider rejected its credentials. Contact an administrator.',
      provider_quota: 'The help assistant provider has no available quota. Please retry later.',
      provider_rate_limited: 'The help assistant provider is rate-limited. Please retry shortly.',
      provider_timeout: 'The help assistant provider timed out. Please retry.',
      provider_model_not_found: 'The help assistant model was not found. Contact an administrator.',
      provider_invalid_response: 'The help assistant provider returned an invalid response. Please retry.',
      provider_unavailable: 'The help assistant provider is unavailable. Please retry.',
    }
    if (typeof detail === 'string' && providerMessages[detail]) {
      return { message: providerMessages[detail] }
    }
  }
  if (response?.status === 422) {
    const details = response.data && typeof response.data === 'object'
      && 'detail' in response.data
      ? response.data.detail
      : undefined
    if (Array.isArray(details) && details.some((item) => (
      item !== null
      && typeof item === 'object'
      && 'loc' in item
      && Array.isArray(item.loc)
      && item.loc.includes('message')
      && 'type' in item
      && item.type === 'string_too_long'
    ))) {
      return { message: `Message too long (max ${MAX_CHAT_MESSAGE_CHARS} characters)` }
    }
    const fields = Array.isArray(details)
      ? [...new Set(details.flatMap((item) => {
        if (!item || typeof item !== 'object' || !('loc' in item) || !Array.isArray(item.loc)) return []
        const field = item.loc.at(-1)
        return typeof field === 'string' && field !== 'body' ? [field] : []
      }))]
      : []
    return {
      message: fields.length
        ? `The chat request has an invalid ${fields.join(', ')} field. Refresh and try again.`
        : 'The chat request was invalid. Refresh and try again.',
    }
  }
  if (response?.status === 403) {
    return { message: 'Your account is not permitted to use the help assistant.' }
  }
  if (!response) return { message: 'You appear to be offline. Check your connection, then retry.' }
  return { message: 'The help assistant is temporarily unavailable. Please retry.' }
}
