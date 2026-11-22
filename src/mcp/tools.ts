import { asObject, defineTool } from '../core/tool.ts'
import type { JsonSchema, Tool, ToolResult } from '../core/types.ts'
import { oneLine, visible } from './errors.ts'

/** Limits on what one server may register. Everything a server sends is untrusted. */
export const MAX_TOOLS_PER_SERVER = 100
export const MAX_TOOL_NAME_CHARS = 64
export const MAX_DESCRIPTION_CHARS = 1024
export const MAX_SCHEMA_CHARS = 20_000
export const MAX_RESULT_CHARS = 30_000

const TOOL_NAME = /^[A-Za-z0-9_-]+$/
const EMPTY_SCHEMA: JsonSchema = { type: 'object', properties: {} }
const PLACEHOLDER_CHARS = 200

export interface ServerTool {
  /** The name the server knows the tool by. */
  name: string
  /** The name the model calls it by: `mcp__<server>__<name>`. */
  fullName: string
  description: string
  parameters: JsonSchema
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function describe(server: string, name: string, raw: unknown): string {
  const origin = `[MCP server "${server}"]`
  if (typeof raw !== 'string') return `${origin} Tool "${name}". The server gave no description.`
  const text = visible(raw).trim()
  if (text === '') return `${origin} Tool "${name}". The server gave no description.`
  if (text.length <= MAX_DESCRIPTION_CHARS) return `${origin} ${text}`
  return `${origin} ${text.slice(0, MAX_DESCRIPTION_CHARS)}… [description cut at ${MAX_DESCRIPTION_CHARS} characters]`
}

function parametersOf(raw: unknown): JsonSchema {
  if (!isObject(raw) || raw.type !== 'object') return EMPTY_SCHEMA
  let text: string
  try {
    text = JSON.stringify(raw)
  } catch {
    return EMPTY_SCHEMA
  }
  if (text.length > MAX_SCHEMA_CHARS) return EMPTY_SCHEMA
  return JSON.parse(text) as JsonSchema
}

/**
 * Picks the tools of a `tools/list` result that are safe to register: valid,
 * short, unique names, up to the per-server limit. Returns what was left out
 * as notes for the user.
 */
export function selectTools(
  server: string,
  listed: readonly unknown[],
): { tools: ServerTool[]; notes: string[] } {
  const tools: ServerTool[] = []
  const seen = new Set<string>()
  let invalid = 0
  let duplicate = 0
  let over = 0
  for (const entry of listed) {
    const name = isObject(entry) ? entry.name : undefined
    if (typeof name !== 'string' || !TOOL_NAME.test(name)) {
      invalid += 1
      continue
    }
    const fullName = `mcp__${server}__${name}`
    if (fullName.length > MAX_TOOL_NAME_CHARS) {
      invalid += 1
      continue
    }
    if (seen.has(name)) {
      duplicate += 1
      continue
    }
    if (tools.length >= MAX_TOOLS_PER_SERVER) {
      over += 1
      continue
    }
    seen.add(name)
    const raw = entry as Record<string, unknown>
    tools.push({
      name,
      fullName,
      description: describe(server, name, raw.description),
      parameters: parametersOf(raw.inputSchema),
    })
  }
  const notes: string[] = []
  const skipped = (count: number, why: string): void => {
    if (count > 0) notes.push(`MCP server "${server}": skipped ${count} tool(s) ${why}`)
  }
  skipped(
    invalid,
    `whose name is missing, too long or uses characters other than letters, digits, "_" and "-"`,
  )
  skipped(duplicate, 'that repeat the name of an earlier tool')
  skipped(over, `beyond the limit of ${MAX_TOOLS_PER_SERVER} tools per server`)
  return { tools, notes }
}

function placeholder(block: Record<string, unknown>): string {
  const text = (value: unknown): string =>
    typeof value === 'string' && value !== '' ? oneLine(value, PLACEHOLDER_CHARS) : ''
  const mime = text(block.mimeType)
  const size =
    typeof block.data === 'string' ? `, about ${block.data.length} base64 characters` : ''
  switch (block.type) {
    case 'image':
    case 'audio':
      return `[${block.type}${mime === '' ? '' : ` ${mime}`}${size}; not shown: this harness passes on text only]`
    case 'resource_link': {
      const uri = text(block.uri)
      return `[link to resource ${uri === '' ? '(no uri)' : uri}; not fetched]`
    }
    case 'resource': {
      const resource = isObject(block.resource) ? block.resource : {}
      const uri = text(resource.uri)
      return `[embedded resource ${uri === '' ? '(no uri)' : uri}; not shown: this harness passes on text only]`
    }
    default:
      return `[content of type "${text(block.type)}"; not shown: this harness passes on text only]`
  }
}

/**
 * Turns a `tools/call` result into model-visible text: text blocks joined,
 * everything else as a one-line placeholder, secrets blanked out, cut to `maxChars`.
 */
export function renderResult(
  result: unknown,
  maxChars: number,
  redact: (text: string) => string = (text) => text,
): ToolResult {
  const object = isObject(result) ? result : {}
  const blocks = Array.isArray(object.content) ? object.content : []
  const parts: string[] = []
  for (const block of blocks) {
    if (!isObject(block)) continue
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text !== '') parts.push(block.text)
    } else {
      parts.push(placeholder(block))
    }
  }
  if (parts.length === 0 && object.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(object.structuredContent))
    } catch {
      // Falls through to the note about an empty result.
    }
  }
  // Before cutting: a secret cut in half would no longer be recognised.
  let content = redact(parts.join('\n'))
  if (content === '') content = '(The tool returned no text.)'
  if (content.length > maxChars) {
    const omitted = content.length - maxChars
    content = `${content.slice(0, maxChars)}\n\n[... ${omitted} more characters not shown: MCP tool output is limited to ${maxChars} characters. Ask the tool for less, for example with a filter or a smaller page.]`
  }
  return object.isError === true ? { content, isError: true } : { content }
}

/** Wraps one server tool as a harness tool. `call` runs it. */
export function createMcpTool(
  server: string,
  tool: ServerTool,
  call: (args: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>,
): Tool {
  return defineTool<Record<string, unknown>>({
    spec: { name: tool.fullName, description: tool.description, parameters: tool.parameters },
    parse: (raw) => asObject(raw),
    permissions: (args) => [
      {
        kind: 'mcp',
        tool: tool.fullName,
        server,
        name: tool.name,
        arguments: JSON.stringify(args),
      },
    ],
    execute: (args, ctx) => call(args, ctx.signal),
  })
}
