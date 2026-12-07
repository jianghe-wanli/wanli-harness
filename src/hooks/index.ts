import picomatch from 'picomatch'
import type { HookConfig, HooksConfig } from '../core/config.ts'
import { errorMessage, stoppedBy } from '../core/errors.ts'
import type { HookEvent, HookRun, Tool, ToolResult, TurnEndReason } from '../core/types.ts'
import { runHookProcess, type HookProcessResult } from './process.ts'

export interface HooksOptions {
  /** From the user-level config file only; the caller must never pass project-supplied hooks. */
  config: HooksConfig
  env: Record<string, string | undefined>
  /** Environment variables hooks must not see, such as the model API key. */
  hiddenEnv: string[]
  projectRoot: string
}

export interface PromptVerdict {
  /** Every hook that ran, in order, for the session log. */
  runs: HookRun[]
  /** Set when a hook refused the prompt or failed: the turn must not start. */
  denied?: string
}

export interface Hooks {
  /**
   * Makes `PreToolUse` hooks run before the tool executes and `PostToolUse`
   * hooks after. The loop only executes a call the permission engine and the
   * user let through, so a hook can refuse such a call but never permit one.
   * The runs are reported in `ToolResult.hooks`.
   */
  wrapTool(tool: Tool): Tool
  /**
   * The same hooks for work in another project root, such as a git worktree of the project.
   * Their processes take their turn with those of these hooks: never two at the same time.
   */
  forProject(projectRoot: string): Hooks
  /** Runs `UserPromptSubmit` hooks until one refuses. */
  userPromptSubmit(input: {
    sessionId: string
    cwd: string
    prompt: string
    signal?: AbortSignal
  }): Promise<PromptVerdict>
  /** Runs `Stop` hooks after a turn ended, until `signal` aborts. They cannot change anything. */
  stop(input: {
    sessionId: string
    cwd: string
    reason: TurnEndReason
    text: string
    signal?: AbortSignal
  }): Promise<HookRun[]>
}

/** Per run; the loop appends feedback after its own cap on tool results. */
const MAX_FEEDBACK_CHARS = 8000
const MAX_REASON_CHARS = 2000
const MAX_LABEL_CHARS = 120
const BLOCKED = 'Not run: a PreToolUse hook blocked this call.'

type Outcome = Pick<HookRun, 'outcome' | 'reason'> & { text?: string }

export function createHooks(options: HooksOptions): Hooks {
  return hooksIn(options, { last: Promise.resolve() })
}

