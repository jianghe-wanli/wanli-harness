import type { App } from '../app.ts'
import { errorMessage } from '../core/errors.ts'
import type { AgentEvent, Session, TurnEndReason } from '../core/types.ts'
import { createHeadlessApprover } from './approval.ts'
import { UsageError } from './args.ts'
import { Printer } from './printer.ts'
import { createRenderer } from './render.ts'
import { openApp, sessionFromOptions, type Runtime } from './runtime.ts'
import { closeQuietly, printBanner, probeSandbox } from './startup.ts'
import { lastSeq, summarizeUsage, usageEvents, usageText } from './usage.ts'
import { colorEnabled, createStyle, sanitize } from './style.ts'

export const EXIT_OK = 0
export const EXIT_ERROR = 1
export const EXIT_USAGE = 2
export const EXIT_INTERRUPTED = 130

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Only a turn the model finished on its own counts as success. */
function exitCodeFor(reason: TurnEndReason): number {
  if (reason === 'done') return EXIT_OK
  return reason === 'aborted' ? EXIT_INTERRUPTED : EXIT_ERROR
}

export async function runHeadless(runtime: Runtime): Promise<number> {
  const { options, stdin, stdout } = runtime
  const err = new Printer(runtime.stderr)
  const style = createStyle(colorEnabled(runtime.stderr, runtime.env))

  let prompt = options.prompt
  if (prompt === undefined) {
    if (stdin.isTTY === true) {
      throw new UsageError('-p needs a prompt: pass it as an argument or pipe it on stdin')
    }
    prompt = await readAll(stdin)
  }
  if (prompt.trim() === '') throw new UsageError('the prompt is empty')

  const controller = new AbortController()
  const unsubscribe = runtime.onInterrupt(() => controller.abort())
  let app: App | undefined
  let session: Session | undefined
  try {
    app = await openApp(runtime, createHeadlessApprover())
    const status = await probeSandbox(app)
    printBanner(err, style, { app, cwd: runtime.cwd, version: runtime.version, status })

    session = (await sessionFromOptions(app, runtime)) ?? (await app.newSession())
    err.line(style.dim(`  session  ${session.meta.id}`))
    if (controller.signal.aborted) return EXIT_INTERRUPTED

    const render = createRenderer({ out: err, style, showText: false, transient: false })
    const onEvent = (event: AgentEvent): void => {
      if (options.json) stdout.write(`${JSON.stringify(event)}\n`)
      render(event)
    }
    const before = lastSeq(session)
    const { pricing } = app.config
    const model = app.llm.model
    /** The closing summary goes to stderr, so stdout stays the answer (or one event per line). */
    const summary = (current: Session, steps?: number): void => {
      const used = usageEvents(current, before)
      if (used.length === 0 && steps === undefined) return
      const text = usageText(summarizeUsage(used, pricing, model), pricing)
      err.line(style.dim(`tokens ${text}${steps === undefined ? '' : ` · ${steps} step(s)`}`))
    }
    let result
    try {
      result = await app.run(session, prompt, { signal: controller.signal, onEvent })
    } catch (error) {
      summary(session)
      throw error
    }
    summary(session, result.steps)

    if (!options.json && result.text !== '') {
      const text = stdout.isTTY === true ? sanitize(result.text) : result.text
      stdout.write(text.endsWith('\n') ? text : `${text}\n`)
    }
    return exitCodeFor(result.reason)
  } catch (error) {
    if (!controller.signal.aborted) throw error
    err.line(style.yellow(`[interrupted] ${errorMessage(error)}`))
    return EXIT_INTERRUPTED
  } finally {
    unsubscribe()
    const report = (warning: string): void => err.line(style.yellow(`! ${warning}`))
    await closeQuietly('the session', session?.close.bind(session), report)
    await closeQuietly('the app', app?.close.bind(app), report)
  }
}
