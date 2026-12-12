import { currentTodos, splitSkillCommand, type App, type Skill } from '../app.ts'
import type { PermissionMode } from '../core/config.ts'
import { HarnessError } from '../core/errors.ts'
import { samePath } from '../core/paths.ts'
import { undoTarget } from '../core/undo.ts'
import type { Session } from '../core/types.ts'
import { createInteractiveApprover } from './approval.ts'
import { EXIT_INTERRUPTED, EXIT_OK } from './headless.ts'
import { LineReader } from './lines.ts'
import { jobsCommand, jobsSummary } from './jobs.ts'
import { lspStatusLines } from './lsp.ts'
import { mcpStatusLines } from './mcp.ts'
import {
  modeAfterPlan,
  planLogged,
  planNote,
  planProposed,
  splitPlanNote,
  withPlanNote,
} from './plan.ts'
import { Printer } from './printer.ts'
import { restoreProblem, turnPoints, type TurnPoint } from './rewind.ts'
import { createRenderer, createSubagentTracker, taskLabel } from './render.ts'
import { messageCount, openApp, sessionFromOptions, type Runtime } from './runtime.ts'
import {
  closeQuietly,
  describeError,
  printBanner,
  probeSandbox,
  sandboxSummary,
  type SandboxReport,
} from './startup.ts'
import { colorEnabled, createStyle, oneLine, sanitize, visible } from './style.ts'
import {
  contextUsage,
  lastSeq,
  summarizeUsage,
  usageEvents,
  usageText,
  formatCost,
  formatUsage,
  usageDetail,
} from './usage.ts'
import { exportCommand } from './export.ts'
import { worktreesCommand } from './worktrees.ts'
import { memoryCommand } from './memory.ts'
import { createInteractiveQuestioner } from './question.ts'
import { todoLines } from './todos.ts'
import { BUILTIN_COMMANDS, completeSlash, parseSlash, skillHelpLines } from './skills.ts'

const COMMANDS_HELP = [
  '/help          show this help',
  '/new           start a new session (forgets "this session" approvals)',
  '/resume [id]   list earlier sessions of this directory, or resume one by number or id',
  '/compact       summarise older history now to free context',
  '/undo          take back the file changes of the last turn, keeping later changes (repeat to go further back)',
  '/plan [task]   plan mode: read-only, the model investigates and proposes a plan (/plan off leaves it)',
  '/go [note]     approve the plan: back to the mode before /plan, and the model carries it out',
  '/rewind [n]    list the turns, or go back to before turn n: files restored, conversation continued in a new session',
  '/fork [n]      continue in a copy of this session, of all of it or of what came before turn n; files are not touched',
  '/todos         the todo list the model keeps for this session',
  '/status        model, directory, permission mode, sandbox, session, token use and cost',
  '/mcp           MCP servers: reconnect the failed ones, read the tool lists again, then show state and tools',
  '/lsp           language servers: state and file endings (/lsp restart [name] stops and starts them again)',
  '/jobs          background commands the model started (/jobs stop <id> or /jobs stop all ends them)',
  '/memory        long-term memory: what is remembered (/memory show, add, edit, rm, clear change it)',
  '/export        write this session as Markdown to <WANLI_HOME>/exports/<session-id>.md',
  '/worktrees     subagent worktrees and wanli/task-* branches left in this project (/worktrees prune [--force] removes them)',
  '/<skill> [args] run a skill as a command: its SKILL.md becomes your message (Tab completes names)',
  '/exit          quit (also Ctrl-D, or Ctrl-C twice when idle)',
  'Ctrl-C         interrupt the running turn',
]

const RESUME_LIST_LIMIT = 10

/** Restored files listed by `/undo` and `/rewind` before the rest is only counted. */
const UNDO_LIST_LIMIT = 20

