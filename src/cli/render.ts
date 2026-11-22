import type { AgentEvent, ToolCall, ToolResult, TurnEndReason } from '../core/types.ts'
import { summarizeRequest } from './approval.ts'
import type { Printer } from './printer.ts'
import { formatDuration, oneLine, sanitize, type Style } from './style.ts'

const ARGUMENT_MAX_CHARS = 100

/** The argument that best identifies a call: the command, pattern or path. */
export function keyArgument(call: ToolCall): string {
  let decoded: unknown
  try {
    decoded = JSON.parse(call.arguments)
  } catch {
    return oneLine(call.arguments, ARGUMENT_MAX_CHARS)
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return ''
  const args = decoded as Record<string, unknown>
  const text = (key: string): string | undefined => {
    const value = args[key]
    return typeof value === 'string' && value !== '' ? value : undefined
  }
  const path = text('path') ?? text('file_path')
  const pattern = text('pattern')
  const chosen =
    text('command') ??
    (pattern !== undefined && path !== undefined ? `${pattern} in ${path}` : (pattern ?? path)) ??
    Object.values(args).find((value): value is string => typeof value === 'string' && value !== '')
  return chosen === undefined ? '' : oneLine(chosen, ARGUMENT_MAX_CHARS)
}

/** One line per finished tool call: name, key argument, duration, error. */
export function toolLine(
  call: ToolCall,
  result: ToolResult,
  durationMs: number,
  style: Style,
): string {
  const failed = result.isError === true
  const mark = failed ? style.red('✗') : style.green('✓')
  const argument = keyArgument(call)
  const head = `${mark} ${style.bold(oneLine(call.name, 40))}${argument === '' ? '' : ` ${argument}`}`
  const time = style.dim(`(${formatDuration(durationMs)})`)
  if (!failed) return `${head} ${time}`
  return `${head} ${time} ${style.red(`error: ${oneLine(result.content, 160)}`)}`
}

const STOP_NOTES: Record<Exclude<TurnEndReason, 'done'>, string> = {
  length: 'stopped: the model hit its output limit',
  max_steps: 'stopped: step limit reached (limits.maxSteps)',
  token_budget: 'stopped: token budget reached (limits.maxTurnTokens)',
  aborted: 'interrupted',
  empty: 'stopped: the model returned neither an answer nor a tool call',
}

export function stopNote(reason: TurnEndReason): string | undefined {
  return reason === 'done' ? undefined : STOP_NOTES[reason]
}

export interface RendererOptions {
  out: Printer
  style: Style
  /** Stream assistant text and reasoning. Off for headless progress on stderr. */
  showText: boolean
  /** Show a placeholder for the running tool and erase it when the call ends. */
  transient: boolean
}

/** Turns loop events into terminal output. */
export function createRenderer(options: RendererOptions): (event: AgentEvent) => void {
  const { out, style, showText, transient } = options
  let streamed = false
  let reasoning = false
  let placeholder = false

  const clearPlaceholder = (): void => {
    if (!placeholder) return
    placeholder = false
    // An approval prompt in between has already moved off the placeholder line.
    if (out.atLineStart) return
    out.write('\r\u001b[2K')
    out.atLineStart = true
  }

  const endReasoning = (): void => {
    if (!reasoning) return
    reasoning = false
    out.freshLine()
  }

  return (event) => {
    switch (event.type) {
      case 'reasoning_delta': {
        if (!showText) return
        const text = sanitize(event.text)
        if (text === '') return
        reasoning = true
        out.write(style.dim(text))
        return
      }
      case 'text_delta': {
        if (!showText) return
        endReasoning()
        const text = sanitize(event.text)
        if (text === '') return
        streamed = true
        out.write(text)
        return
      }
      case 'assistant_message': {
        if (showText) {
          endReasoning()
          // A provider that did not stream still has to be shown.
          if (!streamed && event.message.content !== '') out.write(sanitize(event.message.content))
          out.freshLine()
        }
        streamed = false
        return
      }
      case 'tool_start': {
        if (!transient) return
        out.freshLine()
        const argument = keyArgument(event.call)
        out.write(style.dim(`… ${oneLine(event.call.name, 40)} ${argument}`.trimEnd()))
        placeholder = true
        return
      }
      case 'tool_end':
        clearPlaceholder()
        out.line(toolLine(event.call, event.result, event.durationMs, style))
        return
      case 'permission': {
        clearPlaceholder()
        const what = summarizeRequest(event.request)
        if (event.answer === undefined) {
          out.line(style.red(`denied: ${what} — ${oneLine(event.verdict.reason, 200)}`))
        } else if (!showText && event.answer.decision === 'deny') {
          out.line(
            style.red(
              `denied (headless, nobody to ask): ${what} — ${oneLine(event.verdict.reason, 200)}`,
            ),
          )
        }
        return
      }
      case 'compaction':
        out.line(style.dim('(context compacted)'))
        return
      case 'turn_end': {
        const note = stopNote(event.reason)
        if (note !== undefined) out.line(style.yellow(`[${note}]`))
        return
      }
    }
  }
}
