import { DEFAULT_MCP_TIMEOUT_MS, type McpConfig, type McpServerConfig } from '../core/config.ts'
import { errorMessage } from '../core/errors.ts'
import type { McpServerStatus, Tool, ToolResult } from '../core/types.ts'
import { McpError, oneLine } from './errors.ts'
import { HttpTransport } from './http.ts'
import { RpcClient, type Transport } from './jsonrpc.ts'
import { createRedactor, expandValues, urlSecrets, type Redactor } from './secrets.ts'
import { StdioTransport } from './stdio.ts'
import {
  MAX_RESULT_CHARS,
  MAX_TOOLS_PER_SERVER,
  createMcpTool,
  renderResult,
  selectTools,
} from './tools.ts'

export interface McpOptions {
  config: McpConfig
  /** Environment the servers inherit and `${NAME}` references are read from. */
  env: Record<string, string | undefined>
  /** Variables never handed to a server, such as the model API key. */
  hiddenEnv: string[]
  /** Working directory of stdio servers. */
  cwd: string
  /** Name and version the client reports to servers. */
  client: { name: string; version: string }
  /** Replaces the global `fetch`; for tests. */
  fetch?: typeof fetch
  /** How long a stdio server gets to exit after SIGTERM before it is killed. Defaults to 2000. */
  killGraceMs?: number
}

export interface McpHub {
  /** One tool per server tool, named `mcp__<server>__<tool>`. */
  readonly tools: Tool[]
  /** One entry per configured server, in configuration order. */
  status(): McpServerStatus[]
  /** Stops every server process and closes every connection. Safe to call twice. */
  close(): Promise<void>
  /** Tools left out because of their name or a limit; for the user, not the model. */
  notes(): string[]
}

/** The newest protocol version this client speaks, and the older ones it accepts from a server. */
export const PROTOCOL_VERSION = '2025-11-25'
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  PROTOCOL_VERSION,
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]

const MAX_MESSAGE_CHARS = 16 * 1024 * 1024
const MAX_LIST_PAGES = 100
const MAX_REASON_CHARS = 500
const STDIN_GRACE_MS = 300
const DEFAULT_KILL_GRACE_MS = 2000
const MAX_TIMEOUT_MS = 2 ** 31 - 1

interface Server {
  tools: Tool[]
  notes: string[]
  status(): McpServerStatus
  close(): Promise<void>
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function timeoutOf(config: McpServerConfig): number {
  const value = config.timeoutMs
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_MCP_TIMEOUT_MS
  return Math.min(Math.ceil(value), MAX_TIMEOUT_MS)
}

/** What the configuration of a server may give away, known before anything that can fail runs. */
function redactorFor(config: McpServerConfig, options: McpOptions): Redactor {
  const secrets: string[] = config.url === undefined ? [] : urlSecrets(config.url)
  // Lenient: a reference that cannot be resolved fails the server later; the rest still counts.
  secrets.push(...expandValues(config.env, options.env, 'env', true).secrets)
  secrets.push(...expandValues(config.headers, options.env, 'header', true).secrets)
  return createRedactor(secrets)
}

function openTransport(config: McpServerConfig, options: McpOptions, redact: Redactor): Transport {
  if (config.command !== undefined) {
    const expanded = expandValues(config.env, options.env, 'env')
    const hidden = new Set(options.hiddenEnv)
    const env: Record<string, string> = {}
    for (const [name, value] of Object.entries(options.env)) {
      if (value !== undefined && !hidden.has(name)) env[name] = value
    }
    Object.assign(env, expanded.values)
    return new StdioTransport({
      command: config.command,
      args: config.args,
      env,
      cwd: options.cwd,
      maxMessageChars: MAX_MESSAGE_CHARS,
      stdinGraceMs: STDIN_GRACE_MS,
      termGraceMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      redact,
    })
  }
  if (config.url === undefined) {
    throw new McpError('mcp_config', 'the server has neither "command" nor "url"')
  }
  return new HttpTransport({
    url: config.url,
    headers: expandValues(config.headers, options.env, 'header').values,
    fetch: options.fetch ?? fetch,
    maxMessageChars: MAX_MESSAGE_CHARS,
    redact,
  })
}

/** The handshake and the tool list, all within `timeoutMs` and each request within it too. */
async function handshake(
  rpc: RpcClient,
  transport: Transport,
  options: McpOptions,
  timeoutMs: number,
): Promise<unknown[]> {
  const deadline = Date.now() + timeoutMs
  const remaining = (): number => Math.max(1, deadline - Date.now())

  const initialized = await rpc.request(
    'initialize',
    {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: options.client.name, version: options.client.version },
    },
    { timeoutMs: remaining(), cancellable: false },
  )
  if (!isObject(initialized) || typeof initialized.protocolVersion !== 'string') {
    throw new McpError('mcp_protocol', 'the answer to "initialize" names no protocol version')
  }
  const version = initialized.protocolVersion
  if (!SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
    throw new McpError(
      'mcp_protocol',
      `the server speaks MCP protocol version "${oneLine(version, 40)}", which this client does not support`,
    )
  }
  transport.setProtocolVersion?.(version)
  await rpc.notify('notifications/initialized', undefined, remaining())

  const capabilities = isObject(initialized.capabilities) ? initialized.capabilities : {}
  if (!isObject(capabilities.tools)) return []