/** `order.last` is the hook process started last, by any of the hooks that share `order`. */
function hooksIn(options: HooksOptions, order: { last: Promise<unknown> }): Hooks {
  // Windows reads a variable under any casing, so a hidden name is hidden under all of them.
  const hidden = new Set(options.hiddenEnv.map((name) => name.toUpperCase()))
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(options.env)) {
    if (value !== undefined && !hidden.has(name.toUpperCase())) env[name] = value
  }
  const forTool = (event: HookEvent, tool: string): HookConfig[] =>
    options.config[event].filter(
      (hook) => hook.tools.length === 0 || picomatch.isMatch(tool, hook.tools),
    )

  const run = async (
    event: HookEvent,
    hook: HookConfig,
    input: { sessionId: string; cwd: string; tool?: string; [key: string]: unknown },
    signal?: AbortSignal,
  ): Promise<HookRun> => {
    const position = options.config[event].indexOf(hook) + 1
    let stdin: string
    try {
      stdin = JSON.stringify({ event, projectRoot: options.projectRoot, ...input })
    } catch (error) {
      return finish(event, hook, position, input.tool, undefined, {
        outcome: 'failed',
        reason: `its input could not be written as JSON: ${errorMessage(error)}`,
      })
    }
    // Tool calls may run at the same time; hooks were written to run one at a time.
    const started = order.last.then(() =>
      runHookProcess({
        command: hook.command,
        input: stdin,
        cwd: input.cwd,
        env: { ...env, WANLI_HOOK_EVENT: event, WANLI_PROJECT_ROOT: options.projectRoot },
        timeoutMs: hook.timeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      }),
    )
    order.last = started.catch(() => undefined)
    const result = await started
    return finish(event, hook, position, input.tool, result, interpret(event, result))
  }

  return {
    wrapTool(tool) {
      const name = tool.spec.name
      const pre = forTool('PreToolUse', name)
      const post = forTool('PostToolUse', name)
      if (pre.length === 0 && post.length === 0) return tool
      return {
        spec: tool.spec,
        parse: (raw) => tool.parse(raw),
        permissions: (args, ctx) => tool.permissions(args, ctx),
        ...(tool.refusal !== undefined
          ? { refusal: (args, ctx) => tool.refusal?.(args, ctx) }
          : {}),
        ...(tool.concurrent !== undefined
          ? { concurrent: (args) => tool.concurrent?.(args) === true }
          : {}),
        async execute(args, ctx) {
          const base = { sessionId: ctx.sessionId, cwd: ctx.cwd, tool: name, arguments: args }
          const runs: HookRun[] = []
          for (const hook of pre) {
            const done = await run('PreToolUse', hook, base, ctx.signal)
            runs.push(done)
            if (done.outcome !== 'ok') return { content: BLOCKED, isError: true, hooks: runs }
          }

          let result: ToolResult
          try {
            result = await tool.execute(args, ctx)
          } catch (error) {
            // Rethrowing would lose the runs above from the log; this is what the loop would say.
            const content = ctx.signal.aborted
              ? `${stoppedBy(ctx.signal)} before this tool call completed.`
              : `Tool "${name}" failed: ${errorMessage(error)}`
            return { content, isError: true, hooks: runs }
          }

          for (const hook of post) {
            if (ctx.signal.aborted) break
            const outcome = { content: result.content, isError: result.isError === true }
            runs.push(await run('PostToolUse', hook, { ...base, result: outcome }, ctx.signal))
          }
          return { ...result, hooks: [...(result.hooks ?? []), ...runs] }
        },
      }
    },

    forProject: (projectRoot) => hooksIn({ ...options, projectRoot }, order),

    async userPromptSubmit(input) {
      const runs: HookRun[] = []
      for (const hook of options.config.UserPromptSubmit) {
        const { signal, ...rest } = input
        const done = await run('UserPromptSubmit', hook, rest, signal)
        runs.push(done)
        if (done.outcome !== 'ok') {
          const why = done.reason ?? 'no reason given'
          return {
            runs,
            denied:
              done.outcome === 'deny'
                ? `The UserPromptSubmit hook \`${label(hook)}\` refused this prompt: ${why}`
                : `The UserPromptSubmit hook \`${label(hook)}\` failed (${why}), so the prompt was not sent.`,
          }
        }
      }
      return { runs }
    },

    async stop(input) {
      const runs: HookRun[] = []
      const { signal, ...rest } = input
      for (const hook of options.config.Stop) {
        if (signal?.aborted) break
        runs.push(await run('Stop', hook, rest, signal))
      }
      return runs
    },
  }
}

/**
 * Reads what a hook process said. Anything other than a clean exit with
 * valid output is a failure; the caller refuses on failure where it can.
 */
function interpret(event: HookEvent, result: HookProcessResult): Outcome {
  const gate = event === 'PreToolUse' || event === 'UserPromptSubmit'
  if (result.failure !== undefined) return { outcome: 'failed', reason: result.failure }
  const stderr = result.stderr.trim()
  if (result.exitCode === 2 && gate) {
    return { outcome: 'deny', reason: stderr === '' ? 'no reason given' : stderr }
  }
  if (result.exitCode !== 0) {
    const output = [result.stdout.trim(), stderr].filter((part) => part !== '').join('\n')
    return {
      outcome: 'failed',
      reason: `exited with code ${String(result.exitCode)}${stderr === '' ? '' : `: ${stderr}`}`,
      ...(event === 'PostToolUse' ? { text: output } : {}),
    }
  }
  if (event === 'Stop') return { outcome: 'ok' }
  if (result.stdoutCut) return { outcome: 'failed', reason: 'printed too much output' }
  const stdout = result.stdout.trim()
  if (stdout === '') return { outcome: 'ok' }

  const invalid = (what: string): Outcome => ({
    outcome: 'failed',
    reason: `printed invalid output: ${what}`,
  })
  let value: unknown
  try {
    value = JSON.parse(stdout)
  } catch {
    return invalid('stdout must be empty or one JSON object')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return invalid('stdout must be empty or one JSON object')
  }
  const said = value as Record<string, unknown>
  const allowed =
    event === 'PreToolUse'
      ? ['decision', 'reason']
      : event === 'UserPromptSubmit'
        ? ['decision', 'reason', 'feedback']
        : ['feedback']
  for (const key of Object.keys(said)) {
    if (!allowed.includes(key)) return invalid(`"${key}" is not a key a ${event} hook may print`)
  }
  if (said.decision !== undefined && said.decision !== 'allow' && said.decision !== 'deny') {
    return invalid('"decision" must be "allow" or "deny"')
  }
  if (said.reason !== undefined && typeof said.reason !== 'string') {
    return invalid('"reason" must be a string')
  }
  if (said.feedback !== undefined && typeof said.feedback !== 'string') {
    return invalid('"feedback" must be a string')
  }
  if (said.decision === 'deny') {
    const reason = said.reason?.trim() ?? ''
    return { outcome: 'deny', reason: reason === '' ? 'no reason given' : reason }
  }
  const text = said.feedback?.trim() ?? ''
  return { outcome: 'ok', ...(text === '' ? {} : { text }) }
}

