import { resolve } from 'node:path'
import { createApp, type App, type AppOptions } from '../../app.ts'
import { errorMessage } from '../../core/errors.ts'
import { ServeUsageError, parseServeArgs, serveOverrides } from '../args.ts'
import { onProcessSignal, readVersion } from '../index.ts'
import type { ServeSignal } from '../server.ts'
import { AcpAgent } from './agent.ts'

export interface AcpIO {
  stdin?: NodeJS.ReadableStream
  stdout?: NodeJS.WritableStream
  stderr?: NodeJS.WritableStream
  env?: Record<string, string | undefined>
  cwd?: string
  createApp?: (options: AppOptions) => Promise<App>
  onSignal?: (handler: (signal: ServeSignal) => void) => () => void
  shutdownGraceMs?: number
}

const EXIT_USAGE = 2
const EXIT_DEADLINE_MS = 5_000

export const ACP_HELP = `Usage: wanli acp [options]

Runs as an Agent Client Protocol (ACP v1) agent for an editor: JSON-RPC lines
on stdin and stdout, diagnostics on stderr. Ends when stdin closes.

Options:
      --model <name>     Model to use.
      --api <api>        Provider API: openai, anthropic, gemini; as \`provider.api\` in the
                         user config.
      --base-url <url>   Provider base URL, without /chat/completions.
      --api-key-env <NAME>
                         Environment variable that holds the API key.
      --mode <mode>      Permission mode: default, accept-edits, read-only, yolo.
      --sandbox <mode>   Sandbox mode: off, read-only, workspace-write.
      --windows-sandbox <engine>
                         On native Windows: wsl2 or mxc, as \`sandbox.windows\` in the
                         user config. mxc still needs its acknowledged notice.
  -h, --help             Print this help (to stderr).
`

/**
 * Runs `wanli acp`: an ACP agent on `stdin`/`stdout` until `stdin` ends, then
 * resolves with the exit code. `argv` holds the arguments after `acp`.
 */
export async function acp(argv: string[], io: AcpIO = {}): Promise<number> {
  const stderr = io.stderr ?? process.stderr
  const log = (message: string): void => {
    try {
      stderr.write(`wanli acp: ${message}\n`)
    } catch {
      // Diagnostics have nowhere else to go, and must not end the run.
    }
  }

  let options
  try {
    options = parseServeArgs(argv)
  } catch (error) {
    if (!(error instanceof ServeUsageError)) throw error
    log(`${errorMessage(error)}\nRun "wanli acp --help" for usage.`)
    return EXIT_USAGE
  }
  if (options.help) {
    // stdout carries nothing but protocol lines, so help goes to stderr.
    stderr.write(ACP_HELP)
    return 0
  }

  const agent = new AcpAgent({
    cwd: resolve(io.cwd ?? process.cwd()),
    version: readVersion(),
    env: io.env ?? process.env,
    overrides: serveOverrides(options),
    input: io.stdin ?? process.stdin,
    output: io.stdout ?? process.stdout,
    log,
    createApp: io.createApp ?? createApp,
    onSignal: io.onSignal ?? onProcessSignal,
    ...(io.shutdownGraceMs !== undefined ? { shutdownGraceMs: io.shutdownGraceMs } : {}),
  })
  const code = await agent.run()
  if (io.stdin === undefined) {
    // Everything is closed by now; a handle some tool left open must not keep
    // a process alive that its editor believes gone.
    setTimeout(() => process.exit(code), EXIT_DEADLINE_MS).unref()
  }
  return code
}
