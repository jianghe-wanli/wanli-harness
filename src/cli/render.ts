import { todosOfCall } from '../app.ts'
import type { AgentEvent, ToolCall, ToolResult, TurnEndReason } from '../core/types.ts'
import { summarizeRequest } from './approval.ts'
import { diagnosticsLines, diagnosticsNote } from './lsp.ts'
import { createMarkdownStream } from './markdown.ts'
import type { Printer } from './printer.ts'
import { formatDuration, oneLine, sanitize, type Style } from './style.ts'
import { todoLines } from './todos.ts'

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
  if (!failed) return `${head} ${time}${diagnosticsNote(result, style)}`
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
  /** The call of this turn with that id, if it started. */
  call(id: string): ToolCall | undefined
  reset(): void
} {
  let running: ToolCall | undefined
  const calls = new Map<string, ToolCall>()
  return {
    observe(event) {
      if (event.type === 'tool_start') calls.set(event.call.id, event.call)
      else if (event.type === 'subagent') running = event.call
      else if (event.type === 'tool_end' && event.call.id === running?.id) running = undefined
      else if (event.type === 'turn_end') running = undefined
    },
    current: () => running,
    call: (id) => calls.get(id),
    reset() {
      running = undefined
      calls.clear()
    },
  }
}

export interface Renderer {
  (event: AgentEvent): void
  /** Flushes any buffered Markdown or open reasoning block (e.g., on mid-stream abort/error). */
  flush(): void
}

