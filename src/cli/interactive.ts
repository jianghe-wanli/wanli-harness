import type { App } from '../app.ts'
import { errorMessage } from '../core/errors.ts'
import type { Session, SessionEvent, Usage } from '../core/types.ts'
import { addUsage, emptyUsage } from '../core/tokens.ts'
import { createInteractiveApprover } from './approval.ts'
import { EXIT_INTERRUPTED, EXIT_OK } from './headless.ts'
import { LineReader } from './lines.ts'
import { Printer } from './printer.ts'
import { createRenderer } from './render.ts'
import { formatUsage, messageCount, openApp, sessionFromOptions, type Runtime } from './runtime.ts'
import { printBanner, probeSandbox, sandboxSummary, type SandboxReport } from './startup.ts'
import { colorEnabled, createStyle, oneLine } from './style.ts'

const COMMANDS_HELP = [
  '/help          show this help',
  '/new           start a new session (forgets "this session" approvals)',
  '/resume [id]   list earlier sessions of this directory, or resume one by number or id',
  '/compact       summarise older history now to free context',
  '/status        model, directory, permission mode, sandbox, session and token use',
  '/exit          quit (also Ctrl-D, or Ctrl-C twice when idle)',
  'Ctrl-C         interrupt the running turn',
]

const RESUME_LIST_LIMIT = 10

function usageEvents(session: Session): Array<Extract<SessionEvent, { type: 'usage' }>> {
  return session
    .events()
    .filter((event): event is Extract<SessionEvent, { type: 'usage' }> => event.type === 'usage')
}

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

  const reader = new LineReader({
    input: runtime.stdin,
    output: runtime.stdout,
    printer: out,
    terminal,
    onInterrupt: interrupt,
  })
  const unsubscribe = runtime.onInterrupt(interrupt)
  const approver = createInteractiveApprover({ reader, out, style })

  let app: App
  let status: SandboxReport
  let session: Session | undefined

  const announceSession = (resumed: Session): void => {
    out.line(style.dim(`resumed session ${resumed.meta.id} (${messageCount(resumed)} messages)`))
    if (resumed.meta.cwd !== runtime.cwd) {
      out.line(
        style.yellow(
          `! this session was created in ${resumed.meta.cwd}; its tools keep running there`,
        ),
      )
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
      else out.line(style.red(`error: ${oneLine(errorMessage(error), 600)}`))
    } finally {
      controller = undefined
    }
  }

  const turn = (input: string): Promise<void> =>
    busy(async (signal) => {
      session ??= await app.newSession()
      if (signal.aborted) throw new Error('interrupted')
      const render = createRenderer({ out, style, showText: true, transient: style.enabled })
      const result = await app.run(session, input, { signal, onEvent: render })
      out.line(style.dim(`${formatUsage(result.usage)} · ${result.steps} step(s)`))
    })

  // A new App gives the next session a clean permission engine, so "always
  // allow this session" answers do not leak from one session into another.
  const switchSession = async (
    pick: (next: App) => Promise<Session | undefined>,
  ): Promise<void> => {
    const next = await openApp(runtime, approver)
    const picked = await pick(next)
    app = next
    session = picked
    status = await probeSandbox(app)
  }

  const resume = async (arg: string): Promise<void> => {
    const recent = (await app.sessions.list(runtime.cwd)).slice(0, RESUME_LIST_LIMIT)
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
  }

  const showStatus = (): void => {
    out.line(`  model    ${oneLine(app.llm.model, 100)}`)
    out.line(`  cwd      ${runtime.cwd}`)
    out.line(`  mode     ${app.config.permissions.mode}`)
    out.line(`  sandbox  ${sandboxSummary(app, status)}`)
    if (session === undefined) {
      out.line('  session  none yet (starts with your first message)')
      return
    }
    out.line(`  session  ${session.meta.id} (${messageCount(session)} messages)`)
    const usages = usageEvents(session)
    const last = usages.at(-1)
    if (last === undefined) return
    const window = app.llm.contextWindow
    const compactedSince = session
      .events()
      .some((event) => event.type === 'compaction' && event.seq > last.seq)
    if (compactedSince) {
      out.line('  context  compacted; measured again on the next request')
    } else {
      const percent = window > 0 ? ` (${Math.round((last.usage.inputTokens / window) * 100)}%)` : ''
      out.line(`  context  ${last.usage.inputTokens} of ${window} tokens${percent}`)
    }
    const total = usages.reduce<Usage>((sum, event) => addUsage(sum, event.usage), emptyUsage())
    out.line(`  tokens   ${formatUsage(total)} this session`)
  }

  /** Returns true when the command asks to exit. */
  const command = async (name: string, arg: string): Promise<boolean> => {
    switch (name) {
      case '/exit':
      case '/quit':
        return true
      case '/help':
        for (const line of COMMANDS_HELP) out.line(`  ${line}`)
        return false
      case '/status':
        showStatus()
        return false
      case '/new':
        await switchSession(async () => undefined)
        out.line(style.dim('new session: starts with your next message'))
        return false
      case '/resume':
        await resume(arg)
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

  try {
    app = await openApp(runtime, approver)
    status = await probeSandbox(app)
    printBanner(out, style, { app, cwd: runtime.cwd, version: runtime.version, status })
    session = await sessionFromOptions(app, runtime)
    if (session !== undefined) announceSession(session)
    out.line(style.dim('Type a message, or /help for commands.'))

    for (;;) {
      const line = await reader.next(style.bold('> '))
      if (line === null) break
      exitArmed = false
      const input = line.trim()
      if (input === '') continue

      const match = /^(\/[a-z]+)(?:\s+(.*))?$/.exec(input)
      if (match === null) {
        await turn(input)
        continue
      }
      try {
        if (await command(match[1] as string, (match[2] ?? '').trim())) break
      } catch (error) {
        out.line(style.red(`error: ${oneLine(errorMessage(error), 600)}`))
      }
    }
    out.freshLine()
    return interruptedExit ? EXIT_INTERRUPTED : EXIT_OK
  } finally {
    unsubscribe()
    reader.close()
  }
}
