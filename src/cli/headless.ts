import type { App } from '../app.ts'
import { HarnessError, RunLimitError, errorMessage } from '../core/errors.ts'
import { cacheWritePriceMissing, costOf } from '../core/tokens.ts'
import type { AgentEvent, Session, TurnEndReason, TurnResult, Usage } from '../core/types.ts'
import { createHeadlessApprover } from './approval.ts'
import { HEADLESS_NO_USER } from './question.ts'
import { UsageError } from './args.ts'
import { Printer } from './printer.ts'
import { createRenderer } from './render.ts'
import { invocable, parseSlash } from './skills.ts'
import { openApp, sessionFromOptions, type Runtime } from './runtime.ts'
import { closeQuietly, printBanner, probeSandbox } from './startup.ts'
import { formatCost, lastSeq, summarizeUsage, usageEvents, usageText } from './usage.ts'
import { colorEnabled, createStyle, sanitize } from './style.ts'

export const EXIT_OK = 0
export const EXIT_ERROR = 1
export const EXIT_USAGE = 2
/** The run was stopped at a limit: steps, turn tokens or cost. */
export const EXIT_LIMIT = 3
export const EXIT_INTERRUPTED = 130

/** `cost_budget`: stopped by `--max-cost`. `error`: the run failed; see `error`. */
export type HeadlessEndReason = TurnEndReason | 'cost_budget' | 'error'

