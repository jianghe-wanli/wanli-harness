import type {
  ApprovalAnswer,
  ApprovalOrigin,
  Approver,
  PermissionRequest,
  PermissionVerdict,
} from '../core/types.ts'
import type { LineReader } from './lines.ts'
import type { Printer } from './printer.ts'
import { mcpArgumentLines } from './mcp.ts'
import { oneLine, sanitize, visible, type Style } from './style.ts'

const PREVIEW_MAX_LINES = 60
const PREVIEW_MAX_LINE_CHARS = 240

/** One-line description of what a request wants to do. */
export function summarizeRequest(request: PermissionRequest): string {
  if (request.kind === 'exec') {
    return `run ${request.background === true ? 'in the background ' : ''}${oneLine(request.command, 160)}`
  }
  if (request.kind === 'mcp') {
    return `call ${visible(oneLine(`${request.server}/${request.name}`, 160))}`
  }
  if (request.kind === 'fetch') return `fetch ${visible(oneLine(request.url, 160))}`
  return `${request.kind} ${oneLine(request.path, 160)}`
}

const COMMAND_MAX_LINES = 50

function previewLines(preview: string, style: Style): string[] {
  const all = sanitize(preview).replace(/\n$/, '').split('\n')
  const shown = all.slice(0, PREVIEW_MAX_LINES).map((raw) => {
    const line =
      raw.length > PREVIEW_MAX_LINE_CHARS ? `${raw.slice(0, PREVIEW_MAX_LINE_CHARS)}…` : raw
    if (line.startsWith('@@')) return style.cyan(line)
    if (line.startsWith('+')) return style.green(line)
    if (line.startsWith('-')) return style.red(line)
    return line
  })
  if (all.length > PREVIEW_MAX_LINES) {
    shown.push(style.dim(`… ${all.length - PREVIEW_MAX_LINES} more preview lines not shown`))
  }
  return shown.map((line) => `  │ ${line}`)
}

export interface DescribeOptions {
  /** Set when a subagent asks: names the `task` call it runs in. */
  origin?: string
  /** Terminal width, to keep long argument lines inside the gutter. */
  columns?: number
}

/** Everything the user needs to judge a request, as display lines. */
export function describeRequest(
  request: PermissionRequest,
  verdict: PermissionVerdict,
  style: Style,
  options: DescribeOptions = {},
): string[] {
  const lines: string[] = []
  const tool = oneLine(request.tool, 40)
  if (options.origin !== undefined) {
    lines.push(style.cyan(`Asked by a subagent (${options.origin}), not by the main agent:`))
  }
  if (request.kind === 'exec') {
    lines.push(
      request.background === true
        ? `${style.yellow('Permission required')} — ${tool} wants to start a command in the background (it keeps running until it is stopped or the session ends):`
        : `${style.yellow('Permission required')} — ${tool} wants to run a command:`,
    )
    const all = sanitize(request.command).split('\n')
    for (const line of all.slice(0, COMMAND_MAX_LINES)) {
      lines.push(`  $ ${style.bold(line)}`)
    }
    if (all.length > COMMAND_MAX_LINES) {
      lines.push(
        style.yellow(
          `  ! ${all.length - COMMAND_MAX_LINES} more command lines are NOT shown; allowing runs the whole command`,
        ),
      )
    }
    lines.push(`  in ${oneLine(request.cwd, 200)}`)
  } else if (request.kind === 'mcp') {
    lines.push(
      `${style.yellow('Permission required')} — ${visible(oneLine(request.tool, 120))} wants to call a tool of an MCP server:`,
    )
    lines.push(`  server     ${style.bold(visible(oneLine(request.server, 100)))}`)
    lines.push(`  tool       ${style.bold(visible(oneLine(request.name, 100)))}`)
    lines.push('  arguments')
    lines.push(...mcpArgumentLines(request.arguments, style, options.columns))
  } else if (request.kind === 'fetch') {
    lines.push(`${style.yellow('Permission required')} — ${tool} wants to fetch a web page:`)
    lines.push(`  host  ${style.bold(visible(oneLine(request.host, 200)))}`)
    lines.push(`  url   ${visible(oneLine(request.url, 2000))}`)
    lines.push(
      style.dim(
        '  The whole URL is sent to that host. "Always allow" covers every page of the host.',
      ),
    )
  } else {
    const verb = request.kind === 'write' ? 'write' : 'read'
    lines.push(
      `${style.yellow('Permission required')} — ${tool} wants to ${verb} ${style.bold(oneLine(request.path, 300))}`,
    )
    if (request.kind === 'write' && request.preview !== undefined && request.preview !== '') {
      lines.push(...previewLines(request.preview, style))
    }
  }
  lines.push(style.dim(`  why: ${oneLine(verdict.reason, 300)}`))
  return lines
}

