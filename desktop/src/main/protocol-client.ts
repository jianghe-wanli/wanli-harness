import type { ProtocolError } from '../../../src/core/protocol.ts'
import { DesktopError } from './errors.ts'

/** The part of a child process the client uses; `ChildProcess` fits. */
export interface HarnessProcess {
  readonly stdin: {
    write(chunk: string): unknown
    end(): unknown
    on(event: 'error', listener: (error: Error) => void): unknown
  } | null
  readonly stdout: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null
  readonly stderr: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null
  kill(signal?: NodeJS.Signals): boolean
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

export interface ProtocolClientHandlers {
  onNotification(method: string, params: unknown): void
  /** A request of the server; answer with `respond` or `respondError`. */
  onRequest(id: number, method: string, params: unknown): void
  /** Called once, when the process is gone. `error` is absent after `close()`. */
  onClose(error?: string): void
}

export interface ProtocolClientOptions {
  /** A longer line ends the connection. */
  maxLineBytes?: number
  /** How long `close()` waits after ending stdin before it sends SIGTERM, then SIGKILL. */
  closeGraceMs?: number
  /** Removes secrets from diagnostics before they are reported. */
  redact?: (text: string) => string
  /** Decodes stderr; `wsl.exe` writes its own errors in UTF-16. */
  decode?: (bytes: Buffer) => string
}

/** Rejection of a request the server answered with an error. */
export class ProtocolRequestError extends DesktopError {
  constructor(error: ProtocolError) {
    super(error.code, error.message)
    this.name = 'ProtocolRequestError'
  }
}

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout | undefined
}

const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024
const STDERR_TAIL_BYTES = 8192

/**
 * Speaks the serve protocol with one harness process: splits stdout into
 * lines, pairs responses with requests, enforces timeouts and settles
 * everything when the process ends.
 */
export class ProtocolClient {
  readonly #child: HarnessProcess
  readonly #handlers: ProtocolClientHandlers
  readonly #maxLineBytes: number
  readonly #closeGraceMs: number
  readonly #redact: (text: string) => string
  readonly #decode: (bytes: Buffer) => string
  readonly #pending = new Map<number, Pending>()
  #nextId = 1
  #partial: Buffer[] = []
  #partialBytes = 0
  #stderr: Buffer[] = []
  #stderrBytes = 0
  #closeRequested = false
  #fatal: string | undefined
  #ended = false
  #exited: Promise<void>
  #killTimers: NodeJS.Timeout[] = []

