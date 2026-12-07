import { spawn } from 'node:child_process'
import { errorMessage } from '../../core/errors.ts'

export interface RunInput {
  file: string
  args: string[]
  cwd: string
  env: Record<string, string>
  /** Absent for a command with no time limit of its own. */
  timeoutMs?: number
  /** Delay between SIGTERM and SIGKILL. */
  killGraceMs: number
  signal: AbortSignal
  output: { push(chunk: Buffer): void }
  /** Called once the process exists, with its process id. */
  onStart?: (pid: number) => void
}

export interface RunOutcome {
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  aborted: boolean
  /** Set when the process could not be started at all. */
  spawnError?: string
}

/** How long to wait for output pipes to close once the command itself exited. */
const DRAIN_MS = 1_000

/**
 * Runs one process as the leader of its own process group, with stdin closed
 * and stdout/stderr collected. Timeout and abort signal the whole group:
 * SIGTERM first, SIGKILL after `killGraceMs`. Whatever is left in the group
 * when the leader exits is killed too, so nothing outlives the call.
 */
export function runProcess(input: RunInput): Promise<RunOutcome> {
  return new Promise((resolve) => {
    let timedOut = false
    let aborted = false
    let settled = false
    let killTimer: NodeJS.Timeout | undefined
    let drainTimer: NodeJS.Timeout | undefined

    const child = spawn(input.file, input.args, {
      cwd: input.cwd,
      env: input.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      windowsHide: true,
    })

    const signalGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, signal)
      } catch (error) {
        // ESRCH: the group is already gone, which is the goal.
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal)
      }
    }

    const terminate = (): void => {
      if (killTimer !== undefined || child.exitCode !== null || child.signalCode !== null) return
      signalGroup('SIGTERM')
      killTimer = setTimeout(() => signalGroup('SIGKILL'), input.killGraceMs)
    }

    const onAbort = (): void => {
      aborted = true
      terminate()
    }
    const timeoutTimer =
      input.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true
            terminate()
          }, input.timeoutMs)

    const settle = (outcome: Omit<RunOutcome, 'timedOut' | 'aborted'>): void => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      clearTimeout(killTimer)
      clearTimeout(drainTimer)
      input.signal.removeEventListener('abort', onAbort)
      resolve({ ...outcome, timedOut, aborted })
    }

    child.stdout.on('data', (chunk: Buffer) => input.output.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => input.output.push(chunk))

    child.on('spawn', () => {
      if (child.pid !== undefined) input.onStart?.(child.pid)
    })
    child.on('error', (error) => {
      settle({ exitCode: null, signal: null, spawnError: errorMessage(error) })
    })
    child.on('exit', () => {
      // Background jobs the command left behind share its group; reap them.
      signalGroup('SIGKILL')
      // A process that escaped the group may still hold the pipes open.
      drainTimer = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
      }, DRAIN_MS)
    })
    child.on('close', (exitCode, signal) => settle({ exitCode, signal }))

    if (input.signal.aborted) onAbort()
    else input.signal.addEventListener('abort', onAbort, { once: true })
  })
}
