import type { McpConfig } from '../core/config.ts'
import type { McpServerStatus, Tool } from '../core/types.ts'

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
}

export interface McpHub {
  /** One tool per server tool, named `mcp__<server>__<tool>`. */
  readonly tools: Tool[]
  /** One entry per configured server, in configuration order. */
  status(): McpServerStatus[]
  /** Stops every server process and closes every connection. Safe to call twice. */
  close(): Promise<void>
}

/**
 * Connects to every enabled server. Never rejects because a server failed:
 * that server is reported as `failed` in `status()`. See docs/architecture.md#mcp.
 */
export async function connectMcp(options: McpOptions): Promise<McpHub> {
  // Stub: every configured server is reported as failed until the module is implemented.
  const servers = Object.keys(options.config.servers)
  return {
    tools: [],
    status: () =>
      servers.map((name) => ({
        name,
        state: 'failed',
        tools: [],
        error: 'MCP is not implemented yet.',
      })),
    close: async () => {},
  }
}
