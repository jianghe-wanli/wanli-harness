import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as sleep } from 'node:timers/promises'
import { errorMessage } from '../core/errors.ts'
import { McpError, oneLine } from './errors.ts'
import type { JsonRpcMessage, Transport } from './jsonrpc.ts'

export interface StdioOptions {
  command: string
  args: string[]
  /** The complete environment of the server process. */
  env: Record<string, string>
  cwd: string
  /** Largest message accepted from the server, in characters. */
  maxMessageChars: number
  /** How long the server gets to exit after its stdin closes, before SIGTERM. */
  stdinGraceMs: number
  /** How long the server gets to exit after SIGTERM, before SIGKILL. */
  termGraceMs: number
  /** Blanks out secrets in what the server logged. */
  redact: (text: string) => string
}

const STDERR_TAIL_CHARS = 2000
const STDERR_SHOWN_CHARS = 300
const POLL_MS = 10
const OUTPUT_END_WAIT_MS = 200
const KILL_WAIT_MS = 5000
const HAS_GROUPS = process.platform !== 'win32'

/** Process groups still running, killed if the harness exits without closing them. */
const liveGroups = new Set<number>()
let exitHookInstalled = false

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on('exit', () => {
    for (const pid of liveGroups) {
      try {
        process.kill(HAS_GROUPS ? -pid : pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  })
}

/**
 * Speaks newline-delimited JSON with a server it starts. The server runs in
 * its own process group so that closing takes its children down with it.
 */
export class StdioTransport implements Transport {
  onMessage: (message: unknown) => void = () => {}
  onClose: (reason: string) => void = () => {}

  readonly #options: StdioOptions
  readonly #child: ChildProcess
  readonly #pid: number | undefined
  #closed: string | undefined
  #leaderExited = false
  #stderr = ''
  #terminating: Promise<void> | undefined

  constructor(options: StdioOptions) {
    this.#options = options
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: HAS_GROUPS,
      windowsHide: true,
    })
    this.#child = child
    this.#pid = child.pid
    if (child.pid === undefined) {
      this.#leaderExited = true
    } else {
      installExitHook()
      liveGroups.add(child.pid)
    }

    child.on('error', (error) => {
      if (child.pid === undefined) this.#leaderExited = true
      this.#fail(`the server could not be started or reached: ${errorMessage(error)}`)
    })
    child.on('exit', (code, signal) => {
      this.#leaderExited = true
      this.#fail(
        signal !== null
          ? `the server process was killed by ${signal}`
          : `the server process exited with code ${String(code)}`,
      )
    })
    // A dead server makes writes fail; the exit event reports it.
    child.stdin?.on('error', () => undefined)
    child.stderr?.on('error', () => undefined)
    child.stdout?.on('error', () => undefined)

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-STDERR_TAIL_CHARS)
    })

    const decoder = new StringDecoder('utf8')
    let buffered = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.#closed !== undefined) return
      buffered += decoder.write(chunk)
      let newline = buffered.indexOf('\n')
      let start = 0
      while (newline !== -1) {
        this.#line(buffered.slice(start, newline))
        start = newline + 1
        newline = buffered.indexOf('\n', start)
      }
      buffered = buffered.slice(start)
      if (buffered.length > options.maxMessageChars) {
        buffered = ''
        this.#fail(`the server sent a message longer than ${options.maxMessageChars} characters`)
      }
    })
    // The exit event usually follows at once and says more.
    child.stdout?.on('end', () => {
      setTimeout(() => this.#fail('the server closed its output'), OUTPUT_END_WAIT_MS)
    })
  }

  send(message: JsonRpcMessage): Promise<void> {
    const stdin = this.#child.stdin
    if (this.#closed !== undefined || stdin === null || !stdin.writable) {
      // Nothing was written. A server that cannot be written to is of no use, whatever it still prints.
      this.#fail('the server closed its input')
      return Promise.reject(
        new McpError('mcp_disconnected', this.#closed ?? 'the server input is closed').asUnsent(),
      )
    }
    return new Promise((resolve, reject) => {
      stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error === null || error === undefined) return resolve()
        this.#fail('the server closed its input')
        reject(new McpError('mcp_disconnected', this.#closed ?? 'the server input is closed'))
      })
    })
  }

  /** The end of what the server wrote to stderr, on one line, with secrets blanked out before it is cut. */
  diagnostics(): string {
    const text = this.#options.redact(this.#stderr)
    return oneLine(text.slice(-STDERR_SHOWN_CHARS * 2), STDERR_SHOWN_CHARS)
  }

  async close(): Promise<void> {
    this.#fail('the connection was closed')
    await this.#terminate()
  }

  #line(raw: string): void {
    const line = raw.trim()
    if (line === '') return
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      // Some servers log to stdout; a line that is not JSON cannot be a message.
      return
    }
    this.onMessage(message)
  }

  /** Marks the server unreachable, tells the client once, and makes sure the process goes away. */
  #fail(reason: string): void {
    if (this.#closed !== undefined) return
    this.#closed = reason
    this.onClose(reason)
    void this.#terminate()
  }

  #terminate(): Promise<void> {
    this.#terminating ??= this.#stop()
    return this.#terminating
  }

  async #stop(): Promise<void> {
    const { stdinGraceMs, termGraceMs } = this.#options
    try {
      this.#child.stdin?.end()
    } catch {
      // Already closed.
    }
    if (!(await this.#gone(stdinGraceMs))) {
      this.#signal('SIGTERM')
      if (!(await this.#gone(termGraceMs))) {
        this.#signal('SIGKILL')
        await this.#gone(KILL_WAIT_MS)
      }
    }
    if (this.#pid !== undefined) liveGroups.delete(this.#pid)
    this.#child.stdout?.destroy()
    this.#child.stderr?.destroy()
  }

  #signal(signal: NodeJS.Signals): void {
    if (this.#pid === undefined) return
    try {
      if (HAS_GROUPS) process.kill(-this.#pid, signal)
      else this.#child.kill(signal)
    } catch {
      // Nothing left to signal.
    }
  }

  /** True when the server and every process in its group are gone. */
  #isGone(): boolean {
    if (!this.#leaderExited) return false
    if (!HAS_GROUPS || this.#pid === undefined) return true
    try {
      process.kill(-this.#pid, 0)
      return false
    } catch {
      return true
    }
  }

  async #gone(withinMs: number): Promise<boolean> {
    const deadline = Date.now() + withinMs
    for (;;) {
      if (this.#isGone()) return true
      if (Date.now() >= deadline) return false
      await sleep(POLL_MS)
    }
  }
}