  constructor(
    child: HarnessProcess,
    handlers: ProtocolClientHandlers,
    options: ProtocolClientOptions = {},
  ) {
    this.#child = child
    this.#handlers = handlers
    this.#maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
    this.#closeGraceMs = options.closeGraceMs ?? 3000
    this.#redact = options.redact ?? ((text) => text)
    this.#decode = options.decode ?? ((bytes) => bytes.toString('utf8'))

    let exited!: () => void
    this.#exited = new Promise((resolve) => (exited = resolve))

    child.stdout?.on('data', (chunk) => this.#onData(chunk))
    child.stderr?.on('data', (chunk) => {
      this.#stderr.push(chunk)
      this.#stderrBytes += chunk.length
      // Whole chunks are dropped so a UTF-16 stream stays aligned.
      while (this.#stderr.length > 1 && this.#stderrBytes > STDERR_TAIL_BYTES) {
        this.#stderrBytes -= this.#stderr.shift()?.length ?? 0
      }
    })
    // A write after the process died surfaces here; the exit handler reports it.
    child.stdin?.on('error', () => {})
    child.on('error', (error) => {
      this.#finish(`Wanli 进程启动失败：${error.message}`)
      exited()
    })
    child.on('exit', (code, signal) => {
      const how = signal !== null ? `被信号 ${signal} 结束` : `已退出（退出码 ${String(code)}）`
      const detail = this.#stderrSummary()
      this.#finish(this.#fatal ?? `Wanli 进程${how}。${detail === '' ? '' : `\n${detail}`}`)
      exited()
    })
  }

  get ended(): boolean {
    return this.#ended
  }

  /** Sends a request. `timeoutMs` of 0 waits for as long as the process lives. */
  request(method: string, params: unknown, timeoutMs = 0): Promise<unknown> {
    if (this.#ended || this.#closeRequested) {
      return Promise.reject(new DesktopError('closed', '连接已关闭。'))
    }
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.#pending.delete(id)
              reject(
                new DesktopError(
                  'timeout',
                  `Wanli 进程在 ${Math.round(timeoutMs / 1000)} 秒内没有回应“${method}”。`,
                ),
              )
            }, timeoutMs)
          : undefined
      this.#pending.set(id, { resolve, reject, timer })
      this.#write({ id, method, params })
    })
  }

  respond(id: number, result: unknown): void {
    this.#write({ id, result })
  }

  respondError(id: number, code: string, message: string): void {
    this.#write({ id, error: { code, message } })
  }

  /**
   * Ends stdin so the server shuts down cleanly, and kills the process when
   * it has not exited after the grace period. Resolves when it is gone.
   */
  close(): Promise<void> {
    if (this.#ended) return this.#exited
    if (!this.#closeRequested) {
      this.#closeRequested = true
      try {
        this.#child.stdin?.end()
      } catch {
        // Already destroyed: the kill below still applies.
      }
      this.#killAfterGrace()
    }
    return this.#exited
  }

  /** Kills the process now. For application exit, where nothing can be awaited. */
  killNow(): void {
    if (this.#ended) return
    this.#closeRequested = true
    this.#child.kill('SIGKILL')
  }

  #killAfterGrace(): void {
    this.#killTimers.push(
      setTimeout(() => {
        if (!this.#ended) this.#child.kill('SIGTERM')
      }, this.#closeGraceMs),
      setTimeout(() => {
        if (!this.#ended) this.#child.kill('SIGKILL')
      }, this.#closeGraceMs * 2),
    )
  }

  #write(line: object): void {
    if (this.#ended) return
    try {
      this.#child.stdin?.write(`${JSON.stringify(line)}\n`)
    } catch {
      // The exit handler settles pending requests.
    }
  }

  #onData(chunk: Buffer): void {
    let start = 0
    for (;;) {
      if (this.#fatal !== undefined) return
      const newline = chunk.indexOf(0x0a, start)
      if (newline === -1) break
      const piece = chunk.subarray(start, newline)
      start = newline + 1
      if (this.#partialBytes + piece.length > this.#maxLineBytes) return this.#tooLong()
      const line = this.#partial.length === 0 ? piece : Buffer.concat([...this.#partial, piece])
      this.#partial = []
      this.#partialBytes = 0
      this.#onLine(line.toString('utf8'))
    }
    const rest = chunk.subarray(start)
    if (rest.length === 0) return
    if (this.#partialBytes + rest.length > this.#maxLineBytes) return this.#tooLong()
    this.#partial.push(rest)
    this.#partialBytes += rest.length
  }

  #tooLong(): void {
    this.#fatal = 'Wanli 进程发来的消息过大，连接已关闭。'
    this.#partial = []
    this.#partialBytes = 0
    this.#child.kill('SIGKILL')
  }

  #onLine(text: string): void {
    const trimmed = text.trim()
    if (trimmed === '') return
    let line: unknown
    try {
      line = JSON.parse(trimmed)
    } catch {
      return this.#protocolViolation()
    }
    if (typeof line !== 'object' || line === null || Array.isArray(line)) {
      return this.#protocolViolation()
    }
    const { id, method, params } = line as Record<string, unknown>
    if (typeof method === 'string') {
      if (id === undefined) return this.#handlers.onNotification(method, params)
      if (isId(id)) return this.#handlers.onRequest(id, method, params)
      return this.#protocolViolation()
    }
    if (!isId(id)) return this.#protocolViolation()
    const pending = this.#pending.get(id)
    // A response to a request that timed out, or one that was never sent.
    if (pending === undefined) return
    this.#pending.delete(id)
    clearTimeout(pending.timer)
    if ('error' in line) {
      pending.reject(new ProtocolRequestError(toProtocolError(line.error)))
    } else if ('result' in line) {
      pending.resolve(line.result)
    } else {
      pending.reject(new DesktopError('invalid_message', 'Wanli 进程的回应格式不对。'))
    }
  }

  // stdout carries protocol lines only, so anything else means this is not a serve process.
  #protocolViolation(): void {
    this.#fatal = 'Wanli 进程输出了不是协议消息的内容，连接已关闭。'
    this.#child.kill('SIGKILL')
  }

  #stderrSummary(): string {
    const lines = this.#redact(this.#decode(Buffer.concat(this.#stderr)))
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line !== '')
    return lines.slice(-8).join('\n').slice(-1500)
  }

  #finish(error: string): void {
    if (this.#ended) return
    this.#ended = true
    for (const timer of this.#killTimers) clearTimeout(timer)
    const reported = this.#closeRequested && this.#fatal === undefined ? undefined : error
    const rejection = new DesktopError('closed', reported ?? '连接已关闭。')
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(rejection)
    }
    this.#pending.clear()
    this.#handlers.onClose(reported)
  }
}

function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

function toProtocolError(value: unknown): ProtocolError {
  if (typeof value === 'object' && value !== null) {
    const { code, message } = value as Record<string, unknown>
    if (typeof message === 'string') {
      return { code: typeof code === 'string' ? code : 'internal', message: message.slice(0, 4000) }
    }
  }
  return { code: 'internal', message: 'Wanli 进程报告了一个没有说明的错误。' }
}
