import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createApp, type App, type AppOptions } from '../app.ts'
import { errorMessage } from '../core/errors.ts'
import { SERVE_HELP, ServeUsageError, parseServeArgs, serveOverrides } from './args.ts'
import { ProtocolServer, type ServeSignal } from './server.ts'

export interface ServeIO {
  stdin?: NodeJS.ReadableStream
  stdout?: NodeJS.WritableStream
  stderr?: NodeJS.WritableStream
  env?: Record<string, string | undefined>
  /** Absolute working directory; defaults to `process.cwd()`. */
  cwd?: string
  /** Replaces the composition root; for tests. */
  createApp?: (options: AppOptions) => Promise<App>
  /** Subscribes to termination signals (default: SIGINT, SIGTERM, SIGHUP); returns the unsubscribe function. */
  onSignal?: (handler: (signal: ServeSignal) => void) => () => void
}

const EXIT_USAGE = 2
const SIGNALS: readonly ServeSignal[] = ['SIGINT', 'SIGTERM', 'SIGHUP']
/** After a real run, how long stray handles may keep the process alive before it is ended. */
const EXIT_DEADLINE_MS = 5_000

export function onProcessSignal(handler: (signal: ServeSignal) => void): () => void {
  const listeners = SIGNALS.map((signal) => {
    const listener = (): void => handler(signal)
    process.on(signal, listener)
    return { signal, listener }
  })
  return () => {
    for (const { signal, listener } of listeners) process.off(signal, listener)
  }
}

export function readVersion(): string {
  try {
    const raw: unknown = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    )
    const version = (raw as { version?: unknown }).version
    return typeof version === 'string' ? version : 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * Runs `wanli serve`: speaks the protocol of `src/core/protocol.ts` on
 * `stdin`/`stdout` until `stdin` ends, then resolves with the exit code.
 * `argv` holds the arguments after `serve`.
 */
export async function serve(argv: string[], io: ServeIO = {}): Promise<number> {
  const stderr = io.stderr ?? process.stderr
  const log = (message: string): void => {
    try {
      stderr.write(`wanli serve: ${message}\n`)
    } catch {
      // Diagnostics have nowhere else to go, and must not end the run.
    }
  }

  let options
  try {
    options = parseServeArgs(argv)
  } catch (error) {
    if (!(error instanceof ServeUsageError)) throw error
    log(`${errorMessage(error)}\nRun "wanli serve --help" for usage.`)
    return EXIT_USAGE
  }
  if (options.help) {
    // stdout carries nothing but protocol lines, so help goes to stderr.
    stderr.write(SERVE_HELP)
    return 0
  }

  const server = new ProtocolServer({
    cwd: resolve(io.cwd ?? process.cwd()),
    version: readVersion(),
    env: io.env ?? process.env,
    overrides: serveOverrides(options),
    input: io.stdin ?? process.stdin,
    output: io.stdout ?? process.stdout,
    log,
    createApp: io.createApp ?? createApp,
    onSignal: io.onSignal ?? onProcessSignal,
  })
  const code = await server.run()
  if (io.stdin === undefined) {
    // Everything is closed by now; a handle some tool left open must not keep
    // a process alive that its interface believes gone.
    setTimeout(() => process.exit(code), EXIT_DEADLINE_MS).unref()
  }
  return code
}
