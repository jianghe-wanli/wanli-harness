import { ASK_USER_TOOL_NAME, TODO_TOOL_NAME, type App, type AppOptions } from '../app.ts'
import { HarnessError } from '../core/errors.ts'
import { loadConfig, type Config, type ConfigOverrides } from '../core/config.ts'
import { costOf } from '../core/tokens.ts'
import type { Approver, Questioner, Session } from '../core/types.ts'
import { UsageError, type CliOptions } from './args.ts'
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

/** The lower of a configured limit and a flag, where a configured 0 means no limit. */
function tighter(configured: number, flag: number): number {
  return configured > 0 ? Math.min(configured, flag) : flag
}

/**
 * Overrides for the flags that restrict a run. They are computed from the
 * configuration the run would otherwise have, so a flag can lower a limit of
 * the user's config but never raise it, and a denied tool stays denied
 * whatever the mode and rules say.
 */
export function restrictingOverrides(options: CliOptions, base: Config): ConfigOverrides {
  const overrides: ConfigOverrides = {}
  const limits: Partial<Config['limits']> = {}
  const subagents: Partial<Config['subagents']> = {}
  if (options.maxSteps !== undefined) {
    limits.maxSteps = Math.min(base.limits.maxSteps, options.maxSteps)
  }
  if (options.maxTurnTokens !== undefined) {
    limits.maxTurnTokens = tighter(base.limits.maxTurnTokens, options.maxTurnTokens)
    // A subagent's requests count toward the turn only once it returns.
    subagents.maxTurnTokens = tighter(base.subagents.maxTurnTokens, options.maxTurnTokens)
  }
  if (options.denyTools.length > 0) {
    // Rules of overrides are appended, and the last matching rule wins.
    overrides.permissions = {
      rules: options.denyTools.map((tool) => ({ action: 'deny', tool, match: '**' })),
    }
    // `task` declares no permission request for a rule to deny; it is not offered instead.
    // The same goes for `todo`: the App withholds it when a rule denies every call of it.
    if (options.denyTools.includes(TASK_TOOL)) subagents.enabled = false
  }
  if (Object.keys(limits).length > 0) overrides.limits = limits
  if (Object.keys(subagents).length > 0) overrides.subagents = subagents
  return overrides
}

const TASK_TOOL = 'task'

function restricts(options: CliOptions): boolean {
  return (
    options.maxSteps !== undefined ||
    options.maxTurnTokens !== undefined ||
    options.denyTools.length > 0
  )
}

export async function openApp(
  runtime: Runtime,
  approver: Approver,
  questions: Questioner | { unavailable: string },
): Promise<App> {
  const { options, cwd, env } = runtime
  const overrides = configOverrides(options)
  if (restricts(options)) {
    const base = loadConfig({ cwd, env, overrides }).config
    const restricting = restrictingOverrides(options, base)
    overrides.permissions = { ...overrides.permissions, ...restricting.permissions }
    if (restricting.limits !== undefined) overrides.limits = restricting.limits
    if (restricting.subagents !== undefined) overrides.subagents = restricting.subagents
  }
  if (needsReadOnlySandbox(loadConfig({ cwd, env, overrides }).config)) {
    overrides.sandbox = { ...overrides.sandbox, mode: 'read-only' }
  }
  const app = await runtime.createApp({
    cwd,
    approver,
    ...('ask' in questions
      ? { questioner: questions }
      : { noQuestionerReason: questions.unavailable }),
    env,
    overrides,
    version: runtime.version,
  })
  try {
    checkRestrictions(options, app)
  } catch (error) {
    await app.close().catch(() => undefined)
    throw error
  }
  return app
}

/** In read-only permission mode the bash sandbox is read-only too, unless the user turned the sandbox off. */
function needsReadOnlySandbox(config: Config): boolean {
  return config.permissions.mode === 'read-only' && config.sandbox.mode === 'workspace-write'
}

/** A restriction that cannot be applied refuses the run instead of being dropped. */
function checkRestrictions(options: CliOptions, app: App): void {
  const known = app.tools.specs().map((spec) => spec.name)
  for (const name of options.denyTools) {
    if (
      name === TASK_TOOL ||
      name === ASK_USER_TOOL_NAME ||
      name === TODO_TOOL_NAME ||
      known.includes(name)
    )
      continue
    throw new UsageError(
      `--deny-tool: there is no tool named "${name}" (tools: ${known.join(', ')})`,
    )
  }
  if (options.maxCost !== undefined) {
    if (
      costOf({ inputTokens: 1, outputTokens: 1 }, app.config.pricing, app.llm.model) === undefined
    ) {
      throw new UsageError(
        '--max-cost needs prices to measure the cost: set pricing in the user config',
      )
    }
  }
}

/** The session named by `--resume` / `--continue`, or `undefined` for a fresh start. */
export async function sessionFromOptions(app: App, runtime: Runtime): Promise<Session | undefined> {
  const { options, cwd } = runtime
  if (options.resume !== undefined) return app.sessions.open(options.resume)
  if (!options.continue) return undefined
  const latest = (await app.sessions.list(cwd)).find((meta) => meta.kind !== 'subagent')
  if (latest === undefined) {
    throw new HarnessError('session_not_found', `--continue: no earlier session in ${cwd}`)
  }
  return app.sessions.open(latest.id)
}

export function messageCount(session: Session): number {
  return session.events().filter((event) => event.type === 'message').length
}
