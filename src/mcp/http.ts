import { errorMessage } from '../core/errors.ts'
import { McpError, oneLine } from './errors.ts'
import type { JsonRpcId, JsonRpcMessage, Transport } from './jsonrpc.ts'

export interface HttpOptions {
  url: string
  /** Sent with every request, already expanded. */
  headers: Record<string, string>
  fetch: typeof fetch
  /** Largest response body or SSE event accepted, in characters. */
  maxMessageChars: number
  /** Blanks out secrets in text the server or the platform supplied, before it is shortened. */
  redact: (text: string) => string
}

const SESSION_ID = /^[\x21-\x7e]{1,1024}$/
const ERROR_BODY_CHARS = 4000
const CLOSE_TIMEOUT_MS = 2000
const BREAK = /\r\n|\n|\r/g

function fetchFailure(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined
  const code =
    typeof cause === 'object' && cause !== null && 'code' in cause ? String(cause.code) : ''
  return code === '' ? errorMessage(error) : `${errorMessage(error)} (${code})`
}

/** Reads a body as text, giving up when it grows past `max` characters. */
async function readText(response: Response, max: number): Promise<string> {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      text += decoder.decode(value, { stream: true })
      if (text.length > max) {
        throw new McpError('mcp_protocol', `the response is longer than ${max} characters`)
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

/** Streamable HTTP: every message is a POST; the answer is a JSON body or an SSE stream. */
export class HttpTransport implements Transport {
  onMessage: (message: unknown) => void = () => {}
  onClose: (reason: string, refused?: JsonRpcId) => void = () => {}

  readonly #options: HttpOptions
  readonly #headers: Array<[string, string]> = []
  readonly #abort = new AbortController()
  #closed: string | undefined
  #sessionId: string | undefined
  #protocolVersion: string | undefined

  constructor(options: HttpOptions) {
    this.#options = options
    let url: URL | undefined
    try {
      url = new URL(options.url)
    } catch {
      url = undefined
    }
    if (url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      throw new McpError('mcp_config', 'the url must be an http:// or https:// address')
    }
    if (url.username !== '' || url.password !== '') {
      throw new McpError(
        'mcp_config',
        'the url must not carry a user name or password; send credentials in "headers"',
      )
    }
    for (const [name, value] of Object.entries(options.headers)) {
      try {
        new Headers([[name, value]])
      } catch {
        // The platform's message would quote the value.
        throw new McpError('mcp_config', `the header "${name}" is not a valid HTTP header`)
      }
      this.#headers.push([name, value])
    }
  }

  setProtocolVersion(version: string): void {
    this.#protocolVersion = version
  }

  async send(message: JsonRpcMessage, signal?: AbortSignal): Promise<void> {
    if (this.#closed !== undefined) {
      throw new McpError('mcp_disconnected', this.#closed).asUnsent()
    }
    const isRequest = message.method !== undefined && message.id !== undefined
    const sentSession = this.#sessionId

    let response: Response
    try {
      response = await this.#options.fetch(this.#options.url, {
        method: 'POST',
        headers: this.#requestHeaders({
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        }),
        body: JSON.stringify(message),
        signal: AbortSignal.any(
          signal === undefined ? [this.#abort.signal] : [this.#abort.signal, signal],
        ),
        // Following a redirect would hand the configured headers to another address.
        redirect: 'manual',
      })
    } catch (error) {
      throw new McpError(
        'mcp_transport',
        `the request failed: ${this.#options.redact(fetchFailure(error))}`,
      )
    }

    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined)
      throw new McpError(
        'mcp_transport',
        `the server answered with a redirect (HTTP ${response.status}), which is not followed; set "url" to the final address`,
      )
    }
    if (response.status === 404 && sentSession !== undefined) {
      await response.body?.cancel().catch(() => undefined)
      const reason = 'the server ended the session (HTTP 404)'
      // The server turned this message down for its session id: it did not act on it.
      this.#fail(reason, message.id)
      throw new McpError('mcp_disconnected', reason).asUnsent()
    }
    if (!response.ok) throw new McpError('mcp_transport', await this.#describeFailure(response))

    if (message.method === 'initialize') {
      const session = response.headers.get('mcp-session-id')
      if (session !== null) {
        if (!SESSION_ID.test(session)) {
          await response.body?.cancel().catch(() => undefined)
          throw new McpError('mcp_protocol', 'the server sent a malformed session id')
        }
        this.#sessionId = session
      }
    }
    if (!isRequest) {
      await response.body?.cancel().catch(() => undefined)
      return
    }

    const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
    let answered = false
    const deliver = (received: unknown): boolean => {
      const answers = (Array.isArray(received) ? received : [received]).some(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as JsonRpcMessage).id === message.id &&
          (entry as JsonRpcMessage).method === undefined,
      )
      answered ||= answers
      this.onMessage(received)
      return answers
    }
    if (type === 'application/json') {
      const text = await readText(response, this.#options.maxMessageChars)
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new McpError('mcp_protocol', 'the response body is not valid JSON')
      }
      deliver(parsed)
    } else if (type === 'text/event-stream') {
      await this.#readEvents(response, deliver)
    } else {
      await response.body?.cancel().catch(() => undefined)
      throw new McpError(
        'mcp_protocol',
        `the response is neither JSON nor an event stream (content type "${oneLine(type ?? '', 60)}")`,
      )
    }
    if (!answered) {
      throw new McpError('mcp_protocol', 'the response ended without an answer to the request')
    }
  }

  async close(): Promise<void> {
    const wasOpen = this.#closed === undefined
    this.#fail('the connection was closed')
    this.#abort.abort()
    if (!wasOpen || this.#sessionId === undefined) return
    try {
      const response = await this.#options.fetch(this.#options.url, {
        method: 'DELETE',
        headers: this.#requestHeaders({}),
        signal: AbortSignal.timeout(CLOSE_TIMEOUT_MS),
        redirect: 'manual',
      })
      await response.body?.cancel()
    } catch {
      // Ending the session is a courtesy; servers may refuse or be gone.
    }
  }

  #fail(reason: string, refused?: JsonRpcId): void {
    if (this.#closed !== undefined) return
    this.#closed = reason
    this.onClose(reason, refused)
  }

  /** Configured headers first, so they cannot replace the ones the protocol needs. */
  #requestHeaders(own: Record<string, string>): Headers {
    const headers = new Headers(this.#headers)
    for (const [name, value] of Object.entries(own)) headers.set(name, value)
    if (this.#protocolVersion !== undefined) {
      headers.set('mcp-protocol-version', this.#protocolVersion)
    }
    if (this.#sessionId !== undefined) headers.set('mcp-session-id', this.#sessionId)
    return headers
  }

  async #describeFailure(response: Response): Promise<string> {
    let detail = ''
    try {
      const body: unknown = JSON.parse(await readText(response, ERROR_BODY_CHARS))
      const error = (body as { error?: { message?: unknown } } | null)?.error
      if (typeof error?.message === 'string') {
        detail = `: ${oneLine(this.#options.redact(error.message), 200)}`
      }
    } catch {
      // Only a JSON-RPC error is worth quoting; an HTML error page is not.
    }
    const hint =
      response.status === 401 || response.status === 403
        ? ' (check the configured headers; signing in with OAuth is not supported)'
        : ''
    return `the server answered HTTP ${response.status}${hint}${detail}`
  }

  /** Delivers the messages of an SSE stream until one answers the request or the stream ends. */
  async #readEvents(response: Response, deliver: (message: unknown) => boolean): Promise<void> {
    if (response.body === null) return
    const max = this.#options.maxMessageChars
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffered = ''
    let event = ''
    let data: string[] = []
    let dataChars = 0

    const dispatch = (): boolean => {
      const text = data.join('\n')
      const isMessage = event === '' || event === 'message'
      event = ''
      data = []
      dataChars = 0
      if (!isMessage || text === '') return false
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return false
      }
      return deliver(parsed)
    }
    const line = (text: string): boolean => {
      if (text === '') return dispatch()
      if (text.startsWith(':')) return false
      const colon = text.indexOf(':')
      const field = colon === -1 ? text : text.slice(0, colon)
      let value = colon === -1 ? '' : text.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') event = value
      else if (field === 'data') {
        data.push(value)
        dataChars += value.length
      }
      return false
    }

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        buffered += decoder.decode(value, { stream: true })
        let start = 0
        for (;;) {
          BREAK.lastIndex = start
          const end = BREAK.exec(buffered)
          // A lone CR at the end may be the first half of a CRLF.
          if (end === null || (end[0] === '\r' && end.index === buffered.length - 1)) break
          const answered = line(buffered.slice(start, end.index))
          start = end.index + end[0].length
          if (answered) return
        }
        buffered = buffered.slice(start)
        if (buffered.length + dataChars > max) {
          throw new McpError('mcp_protocol', `an event is longer than ${max} characters`)
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }
  }
}
