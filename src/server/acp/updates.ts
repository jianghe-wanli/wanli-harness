import { homedir } from 'node:os'
import { isAbsolute, resolve, sep } from 'node:path'
import { splitPlanNote } from './plan.ts'
import type {
  PermissionRequest,
  PermissionVerdict,
  SessionEvent,
  ToolCall,
  ToolResult,
} from '../../core/types.ts'

/** The `update` member of a `session/update` notification. */
export type SessionUpdate = { sessionUpdate: string } & Record<string, unknown>

export type ToolKind = 'read' | 'edit' | 'search' | 'execute' | 'think' | 'fetch' | 'other'

const TITLE_CHARS = 120

const KINDS: Record<string, ToolKind> = {
  read: 'read',
  write: 'edit',
  edit: 'edit',
  grep: 'search',
  glob: 'search',
  bash: 'execute',
  bash_output: 'read',
  bash_stop: 'execute',
  task: 'think',
}

function text(value: string): { type: 'text'; text: string } {
  return { type: 'text', text: value }
}

function textContent(value: string): Record<string, unknown> {
  return { type: 'content', content: text(value) }
}

function oneLine(value: string): string {
  const line =
    value
      .split('\n')
      .map((part) => part.replace(/[\u0000-\u001f\u007f]/g, ' ').trim())
      .find((part) => part !== '') ?? ''
  const chars = Array.from(line)
  return chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS).join('')}…` : line
}

/** The arguments as an object; `undefined` when the model's JSON is not one. */
function parseArguments(call: ToolCall): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(call.arguments)
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>
    }
  } catch {
    // Reported as raw text below.
  }
  return undefined
}

function stringArg(args: Record<string, unknown> | undefined, name: string): string | undefined {
  const value = args?.[name]
  return typeof value === 'string' && value !== '' ? value : undefined
}

function toolKind(call: ToolCall, args: Record<string, unknown> | undefined): ToolKind {
  const known = KINDS[call.name]
  if (known !== undefined) return known
  return /fetch/i.test(call.name) && stringArg(args, 'url') !== undefined ? 'fetch' : 'other'
}

function toolTitle(call: ToolCall, args: Record<string, unknown> | undefined): string {
  const path = stringArg(args, 'path')
  let title: string | undefined
  switch (call.name) {
    case 'read':
      title = path && `Read ${path}`
      break
    case 'write':
      title = path && `Write ${path}`
      break
    case 'edit':
      title = path && `Edit ${path}`
      break
    case 'bash':
      title = stringArg(args, 'command')
      if (title !== undefined && args?.background === true) title = `Background: ${title}`
      break
    case 'bash_output':
      title = stringArg(args, 'id')
        ? `Read output of ${stringArg(args, 'id')}`
        : 'List background commands'
      break
    case 'bash_stop':
      title = stringArg(args, 'id') && `Stop ${stringArg(args, 'id')}`
      break
    case 'grep':
      title = stringArg(args, 'pattern') && `Search for ${stringArg(args, 'pattern')}`
      break
    case 'glob':
      title = stringArg(args, 'pattern') && `Find ${stringArg(args, 'pattern')}`
      break
    case 'task':
      title = stringArg(args, 'description')
      break
    default:
      title = stringArg(args, 'url') && `${call.name} ${stringArg(args, 'url')}`
  }
  return oneLine(title ?? '') || call.name
}

/** Where the file tools take `path` to be: `~` is the home directory, the rest is under `cwd`. */
export function absolute(path: string, cwd: string): string {
  if (path === '~') return resolve(homedir())
  if (path.startsWith('~/') || path.startsWith(`~${sep}`)) return resolve(homedir(), path.slice(2))
  return isAbsolute(path) ? path : resolve(cwd, path)
}

function locations(
  call: ToolCall,
  args: Record<string, unknown> | undefined,
  cwd: string,
): Array<{ path: string; line?: number }> {
  if (!['read', 'write', 'edit'].includes(call.name)) return []
  const path = stringArg(args, 'path')
  if (path === undefined) return []
  const line = call.name === 'read' ? args?.offset : undefined
  return [
    {
      path: absolute(path, cwd),
      ...(Number.isSafeInteger(line) && (line as number) > 0 ? { line: line as number } : {}),
    },
  ]
}

/** What an `edit` call replaces, shown before it runs and kept when it ends. */
function diffContent(
  call: ToolCall,
  args: Record<string, unknown> | undefined,
  cwd: string,
): Array<Record<string, unknown>> {
  if (call.name !== 'edit') return []
  const path = stringArg(args, 'path')
  const oldText = args?.old_string
  const newText = args?.new_string
  if (path === undefined || typeof oldText !== 'string' || typeof newText !== 'string') return []
  return [{ type: 'diff', path: absolute(path, cwd), oldText, newText }]
}

/** One changed region of a file: the whole lines before and after, and where they are now. */
export interface Region {
  oldText: string
  newText: string
  /** 1-based line of the region in the file after the change. */
  line: number
}

/** A file an `edit` call with `replace_all` changed: its text before the call and after it. */
export interface EditedFile {
  before: string
  after: string
}

const MAX_REGIONS = 200

/** The arguments of an `edit` call that replaces every match; `undefined` for any other call. */
export function replaceAllEdit(
  call: ToolCall,
): { path: string; oldString: string; newString: string } | undefined {
  if (call.name !== 'edit') return undefined
  const args = parseArguments(call)
  const path = stringArg(args, 'path')
  const oldString = stringArg(args, 'old_string')
  const newString = args?.new_string
  if (args?.replace_all !== true || path === undefined || oldString === undefined) return undefined
  return typeof newString === 'string' ? { path, oldString, newString } : undefined
}

/**
 * The regions replacing every `oldString` of `before` changes, as whole lines; `undefined`
 * when that is not how `before` became `after`, or when there are too many to list.
 */
export function replacedRegions(
  file: EditedFile,
  oldString: string,
  newString: string,
): Region[] | undefined {
  const { before, after } = file
  if (oldString === '' || before.split(oldString).join(newString) !== after) return undefined
  const lineStart = (text: string, offset: number): number =>
    offset === 0 ? 0 : text.lastIndexOf('\n', offset - 1) + 1
  const lineEnd = (text: string, offset: number): number => {
    const newline = text.indexOf('\n', offset)
    return newline === -1 ? text.length : newline + 1
  }
  /** Line spans in `before`, each with how much longer the text up to its end is in `after`. */
  const spans: Array<{ from: number; to: number; shiftBefore: number; shiftAfter: number }> = []
  const grow = newString.length - oldString.length
  let count = 0
  for (
    let at = before.indexOf(oldString);
    at !== -1;
    at = before.indexOf(oldString, at + oldString.length)
  ) {
    const end = at + oldString.length
    const last = spans.at(-1)
    // Lines are looked for only past the last span: a line full of matches is walked once.
    if (last !== undefined && at < last.to) {
      // A match that ends with its line's newline does not reach into the next line.
      if (end > last.to) last.to = lineEnd(before, end - 1)
      last.shiftAfter += grow
    } else {
      if (spans.length === MAX_REGIONS) return undefined
      spans.push({
        from: lineStart(before, at),
        to: lineEnd(before, Math.max(at, end - 1)),
        shiftBefore: count * grow,
        shiftAfter: (count + 1) * grow,
      })
    }
    count += 1
  }
  if (spans.length === 0) return undefined
  const regions: Region[] = []
  let line = 1
  let counted = 0
  for (const span of spans) {
    const start = span.from + span.shiftBefore
    for (let at = after.indexOf('\n', counted); at !== -1 && at < start;) {
      line += 1
      at = after.indexOf('\n', at + 1)
    }
    counted = start
    regions.push({
      oldText: before.slice(span.from, span.to),
      newText: after.slice(start, span.to + span.shiftAfter),
      line,
    })
  }
  return regions
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/

/**
 * The regions in the unified diff an `edit` result ends with. The tool cuts a long diff
 * short: a hunk that is not whole is left out, and the text of the result says what is missing.
 */
export function diffRegions(result: string): Region[] {
  const lines = result.split('\n')
  let index = lines.findIndex(
    (line, at) => line.startsWith('--- a/') && lines[at + 1]?.startsWith('+++ b/') === true,
  )
  if (index === -1) return []
  index += 2
  const regions: Region[] = []
  while (index < lines.length) {
    const head = HUNK.exec(lines[index] as string)
    if (head === null) break
    index += 1
    const oldLines: string[] = []
    const newLines: string[] = []
    let whole = true
    for (; index < lines.length; index += 1) {
      const line = lines[index] as string
      const kind = line[0]
      if (kind !== ' ' && kind !== '-' && kind !== '+') break
      // How the tool marks a line it shortened.
      if (line.length > 300 && line.endsWith('…')) whole = false
      if (kind !== '+') oldLines.push(line.slice(1))
      if (kind !== '-') newLines.push(line.slice(1))
    }
    if (
      whole &&
      oldLines.length === Number(head[1] ?? 1) &&
      newLines.length === Number(head[3] ?? 1)
    ) {
      const joined = (part: string[]): string => part.map((line) => `${line}\n`).join('')
      regions.push({
        oldText: joined(oldLines),
        newText: joined(newLines),
        line: Math.max(1, Number(head[2])),
      })
    }
  }
  return regions
}

/** The fields of a tool call that are known before it runs. */
export function toolCallFields(call: ToolCall, cwd: string, id = call.id): Record<string, unknown> {
  const args = parseArguments(call)
  const where = locations(call, args, cwd)
  const content = diffContent(call, args, cwd)
  return {
    toolCallId: id,
    title: toolTitle(call, args),
    kind: toolKind(call, args),
    rawInput: args ?? { arguments: call.arguments },
    ...(where.length > 0 ? { locations: where } : {}),
    ...(content.length > 0 ? { content } : {}),
  }
}

/**
 * The fields that report how a tool call ended. An `edit` that replaced every match shows
 * each place it changed: from `edited` when the caller saw the file change, else from
 * the diff in the result.
 */
export function toolResultFields(
  call: ToolCall,
  result: Pick<ToolResult, 'content' | 'isError'>,
  cwd: string,
  edited?: EditedFile,
): Record<string, unknown> {
  const failed = result.isError === true
  const every = failed ? undefined : replaceAllEdit(call)
  let regions: Region[] = []
  if (every !== undefined) {
    regions =
      (edited && replacedRegions(edited, every.oldString, every.newString)) ??
      diffRegions(result.content)
  }
  const path = every === undefined ? '' : absolute(every.path, cwd)
  return {
    status: failed ? 'failed' : 'completed',
    ...(regions.length > 0 ? { locations: regions.map(({ line }) => ({ path, line })) } : {}),
    content: [
      ...(failed
        ? []
        : regions.length > 0
          ? regions.map(({ oldText, newText }) => ({ type: 'diff', path, oldText, newText }))
          : diffContent(call, parseArguments(call), cwd)),
      textContent(result.content),
    ],
    rawOutput: { content: result.content, isError: failed },
  }
}

/** What a permission request asks for, in words a person reads before answering. */
export function describeRequest(request: PermissionRequest, verdict: PermissionVerdict): string {
  let what: string
  switch (request.kind) {
    case 'read':
      what = `Read ${request.path}`
      break
    case 'write':
      what = `Write ${request.path}${request.preview !== undefined ? `\n\n${request.preview}` : ''}`
      break
    case 'exec':
      what =
        request.background === true
          ? `Start in the background in ${request.cwd} (it keeps running until it is stopped, the turn is cancelled or the session is closed):\n\n${request.command}`
          : `Run in ${request.cwd}:\n\n${request.command}`
      break
    case 'mcp':
      what = `Call ${request.name} of MCP server ${request.server} with ${request.arguments}`
      break
    case 'fetch':
      what = `GET ${request.url}`
      break
  }
  return `${what}\n\n${verdict.reason}`
}

export function permissionTitle(request: PermissionRequest): string {
  switch (request.kind) {
    case 'read':
      return oneLine(`Read ${request.path}`)
    case 'write':
      return oneLine(`Write ${request.path}`)
    case 'exec':
      return (
        oneLine(`${request.background === true ? 'Background: ' : ''}${request.command}`) ||
        request.tool
      )
    case 'mcp':
      return oneLine(`${request.server}: ${request.name}`)
    case 'fetch':
      return oneLine(`Fetch ${request.url}`)
  }
}

export function permissionKind(request: PermissionRequest): ToolKind {
  switch (request.kind) {
    case 'read':
      return 'read'
    case 'write':
      return 'edit'
    case 'exec':
      return 'execute'
    case 'fetch':
      return 'fetch'
    case 'mcp':
      return 'other'
  }
}

export function messageChunk(
  kind: 'user_message_chunk' | 'agent_message_chunk' | 'agent_thought_chunk',
  value: string,
): SessionUpdate {
  return { sessionUpdate: kind, content: text(value) }
}

export function permissionContent(
  request: PermissionRequest,
  verdict: PermissionVerdict,
): Array<Record<string, unknown>> {
  return [textContent(describeRequest(request, verdict))]
}

/**
 * The conversation of a stored session as the updates a client would have
 * received live: messages, thoughts, and each tool call with how it ended.
 */
export function replayUpdates(events: readonly SessionEvent[], cwd: string): SessionUpdate[] {
  const results = new Map<string, { content: string; isError?: boolean }>()
  for (const event of events) {
    if (event.type === 'message' && event.message.role === 'tool') {
      results.set(event.message.toolCallId, event.message)
    }
  }
  const updates: SessionUpdate[] = []
  for (const event of events) {
    if (event.type !== 'message') continue
    const { message } = event
    if (message.role === 'user') {
      // The plan note is for the model; the mode it stands for is in the answer to the load.
      const typed = splitPlanNote(message.content).text
      if (typed !== '') updates.push(messageChunk('user_message_chunk', typed))
    } else if (message.role === 'assistant') {
      if (message.reasoning !== undefined && message.reasoning !== '') {
        updates.push(messageChunk('agent_thought_chunk', message.reasoning))
      }
      if (message.content !== '') updates.push(messageChunk('agent_message_chunk', message.content))
      for (const call of message.toolCalls ?? []) {
        const result = results.get(call.id)
        updates.push({
          sessionUpdate: 'tool_call',
          ...toolCallFields(call, cwd),
          ...(result !== undefined
            ? toolResultFields(call, result, cwd)
            : // The log ends before the call's result: it never finished.
              { status: 'failed' }),
        })
      }
    }
  }
  return updates
}
