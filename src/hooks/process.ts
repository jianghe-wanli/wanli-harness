import { spawn } from 'node:child_process'
import { errorMessage } from '../core/errors.ts'

export interface HookProcessOptions {
  command: string
  /** Written to the hook's stdin, then stdin is closed. */
  input: string
  cwd: string
  /** The complete environment of the hook process. */
  env: Record<string, string>
  timeoutMs: number
  signal?: AbortSignal
}

export interface HookProcessResult {
  /** Absent when the process did not exit by itself. */
  exitCode?: number
  /** Why there is no usable exit: could not start, timed out, killed, interrupted. */
  failure?: string
  stdout: string
  stderr: string
  /** True when stdout was longer than the limit and is cut. */
  stdoutCut: boolean
  durationMs: number
}

/** More than any verdict or feedback needs; the rest is dropped. */
const MAX_OUTPUT_CHARS = 1_000_000
/** How long output may still arrive after the hook exits, when a child of it holds the pipe. */
const DRAIN_MS = 200
const HAS_GROUPS = process.platform !== 'win32'

/** Process groups still running, killed if the harness exits while a hook runs. */
const liveGroups = new Set<number>()
let exitHookInstalled = false

function killGroup(pid: number): void {
  try {
    process.kill(HAS_GROUPS ? -pid : pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

/**
 * Runs one hook command with `/bin/sh -c`, as the user and outside the
 * sandbox, in its own process group so a timeout takes its children down
 * too. Never rejects: every way of failing is reported in the result.
 */
export function runHookProcess(options: HookProcessOptions): Promise<HookProcessResult> {
  const startedAt = Date.now()
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let stdoutCut = false
    let settled = false
    let drain: NodeJS.Timeout | undefined

    const settle = (outcome: { exitCode?: number; failure?: string }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(drain)
      options.signal?.removeEventListener('abort', onAbort)
      if (child.pid !== undefined) {
        killGroup(child.pid)
        liveGroups.delete(child.pid)
      }
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolve({ ...outcome, stdout, stderr, stdoutCut, durationMs: Date.now() - startedAt })
    }
    const onAbort = (): void => settle({ failure: 'interrupted' })

    if (options.signal?.aborted) {
      resolve({ failure: 'interrupted', stdout, stderr, stdoutCut, durationMs: 0 })
      return
    }

    const child = spawn('/bin/sh', ['-c', options.command], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: HAS_GROUPS,
      windowsHide: true,
    })
    const timer = setTimeout(
      () => settle({ failure: `timed out after ${options.timeoutMs} ms` }),
      options.timeoutMs,
    )
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (child.pid !== undefined) {
      if (!exitHookInstalled) {
        exitHookInstalled = true
        process.on('exit', () => liveGroups.forEach(killGroup))
      }
      liveGroups.add(child.pid)
    }

    child.on('error', (error) =>
      settle({ failure: `could not be started: ${errorMessage(error)}` }),
    )
    let exit: { exitCode?: number; failure?: string } | undefined
    child.on('exit', (code, signal) => {
      exit = code !== null ? { exitCode: code } : { failure: `killed by ${String(signal)}` }
      // Normally `close` follows at once; a background child holding the pipe must not stall the turn.
      drain = setTimeout(() => settle(exit ?? {}), DRAIN_MS)
    })
    child.on('close', () => {
      if (exit !== undefined) settle(exit)
    })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length + chunk.length > MAX_OUTPUT_CHARS) stdoutCut = true
      stdout = (stdout + chunk).slice(0, MAX_OUTPUT_CHARS)
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_OUTPUT_CHARS)
    })
    // A hook that exits without reading its input makes the write fail; its exit says what happened.
    child.stdin?.on('error', () => undefined)
    child.stdout?.on('error', () => undefined)
    child.stderr?.on('error', () => undefined)
    child.stdin?.end(options.input)
  })
}
