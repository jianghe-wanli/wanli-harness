import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as sleep } from 'node:timers/promises'
import { errorMessage } from '../core/errors.ts'
import { McpError, oneLine } from './errors.ts'
import type { JsonRpcMessage, Transport } from './jsonrpc.ts'

/** How the reason of a server the sandbox refused begins. */
export const NOT_STARTED = 'the server was not started'

/** A server somebody else started, confined, and that is spoken to over its stdin and stdout. */
export interface ServerProcess {
  stdin: Writable
  stdout: Readable
  stderr: Readable | null
  /** Resolves, and never rejects, with how the process ended, once it and what it started are gone. */
  exited: Promise<string>
  /** Ends the process and everything it started. Safe to call twice. */
  kill(): void
}

/** How a server is to be started so that it is confined, or why it must not be started. */
export type ServerLaunch =
  | {
      ok: true
      /** The process to start in place of the server's own command. */
      command: { file: string; args: string[]; env: Record<string, string>; cwd: string }
      /** Ends what was set up around the process. Called once it is gone. */
      release?(): Promise<void>
    }
  | { ok: true; process: ServerProcess }
  | { ok: false; reason: string }

export interface StdioOptions {
  command: string
  args: string[]
  /** The complete environment of the server process. */
  env: Record<string, string>
  cwd: string
  /** Decides how the server is started. Without it the command is started as it is, unconfined. */
  launch?: () => Promise<ServerLaunch>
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
  /** Settles, and never rejects, once the server process exists or is known not to start. */
  readonly #starting: Promise<void>
  #running: Running | undefined
  #closed: string | undefined
  #settled = false
  #stderr = ''
  #terminating: Promise<void> | undefined

  constructor(options: StdioOptions) {
    this.#options = options
    this.#starting = this.#start()
      .catch((error: unknown) => {
        this.#fail(`the server could not be started: ${errorMessage(error)}`)
      })
      .finally(() => {
        this.#settled = true
      })
  }

  async #start(): Promise<void> {
    const options = this.#options
    let command = { file: options.command, args: options.args, env: options.env, cwd: options.cwd }
    let release: (() => Promise<void>) | undefined
    if (options.launch !== undefined) {
      const launch = await options.launch()
      if (!launch.ok) {
        this.#fail(`${NOT_STARTED}: ${launch.reason}`)
        return
      }
      if ('process' in launch) {
        this.#attach(adopt(launch.process, (reason) => this.#fail(reason)))
        return
      }
      command = launch.command
      release = launch.release
    }
    if (this.#closed !== undefined) {
      // Closed while the sandbox was being set up: nothing is started any more.
      await release?.().catch(() => undefined)
      return
    }
    let running: Running
    try {
      running = spawnLocal(command, release, (reason) => this.#fail(reason))
    } catch (error) {
      await release?.().catch(() => undefined)
      throw error
    }
    this.#attach(running)
  }

  #attach(running: Running): void {
    this.#running = running
    // A dead server makes writes fail; the exit reports it.
    running.stdin?.on('error', () => undefined)
    running.stderr?.on('error', () => undefined)
    running.stdout?.on('error', () => undefined)
    if (this.#closed !== undefined) {
      // Closed while it was being started: the pending stop ends it once it is known here.
      return
    }

    running.stderr?.setEncoding('utf8')
    running.stderr?.on('data', (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-STDERR_TAIL_CHARS)
    })

    const decoder = new StringDecoder('utf8')
    let buffered = ''
    const maxMessageChars = this.#options.maxMessageChars
    running.stdout?.on('data', (chunk: Buffer) => {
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
      if (buffered.length > maxMessageChars) {
        buffered = ''
        this.#fail(`the server sent a message longer than ${maxMessageChars} characters`)
      }
    })
    // The exit event usually follows at once and says more.
    running.stdout?.on('end', () => {
      setTimeout(() => this.#fail('the server closed its output'), OUTPUT_END_WAIT_MS)
    })
  }

  async send(message: JsonRpcMessage): Promise<void> {
    await this.#starting
    const stdin = this.#running?.stdin ?? null
    if (this.#closed !== undefined || stdin === null || !stdin.writable) {
      // Nothing was written. A server that cannot be written to is of no use, whatever it still prints.
      this.#fail('the server closed its input')
      throw new McpError(
        'mcp_disconnected',
        this.#closed ?? 'the server input is closed',
      ).asUnsent()
    }
    await new Promise<void>((resolve, reject) => {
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
    // A sandbox still being set up is not waited for: what it starts is stopped as soon as it exists.
    if (!this.#settled) return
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
    await this.#starting
    const running = this.#running
    if (running === undefined) return
    const { stdinGraceMs, termGraceMs } = this.#options
    try {
      running.stdin?.end()
    } catch {
      // Already closed.
    }
    if (!(await gone(running, stdinGraceMs))) {
      running.signal('SIGTERM')
      if (!(await gone(running, termGraceMs))) {
        running.signal('SIGKILL')
        await gone(running, KILL_WAIT_MS)
      }
    }
    running.stdout?.destroy()
    running.stderr?.destroy()
    await running.release().catch(() => undefined)
  }
}

/** A server process, whoever started it. */
interface Running {
  stdin: Writable | null
  stdout: Readable | null
  stderr: Readable | null
  signal(signal: 'SIGTERM' | 'SIGKILL'): void
  /** True when the server and everything it started are gone. */
  isGone(): boolean
  /** Ends what was set up around the process; called once it is gone. */
  release(): Promise<void>
}

async function gone(running: Running, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs
  for (;;) {
    if (running.isGone()) return true
    if (Date.now() >= deadline) return false
    await sleep(POLL_MS)
  }
}

function adopt(process: ServerProcess, onExit: (reason: string) => void): Running {
  let exited = false
  void process.exited.then(
    (reason) => {
      exited = true
      onExit(reason)
    },
    () => {
      exited = true
      onExit('the server process ended')
    },
  )
  return {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    // A container has no gentler way to end than being killed.
    signal: () => process.kill(),
    isGone: () => exited,
    release: () => Promise.resolve(),
  }
}

/** Starts `command` as the leader of its own process group, so that stopping it takes its children along. */
function spawnLocal(
  command: { file: string; args: string[]; env: Record<string, string>; cwd: string },
  release: (() => Promise<void>) | undefined,
  onExit: (reason: string) => void,
): Running {
  const child = spawn(command.file, command.args, {
    cwd: command.cwd,
    env: command.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: HAS_GROUPS,
    windowsHide: true,
  })
  const pid = child.pid
  let leaderExited = pid === undefined
  if (pid !== undefined) {
    installExitHook()
    liveGroups.add(pid)
  }
  child.on('error', (error) => {
    if (child.pid === undefined) leaderExited = true
    onExit(`the server could not be started or reached: ${errorMessage(error)}`)
  })
  child.on('exit', (code, signal) => {
    leaderExited = true
    onExit(
      signal !== null
        ? `the server process was killed by ${signal}`
        : `the server process exited with code ${String(code)}`,
    )
  })
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    signal(signal) {
      if (pid === undefined) return
      try {
        if (HAS_GROUPS) process.kill(-pid, signal)
        else child.kill(signal)
      } catch {
        // Nothing left to signal.
      }
    },
    isGone() {
      if (!leaderExited) return false
      if (!HAS_GROUPS || pid === undefined) return true
      try {
        process.kill(-pid, 0)
        return false
      } catch {
        return true
      }
    },
    async release() {
      if (pid !== undefined) liveGroups.delete(pid)
      await release?.()
    },
  }
}
