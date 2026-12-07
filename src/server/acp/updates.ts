import { homedir } from 'node:os'
import { isAbsolute, resolve, sep } from 'node:path'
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
function absolute(path: string, cwd: string): string {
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

/** The fields that report how a tool call ended. */
export function toolResultFields(
  call: ToolCall,
  result: Pick<ToolResult, 'content' | 'isError'>,
  cwd: string,
): Record<string, unknown> {
  const failed = result.isError === true
  return {
    status: failed ? 'failed' : 'completed',
    content: [
      ...(failed ? [] : diffContent(call, parseArguments(call), cwd)),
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
      if (message.content !== '') updates.push(messageChunk('user_message_chunk', message.content))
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
