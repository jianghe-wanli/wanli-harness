import {
  DEFAULT_MCP_TIMEOUT_MS,
  defaultMcpSandbox,
  type McpConfig,
  type McpSandboxConfig,
  type McpServerConfig,
} from '../core/config.ts'
import { errorMessage } from '../core/errors.ts'
import type { McpServerStatus, Tool, ToolResult } from '../core/types.ts'
import { McpError, oneLine } from './errors.ts'
import { HttpTransport } from './http.ts'
import { RpcClient, type Transport } from './jsonrpc.ts'
import { createRedactor, expandValues, urlSecrets, type Redactor } from './secrets.ts'
import { NOT_STARTED, StdioTransport, type ServerLaunch } from './stdio.ts'
import {
  MAX_RESULT_CHARS,
  MAX_TOOLS_PER_SERVER,
  createMcpTool,
  renderResult,
  selectTools,
  type ServerTool,
} from './tools.ts'

export type { ServerLaunch, ServerProcess } from './stdio.ts'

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
  /**
   * Wait after the first failed reconnect before the next may start; it
   * doubles with each failure up to 60 times this. Defaults to 1000.
   */
  reconnectDelayMs?: number
  /**
   * Starts a stdio server confined to what its `sandbox` settings allow, or says why that
   * cannot be done. Without it only servers marked `sandbox.enabled: false` are started.
   */
  launch?: (start: ServerStart) => Promise<ServerLaunch>
}

/** A stdio server about to be started. */
export interface ServerStart {
  name: string
  command: string
  args: string[]
  /** The complete environment of the server process. */
  env: Record<string, string>
  cwd: string
  sandbox: McpSandboxConfig
}