  const listed: unknown[] = []
  let cursor: string | undefined
  // A few more than can be registered, so the note about the limit can say tools were dropped.
  for (
    let page = 0;
    page < MAX_LIST_PAGES && listed.length <= MAX_TOOLS_PER_SERVER * 2;
    page += 1
  ) {
    const result = await rpc.request('tools/list', cursor === undefined ? {} : { cursor }, {
      timeoutMs: remaining(),
    })
    if (!isObject(result) || !Array.isArray(result.tools)) {
      throw new McpError('mcp_protocol', 'the answer to "tools/list" has no list of tools')
    }
    listed.push(...result.tools)
    const next = result.nextCursor
    if (typeof next !== 'string' || next === '' || next === cursor) break
    cursor = next
  }
  return listed
}

async function connectServer(
  name: string,
  config: McpServerConfig,
  options: McpOptions,
): Promise<Server> {
  const timeoutMs = timeoutOf(config)
  let redact: Redactor
  try {
    redact = redactorFor(config, options)
  } catch {
    const status: McpServerStatus = {
      name,
      state: 'failed',
      tools: [],
      error: 'the configuration of the server could not be read',
    }
    return { tools: [], notes: [], status: () => status, close: async () => {} }
  }
  let transport: Transport | undefined
  // Redacted before it is shortened: a secret cut in half would no longer be recognised.
  const describe = (error: unknown): string =>
    oneLine(redact(errorMessage(error)), MAX_REASON_CHARS)
  const failed = (error: unknown): Server => {
    const log = transport?.diagnostics?.() ?? ''
    const reason = describe(error)
    const detail = log === '' ? reason : `${reason}; the server logged: ${log}`
    const status: McpServerStatus = { name, state: 'failed', tools: [], error: redact(detail) }
    return { tools: [], notes: [], status: () => status, close: async () => {} }
  }

  let rpc: RpcClient
  let listed: unknown[]
  try {
    transport = openTransport(config, options, redact)
    rpc = new RpcClient(transport, { sendTimeoutMs: timeoutMs, redact })
    listed = await handshake(rpc, transport, options, timeoutMs)
  } catch (error) {
    await transport?.close().catch(() => undefined)
    return failed(error)
  }

  const connection = transport
  const fail = (text: string): ToolResult => ({ content: redact(text), isError: true })
  const gone = (reason: string): string =>
    `MCP server "${name}" is disconnected (${reason}). It is not restarted during this session: continue without its tools, or tell the user.`

  const call = async (
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ToolResult> => {
    if (rpc.closedReason !== undefined) return fail(gone(rpc.closedReason))
    let result: unknown
    try {
      result = await rpc.request(
        'tools/call',
        { name: tool, arguments: args },
        { timeoutMs, signal },
      )
    } catch (error) {
      const code = error instanceof McpError ? error.code : ''
      const message = describe(error)
      if (code === 'mcp_aborted') {
        return fail(
          `The call to "${tool}" of MCP server "${name}" was cancelled before the server answered. The server may still have carried it out.`,
        )
      }
      if (code === 'mcp_timeout') {
        return fail(
          `MCP server "${name}" did not answer the call to "${tool}" within ${timeoutMs} ms, so the call was cancelled. The server may still have carried it out: check before repeating it.`,
        )
      }
      if (code === 'mcp_disconnected') return fail(gone(message))
      if (code === 'mcp_rpc') {
        const rpcCode = error instanceof McpError ? error.rpcCode : undefined
        return fail(
          `MCP server "${name}" rejected the call to "${tool}": ${message} (code ${String(rpcCode)}). Check the arguments against the tool's schema before trying again.`,
        )
      }
      return fail(`The call to "${tool}" of MCP server "${name}" failed: ${message}.`)
    }
    return renderResult(result, MAX_RESULT_CHARS, redact)
  }

  const selected = selectTools(name, listed)
  const tools = selected.tools.map((tool) =>
    createMcpTool(name, tool, (args, signal) => call(tool.name, args, signal)),
  )
  const toolNames = tools.map((tool) => tool.spec.name)
  let closing: Promise<void> | undefined
  return {
    tools,
    notes: selected.notes,
    status: () => {
      const reason = rpc.closedReason
      if (reason === undefined) return { name, state: 'connected', tools: [...toolNames] }
      const log = connection.diagnostics?.() ?? ''
      const detail = `disconnected: ${reason}${log === '' ? '' : `; the server logged: ${log}`}`
      return { name, state: 'failed', tools: [...toolNames], error: redact(detail) }
    },
    close: () => {
      closing ??= connection.close().catch(() => undefined)
      return closing
    },
  }
}

/**
 * Connects to every enabled server. Never rejects because a server failed:
 * that server is reported as `failed` in `status()`. See docs/architecture.md#mcp.
 */
export async function connectMcp(options: McpOptions): Promise<McpHub> {
  const servers = await Promise.all(
    Object.entries(options.config.servers).map(async ([name, config]): Promise<Server> => {
      if (!config.enabled) {
        const status: McpServerStatus = { name, state: 'disabled', tools: [] }
        return { tools: [], notes: [], status: () => status, close: async () => {} }
      }
      try {
        return await connectServer(name, config, options)
      } catch (error) {
        // Nothing above should throw; a server must still never take start-up down with it.
        const status: McpServerStatus = {
          name,
          state: 'failed',
          tools: [],
          error: `the client failed while connecting: ${oneLine(errorMessage(error), MAX_REASON_CHARS)}`,
        }
        return { tools: [], notes: [], status: () => status, close: async () => {} }
      }
    }),
  )
  let closing: Promise<void> | undefined
  return {
    tools: servers.flatMap((server) => server.tools),
    status: () => servers.map((server) => server.status()),
    notes: () => servers.flatMap((server) => server.notes),
    close: () => {
      closing ??= Promise.all(servers.map((server) => server.close())).then(() => undefined)
      return closing
    },
  }
}
