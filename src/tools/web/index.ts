import type { Tool } from '../../core/types.ts'
import type { WebHooks } from './http.ts'
import { createFetchTool, FETCH_TIMEOUT_MS, frameRoom, MAX_RESPONSE_BYTES } from './tool.ts'

export type { ResolvedAddress, WebHooks } from './http.ts'

export interface WebToolsOptions {
  /** Reported to servers in the `User-Agent` header. */
  version?: string
  /** The loop's cap on a tool result (`limits.maxToolResultChars`); the content is cut to fit under it. */
  maxResultChars?: number
  /** Whole-call time limit in milliseconds, redirects included. */
  timeoutMs?: number
  /** Bytes of a response body read before conversion. */
  maxResponseBytes?: number
  /** Replaces DNS and connections; for tests. */
  hooks?: WebHooks
}

/** Returns `fetch`. See docs/architecture.md#toolsweb. */
export function createWebTools(options: WebToolsOptions = {}): Tool[] {
  return [
    createFetchTool({
      userAgent: `wanli-harness/${options.version ?? '0.0.0'}`,
      maxLength: frameRoom(options.maxResultChars ?? 50_000),
      timeoutMs: options.timeoutMs ?? FETCH_TIMEOUT_MS,
      maxResponseBytes: options.maxResponseBytes ?? MAX_RESPONSE_BYTES,
      hooks: options.hooks ?? {},
    }),
  ]
}