export interface McpHub {
  /** One tool per server tool as offered now, named `mcp__<server>__<tool>`. */
  readonly tools: Tool[]
  /**
   * Reconnects every server that is not connected (only the one called
   * `server`, when given), whatever the backoff says, and asks the connected
   * ones for their tool list again. Resolves with the status afterwards;
   * never rejects because a server failed.
   */
  reconnect(server?: string): Promise<McpServerStatus[]>
  /** `listener` runs after the tools of a server changed. Returns a function that removes it. */
  onToolsChanged(listener: () => void): () => void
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
const DEFAULT_RECONNECT_DELAY_MS = 1000
/** A server that goes within this long of connecting may never have got what it needs to run. */
const EARLY_DISCONNECT_MS = 30_000
const MAX_RECONNECT_DELAY_FACTOR = 60

interface Server {
  tools(): Tool[]
  notes(): string[]
  status(): McpServerStatus
  reconnect(): Promise<void>
  close(): Promise<void>
}

/** A server that can never be used: disabled, or its configuration cannot be read. */
function fixedServer(status: McpServerStatus): Server {
  return {
    tools: () => [],
    notes: () => [],
    status: () => status,
    reconnect: async () => {},
    close: async () => {},
  }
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

/** Whether a stdio server is confined; `false` only where the user marked it as trusted. */
function isSandboxed(config: McpServerConfig): boolean {
  return config.sandbox?.enabled !== false
}

function openTransport(
  name: string,
  config: McpServerConfig,
  options: McpOptions,
  redact: Redactor,
): Transport {
  if (config.command !== undefined) {
    const command = config.command
    const expanded = expandValues(config.env, options.env, 'env')
    // Windows reads a variable under any casing, so a hidden name is hidden under all of them.
    const hidden = new Set(options.hiddenEnv.map((name) => name.toUpperCase()))
    const env: Record<string, string> = {}
    for (const [name, value] of Object.entries(options.env)) {
      if (value !== undefined && !hidden.has(name.toUpperCase())) env[name] = value
    }
    Object.assign(env, expanded.values)
    const refuse = (reason: string): ServerLaunch => ({
      ok: false,
      reason: `${reason}. A server is never started unconfined on its own; if you trust this one, set mcp.servers.${name}.sandbox.enabled to false in the user config`,
    })
    const launch = async (): Promise<ServerLaunch> => {
      if (options.launch === undefined) return refuse('this session has no sandbox to start it in')
      const result = await options.launch({
        name,
        command,
        args: config.args,
        env,
        cwd: options.cwd,
        sandbox: config.sandbox ?? defaultMcpSandbox(),
      })
      return result.ok ? result : refuse(`the sandbox cannot be applied (${result.reason})`)
    }
    return new StdioTransport({
      command,
      args: config.args,
      env,
      cwd: options.cwd,
      ...(isSandboxed(config) ? { launch } : {}),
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

/** `initialize` and its confirmation. Resolves with whether the server offers tools. */
async function initialize(
  rpc: RpcClient,
  transport: Transport,
  options: McpOptions,
  remaining: () => number,
): Promise<boolean> {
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
  return isObject(capabilities.tools)
}

/** Every page of `tools/list`, each request within what `remaining` allows. */
async function listTools(rpc: RpcClient, remaining: () => number): Promise<unknown[]> {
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

function within(timeoutMs: number): () => number {
  const deadline = Date.now() + timeoutMs
  return () => Math.max(1, deadline - Date.now())
}

interface Connection {
  transport: Transport
  rpc: RpcClient
  /** Whether the server said it offers tools; one that did not is never asked for them. */
  hasTools: boolean
  connectedAt: number
}

interface Offered {
  tool: ServerTool
  /** What `tool` looked like, to tell whether a new list changed it. */
  key: string
  harnessTool: Tool
}

/** One configured server: its connection, when there is one, and the tools it last offered. */
class ServerLink implements Server {
  readonly #name: string
  readonly #config: McpServerConfig
  readonly #options: McpOptions
  readonly #redact: Redactor
  readonly #timeoutMs: number
  readonly #changed: () => void
  #connection: Connection | undefined
  #offered = new Map<string, Offered>()
  #skipped: string[] = []
  #listProblem: string | undefined
  /** Why the latest attempt to connect failed; unset once one succeeds. */
  #connectError: string | undefined
  #failures = 0
  #nextAttemptAt = 0
  #connecting: Promise<void> | undefined
  #listing: Promise<void> | undefined
  #listAgain = false
  #closing: Promise<void> | undefined
  /** The transport of an attempt that has not connected yet, so that closing can stop it. */
  #opening: Transport | undefined

  constructor(
    name: string,
    config: McpServerConfig,
    options: McpOptions,
    redact: Redactor,
    changed: () => void,
  ) {
    this.#name = name
    this.#config = config
    this.#options = options
    this.#redact = redact
    this.#timeoutMs = timeoutOf(config)
    this.#changed = changed
  }

  tools(): Tool[] {
    return [...this.#offered.values()].map((entry) => entry.harnessTool)
  }

  notes(): string[] {
    return this.#listProblem === undefined ? this.#skipped : [...this.#skipped, this.#listProblem]
  }

  status(): McpServerStatus {
    const name = this.#name
    const tools = this.tools().map((tool) => tool.spec.name)
    const dropped = this.#connection?.rpc.closedReason
    const confinement: Pick<McpServerStatus, 'sandbox'> =
      this.#config.command === undefined
        ? {}
        : { sandbox: isSandboxed(this.#config) ? 'sandboxed' : 'unconfined' }
    if (this.#connection !== undefined && dropped === undefined) {
      return { name, state: 'connected', tools, ...confinement }
    }
    if (this.#connection === undefined) {
      const error = this.#connectError ?? 'not connected'
      const hint = this.#connectError === undefined ? {} : this.#networkHint(error)
      return {
        name,
        state: 'failed',
        tools,
        error: `${error}${this.#retryHint()}`,
        ...hint,
        ...confinement,
      }
    }
    const log = this.#connection.transport.diagnostics?.() ?? ''
    const detail = `disconnected: ${dropped}${log === '' ? '' : `; the server logged: ${log}`}`
    let error = `${this.#redact(detail)}${this.#retryHint()}`
    if (this.#connectError !== undefined) error += `; reconnecting failed: ${this.#connectError}`
    const early =
      (this.#connection.rpc.closedAt ?? 0) - this.#connection.connectedAt < EARLY_DISCONNECT_MS
    const hint =
      early || this.#connectError !== undefined ? this.#networkHint(this.#connectError ?? '') : {}
    return { name, state: 'failed', tools, error, ...hint, ...confinement }
  }

  /** Empty for a server that never connected and offers nothing to call: only the user can retry it. */
  /**
   * What to try when a server without network did not start or did not last. A guess, said as
   * one: the harness cannot see why a server gave up.
   */
  #networkHint(reason: string): Pick<McpServerStatus, 'hint'> {
    const { command, sandbox } = this.#config
    if (command === undefined || !isSandboxed(this.#config)) return {}
    if (sandbox?.network === true || (sandbox?.allowedDomains.length ?? 0) > 0) return {}
    if (reason.includes(NOT_STARTED)) return {}
    const key = `mcp.servers.${this.#name}.sandbox`
    const hint = `This server runs without network. If it needs the network (npx -y downloads packages, for example), set ${key}.network: true or ${key}.allowedDomains: [registry.npmjs.org] in the user config.`
    return { hint }
  }

  #retryHint(): string {
    if (this.#closing !== undefined || this.#connecting !== undefined) return ''
    if (this.#offered.size === 0) return ''
    const wait = this.#nextAttemptAt - Date.now()
    return wait > 0
      ? `; the next reconnect may start in ${Math.ceil(wait / 1000)} s`
      : '; it is reconnected on the next call'
  }

  #isConnected(): boolean {
    return this.#connection !== undefined && this.#connection.rpc.closedReason === undefined
  }

  /** Redacted before it is shortened: a secret cut in half would no longer be recognised. */
  #describe(error: unknown): string {
    return oneLine(this.#redact(errorMessage(error)), MAX_REASON_CHARS)
  }

  /** One attempt to connect, shared by everyone who asks while it runs. Never rejects. */
  connect(): Promise<void> {
    this.#connecting ??= this.#attempt().finally(() => {
      this.#connecting = undefined
    })
    return this.#connecting
  }

  async #attempt(): Promise<void> {
    const previous = this.#connection
    if (previous !== undefined) {
      // A stdio server is gone before its replacement starts: two copies never run side by side.
      await previous.transport.close().catch(() => undefined)
    }
    if (this.#closing !== undefined) return

    let transport: Transport | undefined
    // The server may announce a change before the list it is being asked for is in use.
    let changedMeanwhile = false
    try {
      transport = openTransport(this.#name, this.#config, this.#options, this.#redact)
      this.#opening = transport
      const rpc = new RpcClient(transport, {
        sendTimeoutMs: this.#timeoutMs,
        redact: this.#redact,
        onNotification: (method) => {
          if (method !== 'notifications/tools/list_changed') return
          if (this.#connection?.rpc === rpc) void this.#relist()
          else changedMeanwhile = true
        },
      })
      const remaining = within(this.#timeoutMs)
      const hasTools = await initialize(rpc, transport, this.#options, remaining)
      const listed = hasTools ? await listTools(rpc, remaining) : []
      if (this.#closing !== undefined) {
        await transport.close().catch(() => undefined)
        return
      }
      this.#connection = { transport, rpc, hasTools, connectedAt: Date.now() }
      this.#connectError = undefined
      this.#failures = 0
      this.#nextAttemptAt = 0
      this.#listProblem = undefined
      this.#opening = undefined
      this.#offer(listed)
      // Not awaited: connecting stays within its one deadline whatever the server keeps announcing.
      if (changedMeanwhile) void this.#relist()
    } catch (error) {
      this.#opening = undefined
      const log = transport?.diagnostics?.() ?? ''
      await transport?.close().catch(() => undefined)
      const reason = this.#describe(error)
      this.#connectError = this.#redact(
        log === '' ? reason : `${reason}; the server logged: ${log}`,
      )
      this.#failures += 1
      const base = this.#options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS
      const factor = Math.min(2 ** (this.#failures - 1), MAX_RECONNECT_DELAY_FACTOR)
      this.#nextAttemptAt = Date.now() + base * factor
    }
  }

  /** Asked for by the user: connects whatever the backoff says, or lists the tools again. */
  async reconnect(): Promise<void> {
    if (this.#closing !== undefined) return
    if (this.#isConnected()) await this.#relist()
    else await this.connect()
  }

  /** Asks the connected server for its tools again. Never rejects; a failure keeps the old list. */
  #relist(): Promise<void> {
    if (this.#listing !== undefined) {
      this.#listAgain = true
      return this.#listing
    }
    this.#listing = (async () => {
      do {
        this.#listAgain = false
        const connection = this.#connection
        if (connection === undefined || !connection.hasTools || !this.#isConnected()) return
        try {
          const listed = await listTools(connection.rpc, within(this.#timeoutMs))
          if (connection !== this.#connection) return
          this.#listProblem = undefined
          this.#offer(listed)
        } catch (error) {
          this.#listProblem = `MCP server "${this.#name}": its tool list could not be read again, the earlier one stays in use: ${this.#describe(error)}`
        }
      } while (this.#listAgain)
    })().finally(() => {
      this.#listing = undefined
    })
    return this.#listing
  }

  /** Replaces the offered tools with what a `tools/list` returned, and says so when anything changed. */
  #offer(listed: unknown[]): void {
    const selected = selectTools(this.#name, listed)
    this.#skipped = selected.notes
    const next = new Map<string, Offered>()
    let changed = false
    for (const tool of selected.tools) {
      const key = JSON.stringify(tool)
      const known = this.#offered.get(tool.name)
      if (known !== undefined && known.key === key) {
        next.set(tool.name, known)
        continue
      }
      changed = true
      next.set(tool.name, {
        tool,
        key,
        harnessTool: createMcpTool(this.#name, tool, (args, signal) =>
          this.#call(tool.name, args, signal),
        ),
      })
    }
    if (next.size !== this.#offered.size) changed = true
    this.#offered = next
    if (changed) this.#changed()
  }

  #fail(text: string): ToolResult {
    return { content: this.#redact(text), isError: true }
  }

  /**
   * Makes sure there is a connection before a call is sent. Resolves with
   * the result to give instead when there is none.
   */
  async #ready(tool: string, signal: AbortSignal): Promise<ToolResult | undefined> {
    if (this.#isConnected()) return undefined
    const name = this.#name
    const reason = (): string =>
      this.#connection?.rpc.closedReason ?? this.#connectError ?? 'not connected'
    if (this.#closing !== undefined) {
      return this.#fail(
        `MCP server "${name}" is disconnected (${reason()}). The call to "${tool}" was not sent.`,
      )
    }
    const wait = this.#nextAttemptAt - Date.now()
    if (this.#connecting === undefined && wait > 0) {
      return this.#fail(
        `MCP server "${name}" is disconnected and the last attempt to reconnect failed (${this.#connectError ?? reason()}). The call to "${tool}" was not sent. The next attempt may start in ${Math.ceil(wait / 1000)} s: try again then, continue without its tools, or tell the user.`,
      )
    }
    let stop = (): void => undefined
    const aborted = new Promise<'aborted'>((resolve) => {
      const onAbort = (): void => resolve('aborted')
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
      stop = () => signal.removeEventListener('abort', onAbort)
    })
    const outcome = await Promise.race([this.connect(), aborted])
    stop()
    if (outcome === 'aborted') {
      return this.#fail(
        `The call to "${tool}" of MCP server "${name}" was cancelled while the server was being reconnected. It was not sent.`,
      )
    }
    if (this.#isConnected()) return undefined
    return this.#fail(
      `MCP server "${name}" is disconnected and could not be reconnected (${this.#connectError ?? reason()}). The call to "${tool}" was not sent. Try again later, continue without its tools, or tell the user.`,
    )
  }

  async #call(
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    const name = this.#name
    const timeoutMs = this.#timeoutMs
    // A call goes on the wire once. It is sent again only when the first sending provably never ran.
    for (let sending = 1; ; sending += 1) {
      const notReady = await this.#ready(tool, signal)
      if (notReady !== undefined) return notReady
      if (!this.#offered.has(tool)) {
        return this.#fail(
          `MCP server "${name}" no longer offers the tool "${tool}". The call was not sent. Use the tools in the current tool list.`,
        )
      }
      const rpc = this.#connection?.rpc
      if (rpc === undefined) continue
      let result: unknown
      try {
        result = await rpc.request(
          'tools/call',
          { name: tool, arguments: args },
          { timeoutMs, signal },
        )
      } catch (error) {
        const code = error instanceof McpError ? error.code : ''
        const message = this.#describe(error)
        if (code === 'mcp_aborted') {
          return this.#fail(
            `The call to "${tool}" of MCP server "${name}" was cancelled before the server answered. The server may still have carried it out.`,
          )
        }
        if (code === 'mcp_timeout') {
          return this.#fail(
            `MCP server "${name}" did not answer the call to "${tool}" within ${timeoutMs} ms, so the call was cancelled. The server may still have carried it out: check before repeating it.`,
          )
        }
        if (code === 'mcp_disconnected') {
          if (error instanceof McpError && error.unsent) {
            if (sending === 1) continue
            return this.#fail(
              `MCP server "${name}" is disconnected (${message}). The call to "${tool}" was not sent. The server is reconnected on the next call.`,
            )
          }
          const next =
            this.#closing === undefined ? ' The server is reconnected on the next call.' : ''
          return this.#fail(
            `MCP server "${name}" disconnected during the call to "${tool}" (${message}). The server may still have carried it out: check before repeating it.${next}`,
          )
        }
        if (code === 'mcp_rpc') {
          const rpcCode = error instanceof McpError ? error.rpcCode : undefined
          return this.#fail(
            `MCP server "${name}" rejected the call to "${tool}": ${message} (code ${String(rpcCode)}). Check the arguments against the tool's schema before trying again.`,
          )
        }
        return this.#fail(`The call to "${tool}" of MCP server "${name}" failed: ${message}.`)
      }
      return renderResult(result, MAX_RESULT_CHARS, this.#redact)
    }
  }

  close(): Promise<void> {
    this.#closing ??= (async () => {
      await this.#opening?.close().catch(() => undefined)
      await this.#connecting?.catch(() => undefined)
      await this.#connection?.transport.close().catch(() => undefined)
    })()
    return this.#closing
  }
}

async function connectServer(
  name: string,
  config: McpServerConfig,
  options: McpOptions,
  changed: () => void,
): Promise<Server> {
  let redact: Redactor
  try {
    redact = redactorFor(config, options)
  } catch {
    return fixedServer({
      name,
      state: 'failed',
      tools: [],
      error: 'the configuration of the server could not be read',
    })
  }
  const link = new ServerLink(name, config, options, redact, changed)
  await link.connect()
  return link
}

/**
 * Connects to every enabled server. Never rejects because a server failed:
 * that server is reported as `failed` in `status()`. See docs/architecture.md#mcp.
 */
export async function connectMcp(options: McpOptions): Promise<McpHub> {
  const listeners = new Set<() => void>()
  const changed = (): void => {
    for (const listener of [...listeners]) listener()
  }
  const servers = await Promise.all(
    Object.entries(options.config.servers).map(async ([name, config]): Promise<Server> => {
      if (!config.enabled) return fixedServer({ name, state: 'disabled', tools: [] })
      try {
        return await connectServer(name, config, options, changed)
      } catch (error) {
        // Nothing above should throw; a server must still never take start-up down with it.
        return fixedServer({
          name,
          state: 'failed',
          tools: [],
          error: `the client failed while connecting: ${oneLine(errorMessage(error), MAX_REASON_CHARS)}`,
        })
      }
    }),
  )
  const status = (): McpServerStatus[] => servers.map((server) => server.status())
  let closing: Promise<void> | undefined
  return {
    get tools() {
      return servers.flatMap((server) => server.tools())
    },
    status,
    notes: () => servers.flatMap((server) => server.notes()),
    reconnect: async (only) => {
      await Promise.all(
        servers
          .filter((server) => only === undefined || server.status().name === only)
          .map((server) => server.reconnect()),
      )
      return status()
    },
    onToolsChanged: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    close: () => {
      closing ??= Promise.all(servers.map((server) => server.close())).then(() => undefined)
      return closing
    },
  }
}
