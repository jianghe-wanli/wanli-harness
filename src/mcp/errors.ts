import { HarnessError } from '../core/errors.ts'

export type McpErrorCode =
  | 'mcp_config'
  | 'mcp_timeout'
  | 'mcp_aborted'
  | 'mcp_disconnected'
  | 'mcp_rpc'
  | 'mcp_protocol'
  | 'mcp_transport'

/** An expected failure of one MCP server or one request to it. */
export class McpError extends HarnessError {
  /** JSON-RPC error code, for `mcp_rpc`. */
  readonly rpcCode: number | undefined
  /**
   * True when the request provably never reached the server, or the server
   * refused it without acting on it. Only such a request may be sent again.
   */
  unsent = false

  constructor(code: McpErrorCode, message: string, rpcCode?: number) {
    super(code, message)
    this.name = 'McpError'
    this.rpcCode = rpcCode
  }

  /** The same error, marked as one whose request may be sent again. */
  asUnsent(): this {
    this.unsent = true
    return this
  }
}

const INVISIBLE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|\udb40[\udc00-\udc7f]/g

/** Drops control and invisible characters, which could hide text from the person reading it. */
export function visible(text: string): string {
  return text.replace(INVISIBLE, '')
}

/** One line of at most `max` characters, for text a server supplied that ends up in a message. */
export function oneLine(text: string, max: number): string {
  const line = visible(text).replace(/\s+/g, ' ').trim()
  return line.length <= max ? line : `${line.slice(0, max)}…`
}
