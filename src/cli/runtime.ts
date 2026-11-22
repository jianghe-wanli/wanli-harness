import type { App, AppOptions } from '../app.ts'
import { HarnessError } from '../core/errors.ts'
import type { ConfigOverrides } from '../core/config.ts'
import type { Approver, Session, Usage } from '../core/types.ts'
import type { CliOptions } from './args.ts'
import type { Env, TtyLike } from './style.ts'

/** Everything a mode needs, with defaults already resolved by `main`. */
export interface Runtime {
  options: CliOptions
  /** Absolute working directory. */
  cwd: string
  env: Env
  version: string
  stdin: NodeJS.ReadableStream & TtyLike
  stdout: NodeJS.WritableStream & TtyLike
  stderr: NodeJS.WritableStream & TtyLike
  createApp(options: AppOptions): Promise<App>
  /** Subscribes to interrupt signals (SIGINT); returns the unsubscribe function. */
  onInterrupt(handler: () => void): () => void
}

export function configOverrides(options: CliOptions): ConfigOverrides {
  const overrides: ConfigOverrides = {}
  if (options.model !== undefined) overrides.provider = { model: options.model }
  if (options.mode !== undefined) overrides.permissions = { mode: options.mode }
  if (options.sandbox !== undefined) overrides.sandbox = { mode: options.sandbox }
  return overrides
}

export function openApp(runtime: Runtime, approver: Approver): Promise<App> {
  return runtime.createApp({
    cwd: runtime.cwd,
    approver,
    env: runtime.env,
    overrides: configOverrides(runtime.options),
  })
}

/** The session named by `--resume` / `--continue`, or `undefined` for a fresh start. */
export async function sessionFromOptions(app: App, runtime: Runtime): Promise<Session | undefined> {
  const { options, cwd } = runtime
  if (options.resume !== undefined) return app.sessions.open(options.resume)
  if (!options.continue) return undefined
  const [latest] = await app.sessions.list(cwd)
  if (latest === undefined) {
    throw new HarnessError('session_not_found', `--continue: no earlier session in ${cwd}`)
  }
  return app.sessions.open(latest.id)
}

export function messageCount(session: Session): number {
  return session.events().filter((event) => event.type === 'message').length
}

export function formatUsage(usage: Usage): string {
  const cached = usage.cachedInputTokens ?? 0
  return `${usage.inputTokens} in${cached > 0 ? ` (${cached} cached)` : ''}, ${usage.outputTokens} out`
}
