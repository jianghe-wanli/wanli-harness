import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { createApp, type App, type AppOptions } from '../app.ts'
import { HELP_TEXT, UsageError, parseArgs, type ParsedArgs } from './args.ts'
import { EXIT_ERROR, EXIT_OK, EXIT_USAGE, runHeadless } from './headless.ts'
import { runExport } from './export.ts'
import { runWorktrees } from './worktrees.ts'
import { runInteractive } from './interactive.ts'
import { runNativeSandbox } from './native.ts'
import { runPricing } from './pricing.ts'
import type { Runtime } from './runtime.ts'
import { describeError, readVersion } from './startup.ts'
import type { Env, TtyLike } from './style.ts'

/** Injection points for tests; every field defaults to the real process. */
export interface CliIO {
  stdin?: NodeJS.ReadableStream & TtyLike
  stdout?: NodeJS.WritableStream & TtyLike
  stderr?: NodeJS.WritableStream & TtyLike
  env?: Env
  /** Base directory for `--cwd`; defaults to `process.cwd()`. */
  cwd?: string
  createApp?: (options: AppOptions) => Promise<App>
  /** Subscribes to interrupts (default: SIGINT); returns the unsubscribe function. */
  onInterrupt?: (handler: () => void) => () => void
}

function onSigint(handler: () => void): () => void {
  process.on('SIGINT', handler)
  return () => process.off('SIGINT', handler)
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * CLI entry. Returns the process exit code: 0 completed, 1 error, 2 usage
 * error, 3 stopped at a limit, 130 interrupted. See docs/architecture.md#cli.
 *
 * @param argv Arguments after the executable name.
 * @param io Streams, environment and `createApp` replacements for tests.
 */
export async function main(argv: string[], io: CliIO = {}): Promise<number> {
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const fail = (error: unknown): number => {
    if (error instanceof UsageError) {
      stderr.write(`wanli: ${error.message}\nRun "wanli --help" for usage.\n`)
      return EXIT_USAGE
    }
    stderr.write(`wanli: error: ${describeError(error)}\n`)
    return EXIT_ERROR
  }

  if (argv[0] === 'native-sandbox') {
    try {
      return await runNativeSandbox(argv.slice(1), {
        stdin: io.stdin ?? process.stdin,
        stdout,
        env: io.env ?? process.env,
        cwd: io.cwd ?? process.cwd(),
      })
    } catch (error) {
      return fail(error)
    }
  }

  if (argv[0] === 'pricing') {
    try {
      return await runPricing(argv.slice(1), {
        stdin: io.stdin ?? process.stdin,
        stdout,
        env: io.env ?? process.env,
        cwd: io.cwd ?? process.cwd(),
      })
    } catch (error) {
      return fail(error)
    }
  }

  if (argv[0] === 'export') {
    const cwd = resolve(io.cwd ?? process.cwd())
    try {
      return await runExport(argv.slice(1), {
        options: { print: false, json: false, continue: false, denyTools: [] },
        cwd,
        version: readVersion(),
        env: io.env ?? process.env,
        stdin: io.stdin ?? process.stdin,
        stdout,
        stderr,
        createApp: io.createApp ?? createApp,
        onInterrupt: io.onInterrupt ?? onSigint,
      })
    } catch (error) {
      return fail(error)
    }
  }

  if (argv[0] === 'worktrees') {
    try {
      return await runWorktrees(argv.slice(1), {
        cwd: resolve(io.cwd ?? process.cwd()),
        env: io.env ?? process.env,
        stdout,
      })
    } catch (error) {
      return fail(error)
    }
  }

  let parsed: ParsedArgs
  try {
    parsed = parseArgs(argv)
  } catch (error) {
    return fail(error)
  }
  if (parsed.kind === 'help') {
    stdout.write(HELP_TEXT)
    return EXIT_OK
  }
  const version = readVersion()
  if (parsed.kind === 'version') {
    stdout.write(`wanli ${version}\n`)
    return EXIT_OK
  }

  const { options } = parsed
  const cwd = resolve(io.cwd ?? process.cwd(), options.cwd ?? '.')
  if (!isDirectory(cwd)) return fail(new UsageError(`--cwd: ${cwd} is not a directory`))

  const runtime: Runtime = {
    options,
    cwd,
    version,
    env: io.env ?? process.env,
    stdin: io.stdin ?? process.stdin,
    stdout,
    stderr,
    createApp: io.createApp ?? createApp,
    onInterrupt: io.onInterrupt ?? onSigint,
  }
  try {
    return await (options.print ? runHeadless(runtime) : runInteractive(runtime))
  } catch (error) {
    return fail(error)
  }
}
