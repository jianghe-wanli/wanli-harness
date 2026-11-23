import { spawn } from 'node:child_process'
import type { HarnessProcess } from './protocol-client.ts'

export interface RunResult {
  /** `null` when the program was killed or never started. */
  code: number | null
  stdout: Buffer
  stderr: Buffer
  /** Set when the program could not be started (e.g. `ENOENT`) or ran out of time. */
  failure?: 'not_found' | 'timeout' | 'spawn_failed' | 'too_much_output'
}

export interface RunOptions {
  env?: NodeJS.ProcessEnv
  /** Written to stdin, which is then closed. */
  input?: string
  timeoutMs?: number
}

/** How the launcher starts programs; tests inject a recording fake. */
export interface ProcessRunner {
  /** Runs a short program to completion and collects its output. Never rejects. */
  run(file: string, args: readonly string[], options?: RunOptions): Promise<RunResult>
  /** Starts a long-lived program with piped stdio. */
  spawn(
    file: string,
    args: readonly string[],
    options: { cwd?: string; env: NodeJS.ProcessEnv },
  ): HarnessProcess
}

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

export const nodeProcessRunner: ProcessRunner = {
  run(file, args, options = {}) {
    return new Promise((resolve) => {
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let bytes = 0
      let failure: RunResult['failure']
      let settled = false
      const child = spawn(file, [...args], {
        env: options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      const finish = (code: number | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({
          code,
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
          ...(failure === undefined ? {} : { failure }),
        })
      }
      const timer = setTimeout(() => {
        failure = 'timeout'
        child.kill('SIGKILL')
      }, options.timeoutMs ?? 30_000)
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > MAX_OUTPUT_BYTES) {
          failure = 'too_much_output'
          child.kill('SIGKILL')
          return
        }
        into.push(chunk)
      }
      child.stdout.on('data', collect(stdout))
      child.stderr.on('data', collect(stderr))
      child.stdin.on('error', () => {})
      child.on('error', (error: NodeJS.ErrnoException) => {
        failure = error.code === 'ENOENT' ? 'not_found' : 'spawn_failed'
        finish(null)
      })
      child.on('close', (code) => finish(code))
      child.stdin.end(options.input ?? '')
    })
  },
  spawn(file, args, options) {
    return spawn(file, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
  },
}