function finish(
  event: HookEvent,
  hook: HookConfig,
  position: number,
  tool: string | undefined,
  result: HookProcessResult | undefined,
  outcome: Outcome,
): HookRun {
  const reason = outcome.reason !== undefined ? cut(outcome.reason, MAX_REASON_CHARS) : undefined
  const feedback = modelText(event, position, result, { ...outcome, reason })
  return {
    event,
    command: hook.command,
    ...(tool !== undefined ? { tool } : {}),
    ...(result?.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
    durationMs: result?.durationMs ?? 0,
    outcome: outcome.outcome,
    ...(reason !== undefined ? { reason } : {}),
    ...(feedback !== undefined ? { feedback } : {}),
  }
}

/** What the model is told because of a run; `undefined` when nothing. */
function modelText(
  event: HookEvent,
  position: number,
  result: HookProcessResult | undefined,
  outcome: Outcome,
): string | undefined {
  // The command may hold a credential, so the model is told the hook's position in the config instead.
  const name = `#${position}`
  const text = outcome.text !== undefined ? cut(outcome.text, MAX_FEEDBACK_CHARS) : undefined
  if (event === 'PreToolUse') {
    if (outcome.outcome === 'deny') {
      return `Blocked by the user's PreToolUse hook ${name}: ${outcome.reason ?? ''}\nThis is a rule the user set. Do not work around it; change the call as the reason says or tell the user.`
    }
    if (outcome.outcome === 'failed') {
      return `Blocked: the user's PreToolUse hook ${name} gave no verdict (${outcome.reason ?? ''}), so the call was not run. Repeating the call will not help; tell the user their hook is failing.`
    }
    return undefined
  }
  if (event === 'PostToolUse') {
    if (result?.failure === 'interrupted') return undefined
    if (outcome.outcome === 'ok') {
      return text === undefined ? undefined : `PostToolUse hook ${name} says:\n${text}`
    }
    if (result?.exitCode !== undefined && result.exitCode !== 0) {
      const code = String(result.exitCode)
      return text === undefined || text === ''
        ? `PostToolUse hook ${name} exited with code ${code} and no output.`
        : `PostToolUse hook ${name} exited with code ${code}:\n${text}`
    }
    return `PostToolUse hook ${name} did not complete (${outcome.reason ?? ''}); what it checks was not checked.`
  }
  if (event === 'UserPromptSubmit' && outcome.outcome === 'ok' && text !== undefined) {
    return `UserPromptSubmit hook ${name} adds:\n${text}`
  }
  return undefined
}

function label(hook: HookConfig): string {
  const line = hook.command.replace(/\s+/g, ' ').trim()
  return line.length <= MAX_LABEL_CHARS ? line : `${line.slice(0, MAX_LABEL_CHARS)}…`
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text
  const head = text.slice(0, Math.floor(max * 0.6))
  const tail = text.slice(text.length - Math.floor(max * 0.4))
  return `${head}\n[... ${text.length - max} characters cut ...]\n${tail}`
}