export const APPROVAL_CHOICES =
  '[y] allow once  [s] always allow this session  [p] always allow this project  [n] deny  [f] deny with feedback'

type Parsed = ApprovalAnswer | { needsFeedback: true } | undefined

/** Maps a typed reply to an answer; `undefined` when it is not a valid choice. */
export function parseApprovalReply(reply: string): Parsed {
  const text = reply.trim()
  const [head = '', ...rest] = text.split(/\s+/)
  const tail = rest.join(' ')
  const key = head.toLowerCase()
  if (['f', 'feedback', '5'].includes(key)) {
    return tail === '' ? { needsFeedback: true } : { decision: 'deny', feedback: tail }
  }
  if (tail !== '') return undefined
  if (['y', 'yes', '1'].includes(key)) return { decision: 'allow' }
  if (['s', 'session', '2'].includes(key)) return { decision: 'allow', remember: 'session' }
  if (['p', 'project', '3'].includes(key)) return { decision: 'allow', remember: 'project' }
  if (['n', 'no', '4'].includes(key)) return { decision: 'deny' }
  return undefined
}

export interface InteractiveApproverOptions {
  reader: LineReader
  out: Printer
  style: Style
  /** The `task` call whose subagent asks, described for the user; `origin` names the call when the request says it. */
  origin?: (origin?: ApprovalOrigin) => string | undefined
  columns?: () => number | undefined
}

/** Asks on the terminal. An unclear reply re-asks; it never defaults to allow. */
export function createInteractiveApprover(options: InteractiveApproverOptions): Approver {
  const { reader, out, style } = options
  return {
    async ask(request, verdict, signal, origin) {
      const describe = { origin: options.origin?.(origin), columns: options.columns?.() }
      for (const line of describeRequest(request, verdict, style, describe)) out.line(line)
      out.line(`  ${APPROVAL_CHOICES}`)
      for (;;) {
        const reply = await reader.next(style.bold('allow? '), signal)
        if (reply === null) {
          out.line(style.dim('  input closed: denied'))
          return { decision: 'deny', feedback: 'Input was closed before the user answered.' }
        }
        const parsed = parseApprovalReply(reply)
        if (parsed === undefined) {
          out.line(`  Please answer y, s, p, n or f.`)
          continue
        }
        if (!('needsFeedback' in parsed)) return parsed
        const feedback = await reader.next(style.bold('tell the model why: '), signal)
        const text = feedback?.trim() ?? ''
        return text === '' ? { decision: 'deny' } : { decision: 'deny', feedback: text }
      }
    },
  }
}

export const HEADLESS_DENIAL =
  'Running headless (-p): nobody is available to approve this request, so it was denied. ' +
  'Continue without it, or explain that it needs an interactive session, an allow rule in the user config, or a different --mode.'

/** Headless runs have nobody to ask: every `ask` is denied, with the reason. */
export function createHeadlessApprover(): Approver {
  return {
    async ask() {
      return { decision: 'deny', feedback: HEADLESS_DENIAL }
    },
  }
}
