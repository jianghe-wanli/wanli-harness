import { errorMessage } from '../core/errors.ts'
import { McpError, oneLine } from './errors.ts'

export type JsonRpcId = number | string

export interface JsonRpcMessage {
  jsonrpc: '2.0'
  id?: JsonRpcId
  method?: string
  params?: unknown
  result?: unknown
  error?: { code: number; message: string }
}

/** Carries JSON-RPC messages to and from one server. */
export interface Transport {
  /**
   * Sends one message. For a request over a transport that answers on the
   * same exchange (HTTP), rejects when no response can arrive any more.
   * `signal` gives up on that exchange.
   */
  send(message: JsonRpcMessage, signal?: AbortSignal): Promise<void>
  /** Set by the client: called for every message the server sends. */
  onMessage: (message: unknown) => void
  /**
   * Set by the client: called once when the server can no longer be reached.
   * `refused` is the id of a request the server turned down without acting on it.
   */
  onClose: (reason: string, refused?: JsonRpcId) => void
  /** Ends the connection and whatever runs behind it. Safe to call twice. */
  close(): Promise<void>
  /** Told once the protocol version is agreed, for transports that must repeat it. */
  setProtocolVersion?(version: string): void
  /** What the server last logged, for transports that can know. */
  diagnostics?(): string
}

export interface RequestOptions {
  timeoutMs: number
  signal?: AbortSignal
  /** Whether giving up tells the server with `notifications/cancelled`. `initialize` must not. */
  cancellable?: boolean
}

interface Pending {
  resolve(value: unknown): void
  reject(error: McpError): void
}

const MAX_ERROR_TEXT = 300

export interface RpcClientOptions {
  /** Limit for sending a notification or a reply, which have no answer to wait for. */
  sendTimeoutMs: number
  /** Blanks out secrets in text a server supplied, before it is shortened. */
  redact: (text: string) => string
  /** Called for every notification the server sends. */
  onNotification?: (method: string) => void
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asMcpError(error: unknown): McpError {
  return error instanceof McpError ? error : new McpError('mcp_transport', errorMessage(error))
}

/** JSON-RPC 2.0 client side of one MCP connection. */
export class RpcClient {
  readonly #transport: Transport
  readonly #pending = new Map<number, Pending>()
  #nextId = 1
  readonly #options: RpcClientOptions
  #closed: string | undefined
  #closedAt: number | undefined

  constructor(transport: Transport, options: RpcClientOptions) {
    this.#transport = transport
    this.#options = options
    transport.onMessage = (message) => this.#receive(message)
    transport.onClose = (reason, refused) => this.#closeWith(reason, refused)
  }

  /** When the server stopped being reachable. */
  get closedAt(): number | undefined {
    return this.#closedAt
  }

  /** Why the server can no longer be reached, or `undefined` while it can. */
  get closedReason(): string | undefined {
    return this.#closed
  }

  /** Sends a request and resolves with its result. Rejects with an `McpError`. */
  request(method: string, params: unknown, options: RequestOptions): Promise<unknown> {
    if (this.#closed !== undefined) {
      return Promise.reject(new McpError('mcp_disconnected', this.#closed).asUnsent())
    }
    if (options.signal?.aborted === true) {
      return Promise.reject(new McpError('mcp_aborted', 'cancelled before it was sent'))
    }
    const id = this.#nextId++
    const exchange = new AbortController()
    const { signal, timeoutMs } = options

    return new Promise<unknown>((resolve, reject) => {
      let settled = false
      const settle = (finish: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.#pending.delete(id)
        finish()
        exchange.abort()
      }
      const giveUp = (error: McpError, reason: string): void =>
        settle(() => {
          if (options.cancellable !== false && this.#closed === undefined) {
            this.notify('notifications/cancelled', { requestId: id, reason }).catch(() => undefined)
          }
          reject(error)
        })
      const onAbort = (): void => giveUp(new McpError('mcp_aborted', 'cancelled'), 'cancelled')
      const timer = setTimeout(
        () =>
          giveUp(
            new McpError('mcp_timeout', `no response to "${method}" within ${timeoutMs} ms`),
            'timed out',
          ),
        timeoutMs,
      )
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#pending.set(id, {
        resolve: (value) => settle(() => resolve(value)),
        reject: (error) => settle(() => reject(error)),
      })
      const message: JsonRpcMessage = { jsonrpc: '2.0', id, method }
      if (params !== undefined) message.params = params
      this.#transport
        .send(message, exchange.signal)
        .catch((error: unknown) => settle(() => reject(asMcpError(error))))
    })
  }

  /** Sends a notification: nothing comes back. Gives up after `timeoutMs`. */
  async notify(method: string, params?: unknown, timeoutMs?: number): Promise<void> {
    if (this.#closed !== undefined) throw new McpError('mcp_disconnected', this.#closed)
    const message: JsonRpcMessage = { jsonrpc: '2.0', method }
    if (params !== undefined) message.params = params
    await this.#send(message, `"${method}"`, timeoutMs ?? this.#options.sendTimeoutMs)
  }

  /** Sends a message nothing answers; a server that does not take it must not hold the caller up. */
  async #send(message: JsonRpcMessage, what: string, timeoutMs: number): Promise<void> {
    const exchange = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new McpError('mcp_timeout', `the server did not take ${what} within ${timeoutMs} ms`),
        )
        exchange.abort()
      }, timeoutMs)
    })
    const sent = this.#transport.send(message, exchange.signal)
    // Loses the race when the timer fires first; the rejection that follows the abort is expected.
    sent.catch(() => undefined)
    try {
      await Promise.race([sent, expired])
    } catch (error) {
      throw asMcpError(error)
    } finally {
      clearTimeout(timer)
    }
  }

  #receive(message: unknown): void {
    if (Array.isArray(message)) {
      for (const entry of message) this.#receive(entry)
      return
    }
    if (!isObject(message) || message.jsonrpc !== '2.0') return
    const { id } = message
    if (typeof message.method === 'string') {
      if (typeof id === 'string' || typeof id === 'number') this.#answer(id, message.method)
      else if (id === undefined) this.#options.onNotification?.(message.method)
      return
    }
    if (typeof id !== 'number') return
    const pending = this.#pending.get(id)
    if (pending === undefined) return
    if (isObject(message.error)) {
      const code = typeof message.error.code === 'number' ? message.error.code : 0
      const text =
        typeof message.error.message === 'string'
          ? oneLine(this.#options.redact(message.error.message), MAX_ERROR_TEXT)
          : 'no message'
      pending.reject(new McpError('mcp_rpc', text === '' ? 'no message' : text, code))
    } else if ('result' in message) {
      pending.resolve(message.result)
    } else {
      pending.reject(new McpError('mcp_protocol', 'the response has neither a result nor an error'))
    }
  }

  /** Servers may ping; this client offers nothing else, so every other request is refused. */
  #answer(id: JsonRpcId, method: string): void {
    const reply: JsonRpcMessage =
      method === 'ping'
        ? { jsonrpc: '2.0', id, result: {} }
        : { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }
    if (this.#closed !== undefined) return
    this.#send(reply, 'a reply', this.#options.sendTimeoutMs).catch(() => undefined)
  }

  #closeWith(reason: string, refused?: JsonRpcId): void {
    if (this.#closed !== undefined) return
    this.#closed = reason
    this.#closedAt = Date.now()
    for (const [id, pending] of [...this.#pending]) {
      const error = new McpError('mcp_disconnected', reason)
      pending.reject(id === refused ? error.asUnsent() : error)
    }
  }
}