export async function runInteractive(runtime: Runtime): Promise<number> {
  const out = new Printer(runtime.stdout)
  const style = createStyle(colorEnabled(runtime.stdout, runtime.env))
  const terminal = runtime.stdin.isTTY === true && runtime.stdout.isTTY === true

  // Set while a turn or compaction runs; Ctrl-C aborts it instead of exiting.
  let controller: AbortController | undefined
  let exitArmed = false
  let interruptedExit = false

  const interrupt = (): void => {
    if (controller !== undefined) {
      if (controller.signal.aborted) return
      controller.abort()
      out.line(style.yellow('^C interrupting…'))
      return
    }
    if (exitArmed) {
      interruptedExit = true
      reader.close()
      return
    }
    exitArmed = true
    out.line(style.dim('(press Ctrl-C again to exit)'))
    reader.resetLine()
  }

  const reader: LineReader = new LineReader({
    input: runtime.stdin,
    output: runtime.stdout,
    printer: out,
    terminal,
    onInterrupt: interrupt,
    complete: async (line) => completeSlash(line, app === undefined ? [] : await app.skills()),
  })
  const unsubscribe = runtime.onInterrupt(interrupt)
  const subagents = createSubagentTracker()
  const approver = createInteractiveApprover({
    reader,
    out,
    style,
    origin: (origin) => {
      // Several subagents may run at once; only the request can say which one asks.
      const task =
        origin === undefined
          ? subagents.current()
          : (subagents.call(origin.toolCallId) ?? subagents.current())
      return task === undefined ? undefined : taskLabel(task)
    },
    columns: () => (runtime.stdout as { columns?: number }).columns,
  })
  const questioner = createInteractiveQuestioner({ reader, out, style })

  let app: App | undefined
  let status: SandboxReport
  let session: Session | undefined
  /** Set in plan mode: the permission mode `/plan` was typed in. */
  let plan: { back: PermissionMode } | undefined
  /** The permission mode `/plan` or `/go` switched to, in place of the configured one. */
  let modeOverride: PermissionMode | undefined
  const open = (): Promise<App> =>
    openApp(
      modeOverride === undefined
        ? runtime
        : { ...runtime, options: { ...runtime.options, mode: modeOverride } },
      approver,
      questioner,
    )
  const warn = (warning: string): void => out.line(style.yellow(`! ${warning}`))

  const announceSession = (resumed: Session): void => {
    out.line(style.dim(`resumed session ${resumed.meta.id} (${messageCount(resumed)} messages)`))
    if (!samePath(resumed.meta.cwd, runtime.cwd)) {
      out.line(
        style.yellow(
          `! this session was created in ${resumed.meta.cwd}; its tools keep running there`,
        ),
      )
    }
    const todos = currentTodos(resumed.events())?.todos ?? []
    if (todos.some((item) => item.status !== 'completed')) {
      out.line(style.dim('todo list:'))
      for (const line of todoLines(todos, style)) out.line(line)
    }
  }

  /** Runs abortable work; an error is reported and the prompt comes back. */
  const busy = async (work: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    const current = new AbortController()
    controller = current
    try {
      await work(current.signal)
    } catch (error) {
      if (current.signal.aborted) out.line(style.yellow('[interrupted]'))
      else out.line(style.red(`error: ${describeError(error, session)}`))
    } finally {
      controller = undefined
    }
  }

  const turn = (text: string, app: App, approved = false): Promise<void> =>
    busy(async (signal) => {
      const current = (session ??= await app.newSession())
      if (signal.aborted) throw new Error('interrupted')
      const note = planNote(current.events(), {
        plan: plan !== undefined,
        mode: app.config.permissions.mode,
        approved,
      })
      const input = withPlanNote(text, note)
      if (note !== undefined) {
        out.line(
          style.dim(`(${(note.split('\n')[0] ?? '').slice(1, -1)}: noted in the session log)`),
        )
      }
      const render = createRenderer({ out, style, showText: true, transient: style.enabled })
      const before = lastSeq(current)
      const { pricing } = app.config
      // Read from the log, not the turn result: it also has the summary requests of a compaction.
      const used = (): string =>
        usageText(summarizeUsage(usageEvents(current, before), pricing, app.llm.model), pricing)
      let steps: number
      try {
        const result = await app.run(current, input, {
          signal,
          onEvent: (event) => {
            subagents.observe(event)
            render(event)
          },
        })
        steps = result.steps
      } catch (error) {
        render.flush()
        if (usageEvents(current, before).length > 0) out.line(style.dim(used()))
        throw error
      } finally {
        subagents.reset()
      }
      out.line(style.dim(`${used()} · ${steps} step(s)`))
    })

  /** Closes an App the session no longer uses, and says so when that ends background commands. */
  const retire = async (old: App | undefined): Promise<void> => {
    if (old === undefined) return
    const running = old.background().filter((job) => job.state === 'running').length
    await closeQuietly('the previous app', () => old.close(), warn)
    if (running > 0) {
      out.line(style.dim(`stopped ${running} background command${running === 1 ? '' : 's'}`))
    }
  }

  // A new App gives the next session a clean permission engine, so "always
  // allow this session" answers do not leak from one session into another.
  const switchSession = async (
    pick: (next: App) => Promise<Session | undefined>,
  ): Promise<void> => {
    const next = await open()
    let picked: Session | undefined
    try {
      picked = await pick(next)
    } catch (error) {
      await closeQuietly('the app', () => next.close(), warn)
      throw error
    }
    const oldSession = session
    const oldApp = app
    app = next
    session = picked
    // The old session is closed only now: had opening the next one failed, it would still be in use.
    await closeQuietly('the previous session', oldSession?.close.bind(oldSession), warn)
    await retire(oldApp)
    status = await probeSandbox(next)
  }

  /** Replaces the App by one in `mode`; the session stays open. "This session" approvals are forgotten. */
  const setMode = async (mode: PermissionMode): Promise<App> => {
    // Always the App in use now: a command may hold one that a session switch already replaced.
    const current = app
    if (current === undefined) throw new Error('no app is open')
    if (current.config.permissions.mode === mode) return current
    const before = modeOverride
    modeOverride = mode
    let next: App
    try {
      next = await open()
    } catch (error) {
      modeOverride = before
      throw error
    }
    app = next
    await retire(current)
    status = await probeSandbox(next)
    return next
  }

  const enterPlan = async (): Promise<App> => {
    const back = app?.config.permissions.mode ?? 'default'
    const next = await setMode('read-only')
    plan = { back }
    return next
  }

  /** A resumed session that was left in plan mode stays read-only until its plan is approved. */
  const restorePlan = async (): Promise<void> => {
    if (session === undefined || plan !== undefined || !planLogged(session.events())) return
    await enterPlan()
    out.line(
      style.yellow(
        'this session is in plan mode (read-only): /go approves the plan, /plan off leaves plan mode',
      ),
    )
  }

  const planCommand = async (arg: string): Promise<void> => {
    if (arg === 'off') {
      if (plan === undefined) {
        out.line('Not in plan mode.')
        return
      }
      const { back } = plan
      const next = await setMode(back)
      plan = undefined
      out.line(
        style.dim(`plan mode off: permission mode is "${next.config.permissions.mode}" again`),
      )
      return
    }
    let next = app
    if (plan === undefined) {
      next = await enterPlan()
      out.line(
        style.dim(
          'plan mode on: read-only. Writes, MCP calls and commands that are not read-only are denied.',
        ),
      )
    }
    if (arg !== '' && next !== undefined) {
      await turn(arg, next)
      return
    }
    out.line(
      style.dim(
        `Describe the task; /go approves the plan and switches to "${modeAfterPlan((plan as { back: PermissionMode }).back)}", /plan off leaves plan mode.`,
      ),
    )
  }

  const go = async (arg: string): Promise<void> => {
    if (plan === undefined) {
      out.line('Not in plan mode. /plan turns it on.')
      return
    }
    if (session === undefined || !planProposed(session.events())) {
      out.line('Nothing to approve yet: ask for a plan first, or leave plan mode with /plan off.')
      return
    }
    const mode = modeAfterPlan(plan.back)
    const next = await setMode(mode)
    plan = undefined
    out.line(style.dim(`plan approved: permission mode is "${mode}"`))
    await turn(arg, next, true)
  }

  const undo = async (app: App): Promise<void> => {
    if (controller !== undefined) {
      out.line('/undo is not available while a turn is running. Interrupt it with Ctrl-C first.')
      return
    }
    if (session === undefined) {
      out.line('Nothing to undo: no session yet.')
      return
    }
    const hadTarget = undoTarget(session.events()) !== undefined
    const result = await app.undo(session)
    if (result === undefined) {
      out.line(
        !app.config.checkpoints.enabled
          ? 'Nothing to undo: checkpoints are turned off (checkpoints.enabled), so no file state was recorded.'
          : hadTarget
            ? 'Nothing was undone: the files of that turn could not be restored (no checkpoint store).'
            : 'Nothing to undo: no turn of this session is left to take back.',
      )
      return
    }
    const { files } = result
    if (files.length === 0) {
      out.line('Undid the last turn: no file differed from how it was before that turn.')
    } else {
      out.line(
        `Undid the last turn: ${files.length} file${files.length === 1 ? '' : 's'} put back.`,
      )
      for (const file of files.slice(0, UNDO_LIST_LIMIT)) {
        out.line(`  ${visible(oneLine(file, 200))}`)
      }
      if (files.length > UNDO_LIST_LIMIT) {
        out.line(
          style.dim(`  … and ${files.length - UNDO_LIST_LIMIT} more (${files.length} in total)`),
        )
      }
    }
    out.line(style.dim('Only files were restored; the conversation is unchanged.'))
  }

  /** The session and turn a `/rewind` or `/fork` argument names; prints why and returns `undefined` when it names none. */
  const turnOf = (
    name: string,
    arg: string,
  ): { current: Session; turns: TurnPoint[]; turn?: TurnPoint } | undefined => {
    if (controller !== undefined) {
      out.line(`${name} is not available while a turn is running. Interrupt it with Ctrl-C first.`)
      return undefined
    }
    if (session === undefined) {
      out.line(`Nothing to ${name.slice(1)}: no session yet.`)
      return undefined
    }
    const turns = turnPoints(session.events())
    if (arg === '') return { current: session, turns }
    const turn = /^\d{1,6}$/.test(arg) ? turns[Number(arg) - 1] : undefined
    if (turn === undefined) {
      out.line(
        turns.length === 0
          ? 'This session has no turn yet.'
          : `No turn "${visible(oneLine(arg, 40))}": this session has turns 1 to ${turns.length}. /rewind lists them.`,
      )
      return undefined
    }
    return { current: session, turns, turn }
  }

  /** Continues in a copy of `source` cut at `turn`; the log of `source` is not touched. */
  const switchToFork = async (source: Session, turn: TurnPoint | undefined): Promise<void> => {
    await switchSession((next) => next.sessions.fork(source.meta.id, turn?.cut))
    if (session === undefined) return
    // A copy cut before its plan was approved is planning again.
    await restorePlan()
    out.line(
      style.dim(
        `session ${session.meta.id} (${messageCount(session)} messages), forked from ${source.meta.id}`,
      ),
    )
    out.line(
      style.dim(`The earlier session is unchanged; /resume ${source.meta.id} returns to it.`),
    )
    if (turn !== undefined) {
      out.line(style.dim(`Turn ${turn.index} began with: ${visible(oneLine(turn.input, 200))}`))
    }
  }

  const fork = async (arg: string): Promise<void> => {
    const picked = turnOf('/fork', arg)
    if (picked === undefined) return
    await switchToFork(picked.current, picked.turn)
    out.line(style.dim('Only the conversation was forked; the files are as they were.'))
  }

  const rewind = async (arg: string, app: App): Promise<void> => {
    const picked = turnOf('/rewind', arg)
    if (picked === undefined) return
    const { current, turns, turn } = picked
    if (turn === undefined) {
      if (turns.length === 0) {
        out.line('Nothing to rewind: this session has no turn yet.')
        return
      }
      for (const each of turns) {
        out.line(
          `  ${each.index}. ${visible(oneLine(splitSkillCommand(splitPlanNote(each.input).text).text, 100))}`,
        )
      }
      out.line(
        style.dim(
          'Go back to before a turn with /rewind <number> (files and conversation) or /fork <number> (conversation only).',
        ),
      )
      return
    }
    const problem = !app.config.checkpoints.enabled
      ? 'checkpoints are turned off (checkpoints.enabled), so no file state was recorded'
      : restoreProblem(current.events(), turn.cut)
    if (problem !== undefined) {
      out.line(`Not rewound: the files cannot be put back, because ${problem}.`)
      out.line(
        `Nothing was changed. /fork ${turn.index} goes back in the conversation only and leaves the files as they are.`,
      )
      return
    }
    const files = new Set<string>()
    let undone = 0
    try {
      for (;;) {
        const target = undoTarget(current.events())
        if (target === undefined || target.seq <= turn.cut) break
        const result = await app.undo(current)
        const next = undoTarget(current.events())
        if (result === undefined || (next !== undefined && next.seq >= target.seq)) {
          throw new HarnessError(
            'rewind_unavailable',
            'the files of a turn could not be restored (no checkpoint store)',
          )
        }
        for (const file of result.files) files.add(file)
        undone += 1
      }
    } catch (error) {
      out.line(
        `Not rewound: the files could not be put back all the way (${undone} turn${undone === 1 ? '' : 's'} undone, as /undo does). The conversation is where it was.`,
      )
      throw error
    }
    await switchToFork(current, turn)
    const sorted = [...files].sort()
    out.line(
      sorted.length === 0
        ? `Rewound to before turn ${turn.index}: no file differed from how it was then.`
        : `Rewound to before turn ${turn.index}: ${sorted.length} file${sorted.length === 1 ? '' : 's'} put back.`,
    )
    for (const file of sorted.slice(0, UNDO_LIST_LIMIT)) {
      out.line(`  ${visible(oneLine(file, 200))}`)
    }
    if (sorted.length > UNDO_LIST_LIMIT) {
      out.line(
        style.dim(`  … and ${sorted.length - UNDO_LIST_LIMIT} more (${sorted.length} in total)`),
      )
    }
  }

  const resume = async (arg: string, app: App): Promise<void> => {
    const recent = (await app.sessions.list(runtime.cwd))
      .filter((meta) => meta.kind !== 'subagent')
      .slice(0, RESUME_LIST_LIMIT)
    if (arg === '') {
      if (recent.length === 0) {
        out.line('No earlier sessions in this directory.')
        return
      }
      recent.forEach((meta, index) => {
        const current = meta.id === session?.meta.id ? ' (current)' : ''
        out.line(`  ${index + 1}. ${meta.id}  ${meta.createdAt}${current}`)
      })
      out.line(style.dim('Resume one with /resume <number or id>.'))
      return
    }
    const byNumber = /^\d{1,2}$/.test(arg) ? recent[Number(arg) - 1] : undefined
    const id = byNumber?.id ?? arg
    await switchSession((next) => next.sessions.open(id))
    if (session !== undefined) announceSession(session)
    await restorePlan()
  }

  const showStatus = (app: App): void => {
    out.line(`  model    ${oneLine(app.llm.model, 100)}`)
    out.line(`  cwd      ${runtime.cwd}`)
    out.line(
      `  mode     ${app.config.permissions.mode}${plan === undefined ? '' : ` (plan mode; /go switches to ${modeAfterPlan(plan.back)})`}`,
    )
    out.line(`  sandbox  ${sandboxSummary(app, status)}`)
    const jobs = jobsSummary(app.background())
    if (jobs !== undefined) out.line(`  jobs     ${jobs}`)
    if (session === undefined) {
      out.line('  session  none yet (starts with your first message)')
      return
    }
    out.line(`  session  ${session.meta.id} (${messageCount(session)} messages)`)
    const usages = usageEvents(session)
    if (usages.length === 0) return
    const window = app.llm.contextWindow
    const last = contextUsage(usages)
    const lastSeen = last?.seq ?? 0
    const compactedSince = session
      .events()
      .some((event) => event.type === 'compaction' && event.seq > lastSeen)
    if (compactedSince) {
      out.line('  context  compacted; measured again on the next request')
    } else if (last !== undefined) {
      const percent = window > 0 ? ` (${Math.round((last.usage.inputTokens / window) * 100)}%)` : ''
      out.line(`  context  ${last.usage.inputTokens} of ${window} tokens${percent}`)
    }
    const { pricing } = app.config
    const summary = summarizeUsage(usages, pricing, app.llm.model)
    out.line(`  tokens   ${formatUsage(summary.total)} this session${usageDetail(summary)}`)
    const cost = summary.cost === undefined ? undefined : formatCost(summary.cost, pricing)
    if (cost !== undefined) {
      const others = summary.otherModels.map((model) => oneLine(model, 60)).join(', ')
      const reasons: string[] = []
      if (others !== '') {
        reasons.push(`priced at the configured rates, part of the usage is from ${others}`)
      }
      if (summary.cacheWriteUnpriced) {
        reasons.push(
          'cache writes have no price (pricing.cacheWriteInputPerMillion) and count at the input price',
        )
      }
      out.line(
        `  cost     ${cost}${reasons.length === 0 ? '' : ` (approximate: ${reasons.join('; ')})`}`,
      )
    }
  }

  /** Returns true when the command asks to exit. */
  const command = async (name: string, arg: string, app: App): Promise<boolean> => {
    switch (name) {
      case '/exit':
      case '/quit':
        return true
      case '/help':
        for (const line of COMMANDS_HELP) out.line(`  ${line}`)
        // Names and descriptions of project skills are repository content: nothing of theirs controls the terminal.
        for (const line of skillHelpLines(await app.skills())) out.line(`  ${visible(line)}`)
        return false
      case '/status':
        showStatus(app)
        return false
      case '/todos': {
        const state = session === undefined ? undefined : currentTodos(session.events())
        if (state === undefined) out.line('No todo list in this session yet.')
        else for (const line of todoLines(state.todos, style)) out.line(line)
        return false
      }
      case '/new':
        await switchSession(async () => undefined)
        out.line(style.dim('new session: starts with your next message'))
        return false
      case '/resume':
        await resume(arg, app)
        return false
      case '/undo':
        await undo(app)
        return false
      case '/plan':
        await planCommand(arg)
        return false
      case '/go':
        await go(arg)
        return false
      case '/rewind':
        await rewind(arg, app)
        return false
      case '/fork':
        await fork(arg)
        return false
      case '/mcp':
        if (app.mcpStatus().some((server) => server.state !== 'disabled')) {
          out.line(style.dim('  connecting to MCP servers…'))
          await app.reconnectMcp()
        }
        for (const line of mcpStatusLines(app, style)) out.line(line)
        return false
      case '/lsp': {
        const [verb, name, ...rest] = arg.split(/\s+/).filter((word) => word !== '')
        if (verb !== undefined && (verb !== 'restart' || rest.length > 0)) {
          out.line('Usage: /lsp, /lsp restart [name]')
          return false
        }
        if (verb === 'restart') {
          if (name !== undefined && !app.lspStatus().some((server) => server.name === name)) {
            out.line(`No language server ${visible(oneLine(name, 60))}; /lsp lists them.`)
            return false
          }
          out.line(style.dim('  restarting language servers…'))
          await app.restartLsp(name)
        }
        for (const line of lspStatusLines(app, style)) out.line(line)
        return false
      }
      case '/jobs':
        await jobsCommand(arg, app, style, (text) => out.line(text))
        return false
      case '/memory':
        await memoryCommand(arg, {
          store: app.memory,
          // Notes may have been written by the model: no control sequence of theirs reaches the terminal.
          line: (text) => out.line(sanitize(text)),
          confirm: async (question) => {
            const reply = await reader.next(style.bold(question))
            return ['y', 'yes'].includes(reply?.trim().toLowerCase() ?? '')
          },
          env: runtime.env,
          terminal,
        })
        return false
      case '/export':
        exportCommand(arg, app, session, (text) => out.line(visible(text)))
        return false
      case '/worktrees':
        await worktreesCommand(arg, app.worktrees, (text) => out.line(text))
        return false
      case '/compact': {
        const current = session
        if (current === undefined) {
          out.line('Nothing to compact: no session yet.')
          return false
        }
        await busy(async (signal) => {
          const compacted = await app.compact(current, signal)
          out.line(compacted ? style.dim('(context compacted)') : 'Nothing to compact yet.')
        })
        return false
      }
      default:
        out.line(`Unknown command ${name}. Type /help for the list.`)
        return false
    }
  }

  /** Runs skill `name` as a turn. A skill that cannot be read whole starts no turn. */
  const runSkill = async (skill: Skill, arg: string, app: App): Promise<void> => {
    const expanded = await app.expandSkill(skill.name, arg)
    out.line(
      style.dim(
        visible(
          `(skill ${skill.name}: ${expanded.skill.scope} skill, instructions from ${expanded.skill.path})`,
        ),
      ),
    )
    await turn(expanded.input, app)
  }

  try {
    app = await open()
    status = await probeSandbox(app)
    printBanner(out, style, { app, cwd: runtime.cwd, version: runtime.version, status })
    session = await sessionFromOptions(app, runtime)
    if (session !== undefined) announceSession(session)
    await restorePlan()
    out.line(style.dim('Type a message, or /help for commands.'))

    for (;;) {
      const line = await reader.next(style.bold('> '))
      if (line === null) break
      exitArmed = false
      const input = line.trim()
      if (input === '') continue

      const slash = parseSlash(input)
      if (slash === undefined) {
        await turn(input, app)
        continue
      }
      try {
        // A built-in always wins: no skill can take the place of /exit or /undo.
        const skill = BUILTIN_COMMANDS.has(slash.name)
          ? undefined
          : (await app.skills()).find((each) => each.name === slash.name)
        if (skill !== undefined) await runSkill(skill, slash.arg, app)
        else if (!slash.builtinShape) await turn(input, app)
        else if (await command(`/${slash.name}`, slash.arg, app)) break
      } catch (error) {
        out.line(style.red(`error: ${describeError(error, session)}`))
      }
    }
    out.freshLine()
    return interruptedExit ? EXIT_INTERRUPTED : EXIT_OK
  } finally {
    unsubscribe()
    reader.close()
    await closeQuietly('the session', session?.close.bind(session), warn)
    await closeQuietly('the app', app?.close.bind(app), warn)
  }
}
