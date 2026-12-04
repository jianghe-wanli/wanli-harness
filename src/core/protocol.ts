/**
 * The serve protocol: how an interface process (the desktop app) drives one
 * harness process. Types only, with no Node dependency, so a browser bundle
 * can import this file.
 *
 * Transport: the harness is started as `wanli serve` and both sides exchange
 * UTF-8 JSON, one object per line, on its stdin and stdout. Nothing else is
 * ever written to stdout; diagnostics go to stderr. A line is a request
 * (`id` + `method`), a response (`id` + `result` or `error`) or a
 * notification (`method`, no `id`). Either side may send requests; ids are
 * chosen by the sender and only unique per direction.
 *
 * One process serves one working directory and holds at most one open session
 * and one running turn. An interface that wants several sessions at once
 * starts several processes; the session writer lock keeps them apart.
 */
import type { PermissionMode, PricingConfig } from './config.ts'
import type {
  AgentEvent,
  ApprovalAnswer,
  McpServerStatus,
  PermissionRequest,
  PermissionVerdict,
  SessionEvent,
  SessionMeta,
  TurnResult,
} from './types.ts'

export const PROTOCOL_VERSION = 1

export interface ProtocolRequest {
  id: number
  method: string
  params?: unknown
}

export interface ProtocolError {
  /** A `HarnessError` code, or one of `ProtocolErrorCode`. */
  code: string
  message: string
}

export type ProtocolResponse =
  { id: number; result: unknown } | { id: number; error: ProtocolError }

export interface ProtocolNotification {
  method: string
  params?: unknown
}

export type ProtocolLine = ProtocolRequest | ProtocolResponse | ProtocolNotification

/** Codes the server produces itself, besides the `HarnessError` codes it passes through. */
export type ProtocolErrorCode =
  /** The line was not JSON or not a request, response or notification. */
  | 'invalid_message'
  | 'unknown_method'
  | 'invalid_params'
  /** A request other than `initialize` arrived first, or the versions do not match. */
  | 'not_initialized'
  /** The request needs an open session and there is none. */
  | 'no_session'
  /** `session/open` after a session was opened, or `turn/run` while a turn runs. */
  | 'busy'
  | 'internal'

export interface SandboxInfo {
  /** True when commands run confined. */
  active: boolean
  /** e.g. `bubblewrap`, `none`. */
  backend: string
  /** Why the sandbox is inactive or unavailable, when it is. */
  reason?: string
  mode: 'off' | 'read-only' | 'workspace-write'
  network: boolean
  /** Set while commands reach the network only through the allowlist proxy: the number of `sandbox.allowedDomains` entries. */
  allowedDomains?: number
  /** Why commands have no network although `sandbox.allowedDomains` asks for the allowlist proxy. */
  networkUnavailable?: string
  /**
   * The native Windows sandbox (MXC), present only when the harness runs on Windows itself.
   * It is used only when `requested` (the user's `sandbox.windows: mxc`), `acknowledged` (the
   * notice was agreed to, see `wanli native-sandbox`) and its start-up check passed.
   */
  native?: {
    requested: boolean
    acknowledged: boolean
    /** Commands run in the native sandbox. */
    active: boolean
    /** Why they do not although it was asked for. */
    reason?: string
    /** What to run wanli in instead. */
    fallback: 'wsl2'
  }
}

export interface ServerInfo {
  protocolVersion: number
  /** Harness version. */
  version: string
  cwd: string
  projectRoot: string
  provider: { id: string; model: string; contextWindow: number }
  permissionMode: PermissionMode
  sandbox: SandboxInfo
  mcp: McpServerStatus[]
  /** All zero means unknown: show token counts, no cost. */
  pricing: PricingConfig
  /** True when turns are checkpointed and `session/undo` can work. */
  checkpoints: boolean
  /** Non-fatal start-up problems, for display. */
  warnings: string[]
}

export interface SessionSummary {
  meta: SessionMeta
  /** First line of the first user message, cut to 80 characters; empty for a session without one. */
  title: string
  /** `ts` of the last event. */
  updatedAt: string
}

/** Requests the interface sends. `params` and `result` are exactly these shapes. */
export interface ClientMethods {
  /** Must be the first request. Fails with `not_initialized` when `protocolVersion` differs. */
  initialize: {
    params: { protocolVersion: number; client: { name: string; version: string } }
    result: ServerInfo
  }
  /** Sessions of this working directory, newest first, without subagent sessions. `all` lists every working directory. */
  'session/list': { params: { all?: boolean }; result: { sessions: SessionSummary[] } }
  /** Opens session `id`, or creates one when `id` is omitted. Allowed once per process. */
  'session/open': {
    params: { id?: string }
    result: { session: SessionSummary; events: SessionEvent[] }
  }
  /**
   * Runs one user turn and resolves when it ends, however it ends. While it
   * runs the server sends `turn/event` and `session/appended` notifications
   * and `approval/ask` requests.
   */
  'turn/run': { params: { input: string }; result: TurnResult }
  /** Aborts the running turn; a no-op without one. `turn/run` then resolves with reason `aborted`. */
  'turn/abort': { params: Record<string, never>; result: Record<string, never> }
  /** `App.undo`. `files` is `null` when there is no checkpoint to go back to. */
  'session/undo': { params: Record<string, never>; result: { files: string[] | null } }
  /**
   * Copies the events of the open session with `seq <= uptoSeq` (all of them
   * when omitted) into a new session whose `parentId` names this one; the cut
   * moves back when it would separate a tool call from its results. This
   * process keeps serving the open session, whose log is never cut or
   * rewritten; the interface opens the new session in a process of its own.
   *
   * With `restoreFiles` (needs `uptoSeq`) the file changes of every turn that
   * started after `uptoSeq` are undone first, newest turn first, each as
   * `session/undo` does it and logged in the open session the same way.
   * `files` then lists the paths put back; it is `null` when no restore was
   * asked for. Fails with `rewind_unavailable`, before anything changes, when
   * one of those turns has no checkpoint: the interface may ask again without
   * `restoreFiles`. When a restore fails part-way, no session is created.
   */
  'session/fork': {
    params: { uptoSeq?: number; restoreFiles?: boolean }
    result: { session: SessionSummary; files: string[] | null }
  }
  /** `App.compact`. */
  'session/compact': { params: Record<string, never>; result: { compacted: boolean } }
  /** Sandbox, MCP and warnings as they are now. */
  'status/get': {
    params: Record<string, never>
    result: Pick<ServerInfo, 'sandbox' | 'mcp' | 'warnings'>
  }
}

/** Requests the server sends. */
export interface ServerMethods {
  /**
   * An `ask` verdict needs a person. The server waits for the response; an
   * error response, or the interface going away, counts as a denial. When the
   * turn is aborted first the server sends `approval/cancelled` with this
   * request's `id` and ignores a later response.
   */
  'approval/ask': {
    params: { request: PermissionRequest; verdict: PermissionVerdict }
    result: ApprovalAnswer
  }
}

/** Notifications the server sends. */
export interface ServerNotifications {
  /** A loop event of the running turn, in order. */
  'turn/event': { event: AgentEvent }
  /**
   * Events appended to the open session since the last notification (or since
   * `session/open`), in `seq` order, sent before the response of the request
   * that caused them. The interface rebuilds diffs, checkpoints and usage from these.
   */
  'session/appended': { events: SessionEvent[] }
  'approval/cancelled': { id: number }
}

export type ClientMethod = keyof ClientMethods
export type ServerMethod = keyof ServerMethods
export type ServerNotificationName = keyof ServerNotifications