/** Turns loop events into terminal output. */
export function createRenderer(options: RendererOptions): Renderer {
  const { out, style, showText, transient } = options
  const rich = style.enabled
  const md = rich ? createMarkdownStream((text) => out.write(text), style) : undefined
  let streamed = false
  let reasoning = false
  let reasoningAtLineStart = true
  let skipLeadingTextNewlines = false
  let placeholder = false
  /** Model requests seen per call that runs a subagent. */
  const subagentSteps = new Map<string, number>()
  /** The top-level call whose header was drawn last. */
  let drawn: string | undefined

  const clearPlaceholder = (): void => {
    if (!placeholder) return
    placeholder = false
    // An approval prompt in between has already moved off the placeholder line.
    if (out.atLineStart) return
    out.write('\r\u001b[2K')
    out.atLineStart = true
  }

  const flushText = (): void => {
    md?.flush()
  }

  const endReasoning = (withGap = false): void => {
    if (!reasoning) return
    reasoning = false
    if (!rich) {
      out.freshLine()
      return
    }
    if (!reasoningAtLineStart) out.write('\n')
    out.line(style.dim('└─'))
    reasoningAtLineStart = true
    if (withGap) {
      out.write('\n')
      skipLeadingTextNewlines = true
    }
  }

  const writeReasoning = (text: string): void => {
    if (!rich) {
      reasoning = true
      out.write(style.dim(text))
      return
    }
    let body = text
    if (!reasoning) {
      if (body.replace(/\n/g, '') === '') return
      flushText()
      body = body.replace(/^\n+/, '')
      reasoning = true
      reasoningAtLineStart = true
      out.line(style.dim('┌─ thinking'))
    }
    const lines = body.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const segment = lines[i] ?? ''
      if (segment !== '') {
        if (reasoningAtLineStart) {
          out.write(style.dim('│ '))
          reasoningAtLineStart = false
        }
        out.write(style.dim(segment))
      }
      if (i < lines.length - 1) {
        if (reasoningAtLineStart) out.write(style.dim('│'))
        out.write('\n')
        reasoningAtLineStart = true
      }
    }
  }

  const writeText = (text: string): void => {
    if (!rich || md === undefined) {
      endReasoning()
      streamed = true
      out.write(text)
      return
    }
    let body = text
    if (reasoning) {
      if (body.replace(/\n/g, '') === '') return
      endReasoning(true)
    }
    if (skipLeadingTextNewlines) {
      body = body.replace(/^\n+/, '')
      if (body === '') return
      skipLeadingTextNewlines = false
    }
    streamed = true
    md.push(body)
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
    const header = (): void => {
      clearPlaceholder()
      endReasoning()
      flushText()
      out.line(`${'  '.repeat(depth - 1)}${style.cyan('▸')} ${style.bold(taskLabel(call))}`)
      if (depth === 1) drawn = call.id
    }
    if (!subagentSteps.has(key)) {
      subagentSteps.set(key, 0)
      header()
    }
    // Subagents that run at the same time take turns: say again whose lines follow.
    const line = (text: string): void => {
      if (depth === 1 && drawn !== call.id) header()
      out.line(text)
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
        line(`${pad}${toolLine(event.call, event.result, event.durationMs, style)}`)
        return
      case 'permission': {
        const denied = permissionLine(event)
        if (denied !== undefined) line(`${pad}${denied}`)
        return
      }
      case 'compaction':
        line(`${pad}${style.dim('(subagent context compacted)')}`)
        return
      case 'turn_end': {
        const steps = subagentSteps.get(key) ?? 0
        const how = event.reason === 'done' ? 'finished' : SUBAGENT_STOP_NOTES[event.reason]
        const text = `subagent ${how} · ${steps} step(s)`
        line(`${pad}${event.reason === 'done' ? style.dim(text) : style.yellow(text)}`)
        return
      }
      case 'subagent':
        nested(event.call, event.event, depth + 1)
        return
    }
  }

  const draw = ((event: AgentEvent): void => {
    switch (event.type) {
      case 'reasoning_delta': {
        if (!showText) return
        const text = sanitize(event.text)
        if (text === '') return
        writeReasoning(text)
        return
      }
      case 'text_delta': {
        if (!showText) return
        const text = sanitize(event.text)
        if (text === '') return
        writeText(text)
        return
      }
      case 'assistant_message': {
        if (showText) {
          // A provider that did not stream still has to be shown.
          if (!streamed && event.message.content !== '') {
            const text = sanitize(event.message.content)
            if (text !== '') writeText(text)
          }
          endReasoning()
          flushText()
          out.freshLine()
          skipLeadingTextNewlines = false
        }
        streamed = false
        return
      }
      case 'tool_start': {
        if (showText) {
          endReasoning()
          flushText()
        }
        if (!transient) return
        out.freshLine()
        const argument = keyArgument(event.call)
        out.write(style.dim(`… ${oneLine(event.call.name, 40)} ${argument}`.trimEnd()))
        placeholder = true
        return
      }
      case 'tool_end':
        clearPlaceholder()
        if (showText) {
          endReasoning()
          flushText()
        }
        subagentSteps.delete(`1:${event.call.id}`)
        out.line(toolLine(event.call, event.result, event.durationMs, style))
        for (const line of diagnosticsLines(event.result, style)) out.line(line)
        if (showText && event.result.isError !== true) {
          const todos = todosOfCall(event.call)
          if (todos !== undefined) for (const line of todoLines(todos, style)) out.line(line)
        }
        return
      case 'permission': {
        clearPlaceholder()
        const line = permissionLine(event)
        if (line !== undefined) {
          if (showText) {
            endReasoning()
            flushText()
          }
          out.line(line)
        }
        return
      }
      case 'compaction':
        if (showText) {
          endReasoning()
          flushText()
        }
        out.line(style.dim('(context compacted)'))
        return
      case 'turn_end': {
        if (showText) {
          endReasoning()
          if (md !== undefined) {
            md.flush()
            out.freshLine()
          }
          skipLeadingTextNewlines = false
        }
        streamed = false
        const note = stopNote(event.reason)
        if (note !== undefined) out.line(style.yellow(`[${note}]`))
        return
      }
      case 'subagent':
        nested(event.call, event.event, 1)
        return
    }
  }) as Renderer

  draw.flush = (): void => {
    if (showText) {
      endReasoning()
      flushText()
      out.freshLine()
    }
    skipLeadingTextNewlines = false
    streamed = false
  }

  return draw
}
