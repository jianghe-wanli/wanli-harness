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
  ApprovalOrigin,
  BackgroundCommandStatus,
  LspServerStatus,
  McpServerStatus,
  PermissionRequest,
  PermissionVerdict,
  Question,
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
  /** The configured language servers, in configuration order. */
  lsp: LspServerStatus[]
  /** The background commands the model started, running and recently ended, oldest first. */
  background: BackgroundCommandStatus[]
  /** All zero means unknown: show token counts, no cost. */
  pricing: PricingConfig
  /** True when turns are checkpointed and `session/undo` can work. */
  checkpoints: boolean
  /** Non-fatal start-up problems, for display. */
  warnings: string[]
}

/** Which long-term memory a request is about: the user's (every project) or this project's. */
export type MemoryScopeName = 'user' | 'project'

export interface MemoryTopicInfo {
  slug: string
  /** First line of the topic file, cut for display. */
  description: string
  bytes: number
}

export interface MemoryScopeInfo {
  scope: MemoryScopeName
  /** Directory of the files, as the harness process sees it. */
  dir: string
  /** Whether `MEMORY.md` exists. */
  index: boolean
  indexLines: number
  indexTokens: number
  /** What `MEMORY.md` of this scope may hold. */
  budget: { lines: number; tokens: number }
  topics: MemoryTopicInfo[]
  /** Why `MEMORY.md` as it is on disk will be cut or refused, or why the scope cannot be read. */
  problems: string[]
}

/** A skill the user can run as `/name [arguments]`. */
export interface SkillCommand {
  name: string
  description: string
  /** `project` skills come from the repository, which is untrusted content. */
  scope: 'user' | 'project'
  /** Absolute path of its `SKILL.md`, as the harness process sees it. */
  path: string
  /** What to type after the name, when the skill says so. */
  argumentHint?: string
}

export interface SessionSummary {
  meta: SessionMeta
  /** First line of the first user message, cut to 80 characters; empty for a session without one. */
  title: string
  /** `ts` of the last event. */
  updatedAt: string
}

/** Optional parts of the protocol an interface announces in `initialize`. */
export interface ClientCapabilities {
  /** The interface answers `question/ask`. Without it the `ask_user` tool tells the model nobody can be asked. */
  questions?: boolean
}

/** Requests the interface sends. `params` and `result` are exactly these shapes. */
export interface ClientMethods {
  /** Must be the first request. Fails with `not_initialized` when `protocolVersion` differs. */
  initialize: {
    params: {
      protocolVersion: number
      client: { name: string; version: string }
      /** What the interface can do beyond the base protocol. Absent: nothing. */
      capabilities?: ClientCapabilities
    }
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
  /** Sandbox, MCP, language servers, background commands and warnings as they are now. */
  'status/get': {
    params: Record<string, never>
    result: Pick<ServerInfo, 'sandbox' | 'mcp' | 'lsp' | 'background' | 'warnings'>
  }
  /**
   * Asked for by the user: stops background command `id` and everything it
   * started. May be sent while a turn runs; needs no open session. `stopped`
   * is false when there is no such command or it has already ended. The model
   * is told the user stopped it the next time it reads the command's output.
   */
  'background/stop': {
    params: { id: string }
    result: { stopped: boolean } & Pick<ServerInfo, 'background'>
  }
  /**
   * Asked for by the user: reconnects the MCP servers that are not connected
   * and reads the tool list of the connected ones again, for all of them or
   * only `server`. May be sent while a turn runs; needs no open session. A
   * server that still fails is reported in `mcp`, not as an error. A changed
   * tool list reaches a session as a `tools` event before its next model
   * request.
   */
  'mcp/reconnect': {
    params: { server?: string }
    result: Pick<ServerInfo, 'mcp' | 'warnings'>
  }
  /**
   * Asked for by the user: stops the language servers, all of them or only
   * `server`, and starts those again that were running or had failed. May be
   * sent while a turn runs; needs no open session. A server that still fails
   * is reported in `lsp`, not as an error.
   */
  'lsp/restart': {
    params: { server?: string }
    result: Pick<ServerInfo, 'lsp' | 'warnings'>
  }
  /**
   * The `memory/*` requests are the user's own view of long-term memory, as
   * `/memory` is in the command line: they need no open session, may be sent
   * while a turn runs, ask for no approval and append nothing to any session.
   * A session keeps the memory its system message was written with; only
   * sessions created later see a change. They take a scope and a topic name,
   * never a path. `revision` identifies the content of a file; a write or
   * delete carrying `ifRevision` fails with `memory_conflict` when the file
   * is no longer that (`null`: when it exists), so an editor left open does
   * not overwrite what the model or another window saved meanwhile.
   */
  'memory/list': { params: Record<string, never>; result: { scopes: MemoryScopeInfo[] } }
  /** `content` is `null` when the file does not exist; without `topic` the file is `MEMORY.md`. */
  'memory/read': {
    params: { scope: MemoryScopeName; topic?: string }
    result: { content: string | null; revision: string | null }
  }
  /** Replaces the whole file. Fails with `memory_error` on content over a budget or shaped like a credential. */
  'memory/write': {
    params: { scope: MemoryScopeName; topic?: string; content: string; ifRevision?: string | null }
    result: { revision: string }
  }
  /** `deleted` is false when the file did not exist. */
  'memory/delete': {
    params: { scope: MemoryScopeName; topic?: string; ifRevision?: string | null }
    result: { deleted: boolean }
  }
  /**
   * The skills that can be run as commands, as they are on disk now. Like
   * `memory/*`, the `skill/*` requests need no open session, may be sent
   * while a turn runs and append nothing to any session.
   */
  'skill/list': { params: Record<string, never>; result: { skills: SkillCommand[] } }
  /**
   * The turn input that runs skill `name`: the typed command, a header naming
   * the skill file, then its instructions with `arguments` filled in. The
   * interface sends `input` with `turn/run`, so what the model sees is the
   * logged user message. Nothing in a skill is executed by expanding it.
   * Fails with `skill_not_found` or `skill_unreadable`.
   */
  'skill/expand': {
    params: { name: string; arguments?: string }
    result: { input: string; skill: SkillCommand }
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
    params: { request: PermissionRequest; verdict: PermissionVerdict; origin?: ApprovalOrigin }
    result: ApprovalAnswer
  }
  /**
   * The model asks the user a question (`ask_user`). Sent only to an interface
   * that announced `capabilities.questions`. An error response counts as declined.
   */
  'question/ask': {
    params: Question
    result: { answer: string } | { declined: true }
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
  /** A background command started or ended: the whole list as it is now. */
  'background/changed': Pick<ServerInfo, 'background'>
  /** A language server started, became ready or went away: the whole list as it is now. */
  'lsp/changed': Pick<ServerInfo, 'lsp'>
  /** The `question/ask` request with this id no longer needs an answer: the turn was aborted. */
  'question/cancelled': { id: number }
}

export type ClientMethod = keyof ClientMethods
export type ServerMethod = keyof ServerMethods
export type ServerNotificationName = keyof ServerNotifications
