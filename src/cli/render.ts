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

const SUBAGENT_STOP_NOTES: Record<Exclude<TurnEndReason, 'done'>, string> = {
  length: 'stopped at the output limit',
  max_steps: 'stopped at its step limit',
  token_budget: 'stopped at its token budget',
  aborted: 'interrupted',
  empty: 'stopped without an answer',
}

/** Nesting deeper than this is not drawn; subagents cannot start subagents. */
const MAX_DEPTH = 4

/** What to call a `task` call in front of the user: its description. */
export function taskLabel(call: ToolCall): string {
  const argument = keyArgument(call)
  const name = oneLine(call.name, 40)
  return argument === '' ? name : `${name}: ${argument}`
}

/**
 * Follows the events of a turn to tell whether a subagent is running: the
 * tool's own approval requests come before it executes, so once a nested event
 * arrived for the running call, whoever asks next is the subagent.
 */
export function createSubagentTracker(): {
  observe(event: AgentEvent): void
  /** The call whose subagent is running, if any. */
  current(): ToolCall | undefined
  reset(): void
} {
  let running: ToolCall | undefined
  return {
    observe(event) {
      if (event.type === 'subagent') running = event.call
      else if (event.type === 'tool_end' && event.call.id === running?.id) running = undefined
      else if (event.type === 'turn_end') running = undefined
    },
    current: () => running,
    reset() {
      running = undefined
    },
  }
}

/** Turns loop events into terminal output. */
export function createRenderer(options: RendererOptions): (event: AgentEvent) => void {
  const { out, style, showText, transient } = options
  let streamed = false
  let reasoning = false
  let placeholder = false
  /** Model requests seen per call that runs a subagent. */
  const subagentSteps = new Map<string, number>()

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

  const permissionLine = (
    event: Extract<AgentEvent, { type: 'permission' }>,
  ): string | undefined => {
    const what = summarizeRequest(event.request)
    const reason = oneLine(event.verdict.reason, 200)
    if (event.answer === undefined) return style.red(`denied: ${what} — ${reason}`)
    if (!showText && event.answer.decision === 'deny') {
      return style.red(`denied (headless, nobody to ask): ${what} — ${reason}`)
    }
    return undefined
  }

  /** Events of the agent nested in `call`, drawn below it: no text, one line per tool call. */
  const nested = (call: ToolCall, event: AgentEvent, depth: number): void => {
    if (depth > MAX_DEPTH) return
    const pad = '  '.repeat(depth)
    // Ids are only unique within one conversation: a child call may reuse the id of its task call.
    const key = `${depth}:${call.id}`
    if (!subagentSteps.has(key)) {
      subagentSteps.set(key, 0)
      clearPlaceholder()
      endReasoning()
      out.line(`${'  '.repeat(depth - 1)}${style.cyan('▸')} ${style.bold(taskLabel(call))}`)
    }
    switch (event.type) {
      case 'text_delta':
      case 'reasoning_delta':
      case 'tool_start':
        return
      case 'assistant_message':
        subagentSteps.set(key, (subagentSteps.get(key) ?? 0) + 1)
        return
      case 'tool_end':
        subagentSteps.delete(`${depth + 1}:${event.call.id}`)
        out.line(`${pad}${toolLine(event.call, event.result, event.durationMs, style)}`)
        return
      case 'permission': {
        const line = permissionLine(event)
        if (line !== undefined) out.line(`${pad}${line}`)
        return
      }
      case 'compaction':
        out.line(`${pad}${style.dim('(subagent context compacted)')}`)
        return
      case 'turn_end': {
        const steps = subagentSteps.get(key) ?? 0
        const how = event.reason === 'done' ? 'finished' : SUBAGENT_STOP_NOTES[event.reason]
        const text = `subagent ${how} · ${steps} step(s)`
        out.line(`${pad}${event.reason === 'done' ? style.dim(text) : style.yellow(text)}`)
        return
      }
      case 'subagent':
        nested(event.call, event.event, depth + 1)
        return
    }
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
        subagentSteps.delete(`1:${event.call.id}`)
        out.line(toolLine(event.call, event.result, event.durationMs, style))
        return
      case 'permission': {
        clearPlaceholder()
        const line = permissionLine(event)
        if (line !== undefined) out.line(line)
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
      case 'subagent':
        nested(event.call, event.event, 1)
        return
    }
  }
}
