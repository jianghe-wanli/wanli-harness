import { ContextOverflowError, HarnessError, ProviderError, errorMessage } from '../core/errors.ts'

/** A `ProviderError` that may carry the server's requested wait. */
export class RetryableProviderError extends ProviderError {
  readonly retryAfterMs: number | undefined

  constructor(message: string, details: { status?: number; retryAfterMs?: number } = {}) {
    super(message, { status: details.status, retryable: true })
    this.retryAfterMs = details.retryAfterMs
  }
}

const OVERFLOW_CODES = new Set(['context_length_exceeded', 'context_window_exceeded'])

const OVERFLOW_MESSAGE = new RegExp(
  [
    'maximum context length',
    'context[ _-]?(length|window|size)',
    'prompt is too long',
    'input is too long',
    'too many (input )?tokens',
    'exceeds? the (maximum|max|model).{0,40}tokens',
    'reduce the length of (the|your) (messages|prompt|input)',
    'range of input length',
  ].join('|'),
  'i',
)

/** Statuses on which an error body may describe an oversized prompt. */
const OVERFLOW_STATUSES = new Set([400, 413, 422])

/** Throttling errors mention token counts too, but shrinking the prompt does not help. */
const RATE_LIMIT = /rate[ _-]?limit|per[ _-](minute|day)|\b[tr]pm\b|throttl/i

export function isContextOverflow(status: number | undefined, code: string, message: string) {
  if (status !== undefined && !OVERFLOW_STATUSES.has(status)) return false
  if (OVERFLOW_CODES.has(code)) return true
  if (RATE_LIMIT.test(code) || RATE_LIMIT.test(message)) return false
  if (OVERFLOW_MESSAGE.test(message)) return true
  return status === 413
}

/** Builds a scrubber that removes the API key from any text shown to users. */
export function createRedactor(apiKey: string): (text: string) => string {
  return (text) =>
    text
      .replaceAll(apiKey, '[redacted]')
      .replace(/(bearer\s+)[^\s"',]+/gi, '$1[redacted]')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
      .replace(/\bAIza[A-Za-z0-9_-]{16,}/g, '[redacted]')
}

const MAX_DETAIL_CHARS = 500

/** Call it on redacted text: cutting first could leave part of a secret the redactor no longer recognises. */
function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_DETAIL_CHARS ? `${flat.slice(0, MAX_DETAIL_CHARS)}…` : flat
}

interface ErrorBody {
  message: string
  code: string
  /** Wait a Google `RetryInfo` detail asks for. */
  retryAfterMs?: number
}

/** `"34s"` or `"1.5s"`, the form of `google.rpc.RetryInfo.retryDelay`. */
function parseRetryDelay(details: unknown): number | undefined {
  if (!Array.isArray(details)) return undefined
  for (const detail of details) {
    if (typeof detail !== 'object' || detail === null) continue
    const delay = (detail as Record<string, unknown>).retryDelay
    const match = typeof delay === 'string' ? /^(\d+(?:\.\d+)?)s$/.exec(delay.trim()) : null
    if (match) return Number(match[1]) * 1000
  }
  return undefined
}

function parseErrorBody(body: string): ErrorBody {
  try {
    let parsed: unknown = JSON.parse(body)
    // Gemini wraps the error of a streaming request in an array.
    if (Array.isArray(parsed)) parsed = parsed[0]
    if (typeof parsed === 'object' && parsed !== null) {
      const root = parsed as Record<string, unknown>
      const error = root.error
      if (typeof error === 'string') return { message: error, code: '' }
      const source = (typeof error === 'object' && error !== null ? error : root) as Record<
        string,
        unknown
      >
      const message = typeof source.message === 'string' ? source.message : ''
      // OpenAI: `code` or `type`; Anthropic: `type`; Google: numeric `code` and a `status` name.
      const code =
        [source.code, source.type, source.status].find(
          (value): value is string => typeof value === 'string' && value !== '',
        ) ?? ''
      if (message !== '' || code !== '') {
        const retryAfterMs = parseRetryDelay(source.details)
        return {
          message: message || code,
          code,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        }
      }
    }
  } catch {
    // Not JSON: fall through and report the raw text.
  }
  return { message: body, code: '' }
}

/** Parses `Retry-After` as delta-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null || value.trim() === '') return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now)
}

export interface FailureContext {
  redact: (text: string) => string
  apiKeyEnv: string
}

/** Statuses worth another attempt when the server does not say otherwise. */
function isTransient(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

export function httpFailure(
  ctx: FailureContext,
  status: number,
  body: string,
  headers: Headers,
): HarnessError {
  const { message, code, retryAfterMs } = parseErrorBody(body)
  const detail = clip(ctx.redact(message)) || 'no error details'
  if (isContextOverflow(status, code, message)) {
    return new ContextOverflowError(`The request exceeds the model context window: ${detail}`)
  }
  let text = `Model request failed (HTTP ${status}): ${detail}`
  if (status === 401 || status === 403 || /api[ _-]?key/i.test(message)) {
    text += ` Check the API key in ${ctx.apiKeyEnv}.`
  }
  // Anthropic says outright whether another attempt can help.
  const advice = headers.get('x-should-retry')
  const transient = advice === 'true' || (advice !== 'false' && isTransient(status))
  if (transient && code !== 'insufficient_quota') {
    return new RetryableProviderError(text, {
      status,
      retryAfterMs: parseRetryAfter(headers.get('retry-after'), Date.now()) ?? retryAfterMs,
    })
  }
  return new ProviderError(text, { status })
}

export function streamFailure(ctx: FailureContext, code: string, message: string): HarnessError {
  const detail = clip(ctx.redact(message))
  if (isContextOverflow(undefined, code, message)) {
    return new ContextOverflowError(`The request exceeds the model context window: ${detail}`)
  }
  return new RetryableProviderError(`Model stream failed: ${detail}`)
}

export function networkFailure(ctx: FailureContext, what: string, error: unknown): HarnessError {
  let detail = errorMessage(error)
  const cause = error instanceof Error ? error.cause : undefined
  if (cause !== undefined) detail += ` (${errorMessage(cause)})`
  // The original error is deliberately not attached as `cause`: it may embed request headers.
  return new RetryableProviderError(`${what}: ${clip(ctx.redact(detail))}`)
}
