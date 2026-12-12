import { closeSync, openSync, writeSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { errorMessage } from '../../core/errors.ts'
import type { BackgroundCommandStatus } from '../../core/types.ts'
import type { SandboxNetwork } from './backend.ts'
import type { NetworkActivity } from './egress.ts'
import { MAX_SPILL_BYTES } from './output.ts'
import { runProcess, type RunOutcome } from './run.ts'

/** Background commands running at once in one harness process. */
const END_SIGNALS = ['SIGTERM', 'SIGHUP'] as const

export const MAX_RUNNING = 8
/** Ended background commands kept so that their output can still be read. */
export const MAX_ENDED = 16
/** Output of one command held in memory until it is read; older unread output is dropped. */
export const MAX_UNREAD_CHARS = 256_000

const HEAD_SHARE = 0.4

export type StoppedBy = NonNullable<BackgroundCommandStatus['stoppedBy']>

export interface BackgroundLimits {
  maxRunning?: number
  maxEnded?: number
  maxUnreadChars?: number
  /** Upper bound of a log file; defaults to `MAX_SPILL_BYTES`. */
  maxLogBytes?: number
}

export interface BackgroundStart {
  sessionId: string
  /** The command as the model wrote it, for display. */
  command: string
  file: string
  args: string[]
  cwd: string
  env: Record<string, string>
  killGraceMs: number
  /** Receives the complete output, up to the log size limit. */
  logFile: string
  network?: SandboxNetwork
}

export interface OutputRead {
  /** Output since the last read, or its head and tail when it is longer than asked for. */
  text: string
  /** Characters left out of `text` because the read was limited. */
  omitted: number
  /** Unread characters dropped since the last read because the memory limit was reached. */
  dropped: number
}

/** The unread output of one command, bounded in memory, and its log file, bounded on disk. */
class BackgroundOutput {
  readonly #maxUnread: number
  readonly #maxLogBytes: number
  readonly #logFile: string
  readonly #decoder = new StringDecoder('utf8')
  #unread = ''
  #dropped = 0
  #fd: number | undefined
  #opened = false
  #logBytes = 0
  #logCapped = false
  #logError: string | undefined
  onData: () => void = () => undefined

  constructor(logFile: string, maxUnread: number, maxLogBytes: number) {
    this.#logFile = logFile
    this.#maxUnread = maxUnread
    this.#maxLogBytes = maxLogBytes
  }

  push(chunk: Buffer): void {
    this.#append(this.#decoder.write(chunk))
  }

  finish(): void {
    this.#append(this.#decoder.end())
    if (this.#fd === undefined) return
    try {
      closeSync(this.#fd)
    } catch (error) {
      this.#logError ??= errorMessage(error)
    }
    this.#fd = undefined
  }

  get pending(): boolean {
    return this.#unread !== '' || this.#dropped > 0
  }

  /** The log file, once anything was written to it. */
  get log(): { file?: string; capped: boolean; error?: string } {
    return {
      ...(this.#opened && this.#fd !== undefined ? { file: this.#logFile } : {}),
      ...(this.#opened && this.#fd === undefined && this.#logError === undefined
        ? { file: this.#logFile }
        : {}),
      capped: this.#logCapped,
      ...(this.#logError !== undefined ? { error: this.#logError } : {}),
    }
  }

  take(maxChars: number): OutputRead {
    const unread = this.#unread
    const dropped = this.#dropped
    this.#unread = ''
    this.#dropped = 0
    if (unread.length <= maxChars) return { text: unread, omitted: 0, dropped }
    const head = Math.floor(maxChars * HEAD_SHARE)
    const tail = maxChars - head
    const omitted = unread.length - maxChars
    return {
      text: `${unread.slice(0, head)}\n\n[... ${omitted} characters omitted ...]\n\n${unread.slice(unread.length - tail)}`,
      omitted,
      dropped,
    }
  }

  #append(text: string): void {
    if (text === '') return
    this.#write(text)
    const joined = this.#unread + text
    const excess = joined.length - this.#maxUnread
    this.#unread = excess > 0 ? joined.slice(excess) : joined
    if (excess > 0) this.#dropped += excess
    this.onData()
  }

  #write(text: string): void {
    if (this.#logCapped || this.#logError !== undefined) return
    try {
      if (!this.#opened) {
        this.#opened = true
        this.#fd = openSync(this.#logFile, 'wx', 0o600)
      }
      if (this.#fd === undefined) return
      const bytes = Buffer.from(text, 'utf8')
      const room = this.#maxLogBytes - this.#logBytes
      const slice = bytes.length > room ? bytes.subarray(0, room) : bytes
      if (bytes.length > room) this.#logCapped = true
      for (let written = 0; written < slice.length;) {
        const count = writeSync(this.#fd, slice, written)
        if (count === 0) throw new Error('no space left to save the output')
        written += count
        this.#logBytes += count
      }
    } catch (error) {
      this.#logError = errorMessage(error)
    }
  }
}

/** One background command. Only the session that started it is handed this. */
export class BackgroundCommand {
  readonly id: string
  readonly sessionId: string
  readonly command: string
  readonly startedAt = new Date().toISOString()
  readonly output: BackgroundOutput
  readonly controller = new AbortController()
  pid: number | undefined
  outcome: RunOutcome | undefined
  endedAt: string | undefined
  stoppedBy: StoppedBy | undefined
  /** What the allowlist proxy saw, once the command has ended. */
  activity: NetworkActivity[] = []
  /** Whether the end was already told to the model. */
  endReported = false
  /** Whether a note already told the model that the command ended. */
  endNoted = false
  /** Whether a note already told the model about the output it has not read yet. */
  outputNoted = false
  done: Promise<void> = Promise.resolve()
  #waiters = new Set<() => void>()

  constructor(id: string, start: BackgroundStart, limits: Required<BackgroundLimits>) {
    this.id = id
    this.sessionId = start.sessionId
    this.command = start.command
    this.output = new BackgroundOutput(start.logFile, limits.maxUnreadChars, limits.maxLogBytes)
    this.output.onData = () => this.wake()
  }

  get running(): boolean {
    return this.outcome === undefined
  }

  wake(): void {
    for (const waiter of [...this.#waiters]) waiter()
  }

  /** Resolves when there is unread output, the command has ended, `ms` passed or `signal` aborted. */
  waitForNews(ms: number, signal: AbortSignal): Promise<void> {
    if (!this.running || this.output.pending || signal.aborted || ms <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer)
        this.#waiters.delete(finish)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, ms)
      this.#waiters.add(finish)
      signal.addEventListener('abort', finish, { once: true })
    })
  }

  status(): BackgroundCommandStatus {
    const outcome = this.outcome
    return {
      id: this.id,
      sessionId: this.sessionId,
      command: this.command,
      state:
        outcome === undefined ? 'running' : this.stoppedBy !== undefined ? 'stopped' : 'exited',
      startedAt: this.startedAt,
      ...(this.endedAt !== undefined ? { endedAt: this.endedAt } : {}),
      ...(outcome !== undefined && this.stoppedBy === undefined && outcome.exitCode !== null
        ? { exitCode: outcome.exitCode }
        : {}),
      ...(outcome !== undefined && this.stoppedBy === undefined && outcome.signal !== null
        ? { signal: outcome.signal }
        : {}),
      ...(this.stoppedBy !== undefined ? { stoppedBy: this.stoppedBy } : {}),
    }
  }
}

export type BackgroundStarted =
  { ok: true; command: BackgroundCommand } | { ok: false; reason: string }

/**
 * The background commands of one harness process: starts them, bounds how
 * many run and how much of them is kept, and ends them. Nothing here decides
 * whether a command may run or what confines it; the bash tool hands over a
 * process that is already wrapped.
 */
export class BackgroundCommands {
  readonly #limits: Required<BackgroundLimits>
  readonly #commands = new Map<string, BackgroundCommand>()
  readonly #listeners = new Set<() => void>()
  #next = 1
  #closed = false
  #exitHook: (() => void) | undefined
  #signalHook: ((signal: NodeJS.Signals) => void) | undefined

  constructor(limits: BackgroundLimits = {}) {
    this.#limits = {
      maxRunning: limits.maxRunning ?? MAX_RUNNING,
      maxEnded: limits.maxEnded ?? MAX_ENDED,
      maxUnreadChars: limits.maxUnreadChars ?? MAX_UNREAD_CHARS,
      maxLogBytes: limits.maxLogBytes ?? MAX_SPILL_BYTES,
    }
  }

  /** Why another command cannot be started right now, when it cannot. */
  refusal(): string | undefined {
    if (this.#closed) return 'The session is ending. The command was not started.'
    const running = this.#running()
    if (running.length < this.#limits.maxRunning) return undefined
    return `The command was not started: ${running.length} background commands are running (${running.map((each) => each.id).join(', ')}), which is the limit. Stop one with bash_stop first.`
  }

  /** The id the next started command will get. */
  nextId(): string {
    return `bg-${this.#next}`
  }

  async start(input: BackgroundStart): Promise<BackgroundStarted> {
    const refusal = this.refusal()
    if (refusal !== undefined) return { ok: false, reason: refusal }
    const command = new BackgroundCommand(`bg-${this.#next++}`, input, this.#limits)
    let started: () => void = () => undefined
    const spawned = new Promise<void>((resolve) => {
      started = resolve
    })
    const run = runProcess({
      file: input.file,
      args: input.args,
      cwd: input.cwd,
      env: input.env,
      killGraceMs: input.killGraceMs,
      signal: command.controller.signal,
      output: command.output,
      onStart: (pid) => {
        command.pid = pid
        started()
      },
    })
    this.#commands.set(command.id, command)
    this.#watchExit()
    command.done = run.then(async (outcome) => {
      command.output.finish()
      if (input.network !== undefined) {
        command.activity = await input.network.finish().catch(() => [])
      }
      command.outcome = outcome
      command.endedAt = new Date().toISOString()
      started()
      command.wake()
      this.#trim()
      this.#watchExit()
      this.#changed()
    })
    await spawned
    const failed = (command.outcome as RunOutcome | undefined)?.spawnError
    if (failed !== undefined) {
      this.#commands.delete(command.id)
      return { ok: false, reason: `Could not start bash: ${failed}. The command was not run.` }
    }
    this.#changed()
    return { ok: true, command }
  }

  /** The command `id` when `sessionId` started it. */
  get(sessionId: string, id: string): BackgroundCommand | undefined {
    const command = this.#commands.get(id)
    return command?.sessionId === sessionId ? command : undefined
  }

  /** Commands in the order they were started, of one session or of all. */
  list(sessionId?: string): BackgroundCommand[] {
    return [...this.#commands.values()].filter(
      (each) => sessionId === undefined || each.sessionId === sessionId,
    )
  }

  status(): BackgroundCommandStatus[] {
    return this.list().map((each) => each.status())
  }

  /** Ends `command` and everything it started; resolves once it is gone. */
  async stop(command: BackgroundCommand, by: StoppedBy): Promise<void> {
    if (command.running) {
      command.stoppedBy ??= by
      command.controller.abort()
    }
    await command.done
  }

  /** Stops command `id` whoever started it; false when there is none or it has ended. */
  async stopById(id: string, by: StoppedBy): Promise<boolean> {
    const command = this.#commands.get(id)
    if (command === undefined || !command.running) return false
    await this.stop(command, by)
    return true
  }

  async stopSession(sessionId: string, by: StoppedBy): Promise<void> {
    await Promise.all(
      this.#running()
        .filter((each) => each.sessionId === sessionId)
        .map((each) => this.stop(each, by)),
    )
  }

  /** Stops everything and refuses new commands from then on. */
  async close(): Promise<void> {
    this.#closed = true
    await Promise.all(this.#running().map((each) => this.stop(each, 'close')))
  }

  /** Calls `listener` whenever a command starts or ends; returns the unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #running(): BackgroundCommand[] {
    return [...this.#commands.values()].filter((each) => each.running)
  }

  #changed(): void {
    for (const listener of [...this.#listeners]) listener()
  }

  #trim(): void {
    // Oldest end first: the command that ended just now is the one the model has not read yet.
    const ended = [...this.#commands.values()]
      .filter((each) => !each.running)
      .sort((a, b) => (a.endedAt ?? '').localeCompare(b.endedAt ?? ''))
    for (const old of ended.slice(0, Math.max(0, ended.length - this.#limits.maxEnded))) {
      this.#commands.delete(old.id)
    }
  }

  // The harness going away without `close` (a crash, `process.exit`, a closed terminal) must not
  // leave the groups behind. Node runs no `exit` listener for a signal nobody handles, so the
  // signals that end a process are watched too, unless somebody else handles them.
  #watchExit(): void {
    const needed = this.#running().length > 0
    if (needed && this.#exitHook === undefined) {
      const killAll = (): void => {
        for (const each of this.#running()) {
          if (each.pid === undefined) continue
          try {
            process.kill(-each.pid, 'SIGKILL')
          } catch {
            // Already gone, which is the goal.
          }
        }
      }
      const onSignal = (signal: NodeJS.Signals): void => {
        // Somebody else shuts the harness down on this signal and closes the commands with their grace period.
        if (process.listenerCount(signal) > 1) return
        killAll()
        process.removeListener(signal, onSignal)
        process.kill(process.pid, signal)
      }
      this.#exitHook = killAll
      this.#signalHook = onSignal
      process.on('exit', killAll)
      for (const signal of END_SIGNALS) process.on(signal, onSignal)
    } else if (!needed && this.#exitHook !== undefined) {
      process.removeListener('exit', this.#exitHook)
      if (this.#signalHook !== undefined) {
        for (const signal of END_SIGNALS) process.removeListener(signal, this.#signalHook)
      }
      this.#exitHook = undefined
      this.#signalHook = undefined
    }
  }
}