/** The last stdout line of a `--json` run. */
export interface HeadlessResult {
  type: 'result'
  reason: HeadlessEndReason
  /** The exit code of the process. */
  exitCode: number
  /** Final assistant text; empty when the run produced none. */
  text: string
  /** `null` when the run failed before a session was opened. */
  sessionId: string | null
  /** Model requests of the main conversation in this run. */
  steps: number
  /** Every model request of this run: main conversation, subagents and compaction. */
  usage: Usage
  /** `null` when no price is configured. */
  cost: number | null
  currency: string | null
  /** Requests denied in this run by the mode, a rule, `--deny-tool` or for lack of anyone to ask. */
  permissionDenials: number
  error?: { code: string; message: string }
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Only a turn the model finished on its own counts as success. */
function exitCodeFor(reason: HeadlessEndReason): number {
  if (reason === 'done') return EXIT_OK
  if (reason === 'aborted') return EXIT_INTERRUPTED
  if (reason === 'max_steps' || reason === 'token_budget' || reason === 'cost_budget') {
    return EXIT_LIMIT
  }
  return EXIT_ERROR
}

function innermost(event: AgentEvent): AgentEvent {
  return event.type === 'subagent' ? innermost(event.event) : event
}

export async function runHeadless(runtime: Runtime): Promise<number> {
  const { options, stdin, stdout } = runtime
  const err = new Printer(runtime.stderr)
  const style = createStyle(colorEnabled(runtime.stderr, runtime.env))

  let app: App | undefined
  let session: Session | undefined
  let before = 0
  let turn: TurnResult | undefined
  let overBudget = false

  /** Written last, so a consumer reading stdout to the end always finds how the run went. */
  const report = (reason: HeadlessEndReason, exitCode: number, error?: unknown): void => {
    if (!options.json) return
    const used = session === undefined ? [] : usageEvents(session, before)
    const summary =
      app === undefined ? undefined : summarizeUsage(used, app.config.pricing, app.llm.model)
    const events = session === undefined ? [] : session.events().filter((e) => e.seq > before)
    const result: HeadlessResult = {
      type: 'result',
      reason,
      exitCode,
      text: turn?.text ?? '',
      sessionId: session?.meta.id ?? null,
      steps: turn?.steps ?? used.filter((event) => event.source === undefined).length,
      usage: summary?.total ?? { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      cost: summary?.cost ?? null,
      currency: summary?.cost === undefined ? null : (app?.config.pricing.currency ?? null),
      permissionDenials: events.filter(
        (e) => e.type === 'permission' && (e.answer?.decision ?? e.verdict.decision) === 'deny',
      ).length,
      ...(error === undefined
        ? {}
        : {
            error: {
              code: error instanceof HarnessError ? error.code : 'error',
              message: errorMessage(error),
            },
          }),
    }
    stdout.write(`${JSON.stringify(result)}\n`)
  }

  // Read before interrupts are taken over, so Ctrl-C still ends a run waiting on stdin.
  let prompt = options.prompt
  try {
    if (prompt === undefined) {
      if (stdin.isTTY === true) {
        throw new UsageError('-p needs a prompt: pass it as an argument or pipe it on stdin')
      }
      prompt = await readAll(stdin)
    }
    if (prompt.trim() === '') throw new UsageError('the prompt is empty')
  } catch (error) {
    report('error', error instanceof UsageError ? EXIT_USAGE : EXIT_ERROR, error)
    throw error
  }

  const controller = new AbortController()
  const unsubscribe = runtime.onInterrupt(() => controller.abort())
  try {
    app = await openApp(runtime, createHeadlessApprover(), { unavailable: HEADLESS_NO_USER })
    const status = await probeSandbox(app)
    printBanner(err, style, { app, cwd: runtime.cwd, version: runtime.version, status })

    session = (await sessionFromOptions(app, runtime)) ?? (await app.newSession())
    before = lastSeq(session)
    err.line(style.dim(`  session  ${session.meta.id}`))
    if (controller.signal.aborted) {
      report('aborted', EXIT_INTERRUPTED)
      return EXIT_INTERRUPTED
    }

    const { pricing } = app.config
    const model = app.llm.model
    const current = session
    /** Cost of subagent requests not in the log yet, by the `task` call they run in. */
    const unlogged = new Map<string, number>()
    /** Prints the line about the cost limit, held back until it is known whether the limit stopped the run. */
    let costNotice: ((stopped: boolean) => void) | undefined
    const noticeCost = (stopped: boolean): void => {
      costNotice?.(stopped)
      costNotice = undefined
    }
    let cacheWriteWarned = false
    /** Said once: the limit then counts by a lower bound of what the provider bills. */
    const warnCacheWrite = (): void => {
      if (cacheWriteWarned) return
      cacheWriteWarned = true
      err.line(
        style.yellow(
          '[--max-cost: cache writes have no price (pricing.cacheWriteInputPerMillion); they count at the input price, so the real cost can be higher]',
        ),
      )
    }
    const checkCost = (event: AgentEvent): void => {
      // What an interrupted run still logs did not stop it.
      if (options.maxCost === undefined || overBudget || controller.signal.aborted) return
      if (event.type === 'subagent') {
        const inner = innermost(event)
        if (inner.type !== 'assistant_message') return
        // A subagent may run on another model, which has prices of its own.
        const cost =
          (unlogged.get(event.call.id) ?? 0) +
          (costOf(inner.usage, pricing, inner.model ?? model) ?? 0)
        if (cacheWritePriceMissing(inner.usage, pricing, inner.model ?? model)) warnCacheWrite()
        unlogged.set(event.call.id, cost)
      } else if (event.type === 'tool_end') {
        unlogged.delete(event.call.id)
      } else if (event.type !== 'assistant_message' && event.type !== 'compaction') {
        return
      }
      const loggedUsage = summarizeUsage(usageEvents(current, before), pricing, model)
      if (loggedUsage.cacheWriteUnpriced) warnCacheWrite()
      const logged = loggedUsage.cost ?? 0
      const spent = [...unlogged.values()].reduce((sum, cost) => sum + cost, logged)
      // Sums of decimal prices fall a rounding error short of the amount they add up to.
      if (spent < options.maxCost * (1 - 1e-9)) return
      overBudget = true
      const reached = `cost limit reached: ${formatCost(spent, pricing) ?? spent} of --max-cost ${options.maxCost}`
      costNotice = (stopped) =>
        err.line(
          style.yellow(
            stopped
              ? `[${reached}; stopping]`
              : `[${reached}, by the final reply; the run completed]`,
          ),
        )
      // A reply without tool calls usually ends the turn: how it ends decides what the line says.
      const last =
        event.type === 'assistant_message' && (event.message.toolCalls ?? []).length === 0
      if (!last) noticeCost(true)
      controller.abort(new RunLimitError('the --max-cost limit was reached'))
    }

    const render = createRenderer({ out: err, style, showText: false, transient: false })
    const onEvent = (event: AgentEvent): void => {
      if (options.json) stdout.write(`${JSON.stringify(event)}\n`)
      // The run stopped itself: nobody interrupted it, and the cost line already says why.
      if (event.type === 'turn_end') noticeCost(event.reason === 'aborted')
      if (!(overBudget && event.type === 'turn_end' && event.reason === 'aborted')) render(event)
      checkCost(event)
    }
    /** The closing summary goes to stderr, so stdout stays the answer (or one event per line). */
    const summary = (steps?: number): void => {
      const used = usageEvents(current, before)
      if (used.length === 0 && steps === undefined) return
      const text = usageText(summarizeUsage(used, pricing, model), pricing)
      err.line(style.dim(`tokens ${text}${steps === undefined ? '' : ` · ${steps} step(s)`}`))
    }
    // `-p "/name args"` runs a skill; any other prompt, also one that only looks like a command, is sent as typed.
    const slash = parseSlash(prompt)
    const skill =
      slash === undefined
        ? undefined
        : invocable(await app.skills()).find((each) => each.name === slash.name)
    let input = prompt
    if (slash !== undefined && skill !== undefined) {
      // A skill that cannot be read whole fails the run: the bare `/name` would mean nothing to the model.
      const expanded = await app.expandSkill(skill.name, slash.arg)
      input = expanded.input
      err.line(
        style.dim(
          sanitize(
            `  skill    ${skill.name} (${expanded.skill.scope} skill, ${expanded.skill.path})`,
          ),
        ),
      )
    }
    try {
      turn = await app.run(session, input, { signal: controller.signal, onEvent })
    } catch (error) {
      noticeCost(true)
      summary()
      throw error
    }
    summary(turn.steps)

    if (!options.json && turn.text !== '') {
      const text = stdout.isTTY === true ? sanitize(turn.text) : turn.text
      stdout.write(text.endsWith('\n') ? text : `${text}\n`)
    }
    // A turn the model finished stays finished, even when its last request crossed the cost limit.
    const reason = turn.reason === 'aborted' && overBudget ? 'cost_budget' : turn.reason
    const exitCode = exitCodeFor(reason)
    report(reason, exitCode)
    return exitCode
  } catch (error) {
    if (!controller.signal.aborted) {
      report('error', error instanceof UsageError ? EXIT_USAGE : EXIT_ERROR, error)
      throw error
    }
    if (overBudget) {
      report('cost_budget', EXIT_LIMIT)
      return EXIT_LIMIT
    }
    err.line(style.yellow(`[interrupted] ${errorMessage(error)}`))
    report('aborted', EXIT_INTERRUPTED)
    return EXIT_INTERRUPTED
  } finally {
    unsubscribe()
    const warn = (warning: string): void => err.line(style.yellow(`! ${warning}`))
    await closeQuietly('the session', session?.close.bind(session), warn)
    await closeQuietly('the app', app?.close.bind(app), warn)
  }
}
