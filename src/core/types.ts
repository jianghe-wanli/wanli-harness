/**
 * Kernel contracts. Every module implements or consumes these types; nothing
 * outside `src/core` may change them without a contract review.
 */

export type JsonSchema = { readonly [key: string]: unknown }

// ───────────────────────── Messages ─────────────────────────

export interface ToolCall {
  id: string
  name: string
  /** Raw JSON text exactly as the model produced it. May be invalid JSON. */
  arguments: string
}

export interface SystemMessage {
  role: 'system'
  content: string
}

export interface UserMessage {
  role: 'user'
  content: string
}

export interface AssistantMessage {
  role: 'assistant'
  content: string
  /** Provider reasoning text. The provider decides whether to send it back. */
  reasoning?: string
  toolCalls?: ToolCall[]
  /**
   * State the provider that produced this message must get back with it, such as
   * thinking signatures. Logged with the message; only that provider reads it.
   */
  providerData?: ProviderData
}

/** Opaque provider state of one assistant message. */
export interface ProviderData {
  /** `LLMProvider.id` of the provider that wrote it; other providers ignore the data. */
  provider: string
  /** JSON text in a shape private to that provider. */
  data: string
}

export interface ToolMessage {
  role: 'tool'
  toolCallId: string
  name: string
  content: string
  isError?: boolean
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage

export interface Usage {
  /** Total prompt tokens, including cached ones. */
  inputTokens: number
  outputTokens: number
  cachedInputTokens?: number
  /** The part of `inputTokens` written to the provider's prompt cache, where that is billed apart. */
  cacheWriteInputTokens?: number
}

// ───────────────────────── LLM ─────────────────────────

export interface ToolSpec {
  name: string
  description: string
  /** JSON Schema of the arguments object. */
  parameters: JsonSchema
}

export interface ChatRequest {
  messages: Message[]
  tools?: ToolSpec[]
  signal?: AbortSignal
  /** Output-token limit for this request; absent means the provider's configured limit. */
  maxOutputTokens?: number
}

export type ChatDelta = { type: 'text'; text: string } | { type: 'reasoning'; text: string }

export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter'

export interface ChatResponse {
  message: AssistantMessage
  usage: Usage
  finishReason: FinishReason
}

export interface LLMProvider {
  readonly id: string
  readonly model: string
  /** Total context window in tokens. */
  readonly contextWindow: number
  /** Output-token limit of a request that sets none of its own; absent when the provider does not say. */
  readonly maxOutputTokens?: number
  /**
   * One model request. Streams text/reasoning through `onDelta` and resolves
   * with the complete message. Retries transient failures internally.
   *
   * Throws `ContextOverflowError` when the request exceeds the context window,
   * `ProviderError` for other failures, and rejects promptly on abort.
   */
  chat(request: ChatRequest, onDelta?: (delta: ChatDelta) => void): Promise<ChatResponse>
}

// ───────────────────────── Permissions ─────────────────────────

export type PermissionRequest =
  | { kind: 'read'; tool: string; path: string }
  | { kind: 'write'; tool: string; path: string; preview?: string }
  /** `shell` names the shell that will run `command`, so the engine reads its syntax; absent means a POSIX shell. */
  | {
      kind: 'exec'
      tool: string
      command: string
      cwd: string
      shell?: 'bash' | 'powershell'
      /** Set when the command keeps running after the call returns, until it is stopped or the session ends. */
      background?: true
    }
  /** A call to tool `name` of the MCP server `server`. `arguments` is the JSON text of the call, for display. */
  | { kind: 'mcp'; tool: string; server: string; name: string; arguments: string }
  /** A GET of `url`, sent to `host`: the URL's lower-case host name or IP literal, which rules match. */
  | { kind: 'fetch'; tool: string; url: string; host: string }

export type Decision = 'allow' | 'ask' | 'deny'

export interface PermissionVerdict {
  decision: Decision
  /** Human- and model-readable explanation. */
  reason: string
  /** True when a non-overridable safety floor produced this verdict. */
  hardFloor?: boolean
  /** True when the request is allowed because a remembered answer of a person said so, not the mode or a rule. */
  answered?: boolean
}

export type RememberScope = 'session' | 'project'

export interface ApprovalAnswer {
  decision: 'allow' | 'deny'
  /** Persist the decision for similar future requests. */
  remember?: RememberScope
  /** Optional user note returned to the model on denial. */
  feedback?: string
}

export interface PermissionEngine {
  /**
   * Pure and synchronous. Paths in requests are absolute.
   *
   * `approved` lists the requests a person approved for the tool call in
   * progress. A read found below an approved read is allowed when it asks for
   * the same reason the approved one did; it still asks when the reason
   * differs, such as a file that may hold secrets below an approved directory.
   */
  evaluate(request: PermissionRequest, approved?: readonly PermissionRequest[]): PermissionVerdict
  /** Records a user answer. Must never weaken a hard floor. */
  remember(
    request: PermissionRequest,
    decision: 'allow' | 'deny',
    scope: RememberScope,
  ): Promise<void>
}

/** Who asks for approval when it is not the agent of the turn itself. */
export interface ApprovalOrigin {
  /** Id of the tool call of the turn in which the asking agent runs, such as a `task` call. */
  toolCallId: string
}

/** Implemented by the interface layer (CLI). Called only for `ask` verdicts. */
export interface Approver {
  /** `origin` is given when an agent nested in a tool call asks. */
  ask(
    request: PermissionRequest,
    verdict: PermissionVerdict,
    signal: AbortSignal,
    origin?: ApprovalOrigin,
  ): Promise<ApprovalAnswer>
}

// ───────────────────────── Tools ─────────────────────────

export interface ToolContext {
  /** Absolute working directory of the session. */
  cwd: string
  sessionId: string
  signal: AbortSignal
  /** Id of the tool call being run. */
  toolCallId?: string
  /**
   * What the permission engine decides for a request right now, without
   * asking anyone and knowing what a person approved for this call. Tools
   * that find paths while running (search, listing) use it to leave out what
   * their declared requests did not cover.
   */
  decide?: (request: PermissionRequest) => Decision
  /**
   * The requests the loop authorised for this call. A tool that resolves its
   * path again in `execute` uses it to notice that the path now leads
   * somewhere else.
   */
  granted?: readonly PermissionRequest[]
  /**
   * Hands an event of an agent run nested in this call to the interface
   * layer. The loop wraps it in a `subagent` event naming the call.
   */
  emit?: (event: AgentEvent) => void
}

/** What one or more model requests of one model cost. */
export interface ModelSpend {
  usage: Usage
  model: string
}

export interface ToolResult {
  /** Model-visible output. Tools truncate their own output. */
  content: string
  isError?: boolean
  /**
   * Model requests made inside the call, such as a subagent's. The loop logs
   * each as a `usage` event and counts it toward the turn's token budget.
   */
  spent?: ModelSpend[]
  /**
   * User hooks run around the call. The loop logs each as a `hook` event and
   * appends its `feedback` to the content, after the size cap.
   */
  hooks?: HookRun[]
  /**
   * What language servers said about the files the call changed. The loop logs
   * each as a `diagnostics` event and appends its `feedback` to the content,
   * after the size cap and before what hooks say.
   */
  diagnostics?: DiagnosticsRun[]
}

/** A command the model started in the background, as the interfaces show it. */
export interface BackgroundCommandStatus {
  /** What the model and the user name it by, such as `bg-1`. */
  id: string
  /** The session whose `bash` call started it. */
  sessionId: string
  command: string
  /** `exited`: ended by itself. `stopped`: ended because someone or something stopped it. */
  state: 'running' | 'exited' | 'stopped'
  startedAt: string
  endedAt?: string
  /** With `exited`, when the command ended with an exit code. */
  exitCode?: number
  /** With `exited`, when a signal nobody here sent ended it. */
  signal?: string
  /** With `stopped`: the model (`bash_stop`), the user, an interrupted turn, or the app closing. */
  stoppedBy?: 'model' | 'user' | 'abort' | 'close'
}

// ───────────────────────── Hooks ─────────────────────────

export type HookEvent = 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'Stop'

/** One run of a user hook, as recorded in the session log. */
export interface HookRun {
  event: HookEvent
  /** The configured command line. */
  command: string
  /** The tool the call was for, on tool events. */
  tool?: string
  /** Absent when the process did not exit by itself: not started, timed out, killed. */
  exitCode?: number
  durationMs: number
  /**
   * `ok`: ran and did not object. `deny`: refused the call or prompt.
   * `failed`: crashed, timed out or printed invalid output, which refuses
   * where the event can refuse.
   */
  outcome: 'ok' | 'deny' | 'failed'
  /** Why, for `deny` and `failed`. */
  reason?: string
  /** Text given to the model because of this run, exactly as given. */
  feedback?: string
}

// ───────────────────────── Diagnostics ─────────────────────────

/** One problem a language server reported in a file. */
export interface Diagnostic {
  severity: 'error' | 'warning'
  /** 1-based. */
  line: number
  /** 1-based, in UTF-16 code units as the server counts them. */
  column: number
  /** On one line, shortened. */
  message: string
  /** The server's code for the problem, such as `TS2322`. */
  code?: string
}

/** One language server asked about one file after a tool changed it, as recorded in the session log. */
export interface DiagnosticsRun {
  /** The configured name of the server. */
  server: string
  /** Absolute path of the file. */
  file: string
  /**
   * `ok`: the server answered. `timeout`: it did not within the limit.
   * `unavailable`: it is not running (still starting, failed, or not started).
   */
  outcome: 'ok' | 'timeout' | 'unavailable'
  /** Why, for `timeout` and `unavailable`. */
  reason?: string
  durationMs: number
  /** How many errors and warnings the server reported for the file, shown or not. */
  errors: number
  warnings: number
  /** The ones given to the model, in the order given. */
  shown: Diagnostic[]
  /** Text given to the model because of this run, exactly as given. Absent when there was nothing to say. */
  feedback?: string
}

/** A configured language server, as the interfaces show it. */
export interface LspServerStatus {
  name: string
  /**
   * `idle`: not started yet; it starts with the first matching file. `failed`: it could not be
   * started or went away; the next matching file, or the user, starts it again.
   */
  state: 'idle' | 'starting' | 'ready' | 'failed' | 'disabled'
  extensions: string[]
  /** Why the server is not running, with `failed`. */
  error?: string
  /** How the process is confined: `sandboxed`, or `unconfined` where the user marked it as trusted. */
  sandbox: 'sandboxed' | 'unconfined'
}

/** Type-erased tool held by the registry. Build one with `defineTool`. */
export interface Tool {
  readonly spec: ToolSpec
  /** Validates decoded JSON arguments. Throws `ToolInputError` when invalid. */
  parse(raw: unknown): unknown
  /**
   * Declares what the call will touch, before it runs. Must be side-effect
   * free. Paths must be absolute and normalised.
   */
  permissions(args: unknown, ctx: ToolContext): PermissionRequest[]
  /**
   * The refusal the call is bound to get before it does anything, when the
   * tool can tell. Must be side-effect free. The loop gives it as the result
   * without asking anyone or running the call, so no hook runs either.
   */
  refusal?(args: unknown, ctx: ToolContext): string | undefined
  /**
   * True when a call with these arguments changes nothing and may run at the
   * same time as other such calls of the same step. Must be side-effect free.
   */
  concurrent?(args: unknown): boolean
  /** Runs the call. Expected failures return `isError: true`, not throw. */
  execute(args: unknown, ctx: ToolContext): Promise<ToolResult>
}

// ───────────────────────── Session ─────────────────────────

export interface SessionMeta {
  id: string
  /** Absolute working directory the session was created in. */
  cwd: string
  createdAt: string
  /** The session this one was forked from, or the session whose `task` call started it. */
  parentId?: string
  /** `subagent` for a session a `task` call ran; such sessions are not offered for resuming. */
  kind?: 'subagent'
}

/**
 * What is needed, besides the log itself, to rebuild the summary request
 * behind a `compaction` or `compaction_part` event.
 */
export interface SummaryRequestRecord {
  /** `seq` of the compaction or compaction_part event whose summary was the previous summary; absent when there was none. */
  previousSeq?: number
  /** `seq` of the first message event the run keeps verbatim; the transcript ends before it. */
  cutSeq: number
  /** Degrade level of the request that produced the summary: each level halves excerpt caps and segment size. */
  level: number
  /** Requests for the same segment, at the levels just below, that the provider refused as too long. */
  overflows: number
  /** Context window the segment was sized for. */
  contextWindow: number
  /**
   * Set when this records the second sending of a request: the first reply hit
   * the output limit without any text and is recorded on its own usage event;
   * the same messages were sent again with this limit.
   */
  retryMaxOutputTokens?: number
}

export type SessionEventBody =
  | { type: 'message'; message: Message }
  | {
      type: 'usage'
      usage: Usage
      model: string
      /**
       * Absent for a request of the main conversation. `compaction`: a summary
       * request. `subagent`: requests made inside a tool call. Only events
       * without a source measure how full the context of this session is.
       */
      source?: 'compaction' | 'subagent'
      /** The request was aborted mid-stream; its reply is not in the conversation. */
      aborted?: true
      /**
       * Only with `aborted`: the provider had not reported usage yet, so the
       * figures are an estimate from the text sent and received by then.
       */
      estimated?: true
      /**
       * Only with `source: 'compaction'`, on a summary request whose reply held
       * no summary: no `compaction` or `compaction_part` event follows to record it.
       */
      request?: SummaryRequestRecord
    }
  | {
      type: 'permission'
      request: PermissionRequest
      verdict: PermissionVerdict
      answer?: ApprovalAnswer
    }
  | {
      type: 'compaction'
      /** Summary of everything before `firstKeptSeq`. */
      summary: string
      /** `seq` of the first message event kept verbatim. */
      firstKeptSeq: number
      tokensBefore: number
      /** Absent on events written before summary requests were recorded. */
      request?: SummaryRequestRecord
    }
  | {
      /**
       * An intermediate summary written while compacting a history too long
       * for one request: `summary` covers everything up to and including the
       * message event `throughSeq`, and is the previous summary of the next
       * summary request. Never model-visible in the main conversation.
       */
      type: 'compaction_part'
      summary: string
      throughSeq: number
      request?: SummaryRequestRecord
    }
  | {
      /** The workspace files were recorded as checkpoint `id` at this point of the log. */
      type: 'checkpoint'
      id: string
      /** True for the checkpoint taken before a user turn starts. */
      turnStart?: boolean
      /**
       * True when tool calls run right after this checkpoint: what the files
       * gain up to the next checkpoint is theirs. False when nothing runs until
       * a later one says true. Absent in logs of versions that did not record it.
       */
      beforeTools?: boolean
      /**
       * True when a background command of the session was running at this
       * checkpoint: what the files gain up to the next checkpoint may be its,
       * so undo takes that back as well.
       */
      background?: true
    }
  | {
      /** The file changes of the turn that starts at checkpoint event `checkpointSeq` were undone. */
      type: 'restore'
      checkpointSeq: number
      /** Paths changed by restoring, relative to the project root; may be cut short. */
      files: string[]
      /** Checkpoint of the files as they were just before restoring, when one could be taken. */
      before?: string
    }
  | {
      /**
       * The tool list sent with model requests changed, starting with the next
       * request: `added` holds tools that are new or whose description or
       * schema changed, `removed` the names no longer offered. The list a
       * request carried is `projectTools` of the events before it.
       */
      type: 'tools'
      added: ToolSpec[]
      removed: string[]
    }
  | {
      /** A user hook ran. `run.feedback` is part of the tool result or user message that follows. */
      type: 'hook'
      run: HookRun
      /** The tool call the hook ran for, on tool events. */
      toolCallId?: string
    }
  | {
      /** A language server was asked about a file a tool changed. `run.feedback` is part of the tool result that follows. */
      type: 'diagnostics'
      run: DiagnosticsRun
      toolCallId: string
    }

export type SessionEvent = SessionEventBody & {
  /** Monotonic, starts at 1. */
  seq: number
  /** ISO 8601. */
  ts: string
}

export interface Session {
  readonly meta: SessionMeta
  /** Durably appends one event and returns it with `seq` and `ts`. */
  append(body: SessionEventBody): Promise<SessionEvent>
  events(): readonly SessionEvent[]
  /** Model-visible projection. Must equal `projectMessages(events())`. */
  messages(): Message[]
  /**
   * Takes the writer lock now instead of on the first append, and checks that this view of the
   * log is current. Throws `HarnessError` (`session_locked`, `session_conflict`, `session_closed`)
   * like `append` would. For work that has effects before its first append.
   */
  claim(): Promise<void>
  /** Releases the writer lock. Appending afterwards fails. Safe to call twice. */
  close(): Promise<void>
}

export interface SessionStore {
  create(input: { cwd: string; parentId?: string; kind?: 'subagent' }): Promise<Session>
  /** Throws `HarnessError('session_not_found')` when missing. */
  open(id: string): Promise<Session>
  /** Newest first. Filters by working directory when given. */
  list(cwd?: string): Promise<SessionMeta[]>
  /** Copies events with `seq <= uptoSeq` (all when omitted) into a new session. */
  fork(id: string, uptoSeq?: number): Promise<Session>
}

export interface Compactor {
  /** Cheap check run before every model request. */
  shouldCompact(input: { messages: Message[]; lastUsage?: Usage; contextWindow: number }): boolean
  /**
   * Summarises old history and appends one `compaction` event. Returns
   * `undefined` when there is nothing worth compacting.
   */
  compact(input: {
    session: Session
    llm: LLMProvider
    signal?: AbortSignal
  }): Promise<SessionEvent | undefined>
}

// ───────────────────────── Questions ─────────────────────────

/** A question the model puts to the user with the `ask_user` tool. */
export interface Question {
  question: string
  /** Suggested answers; the user may still answer in their own words. */
  options?: string[]
  /** Id of the `ask_user` call that asks. */
  toolCallId?: string
}

/** What came back: the user's words, a refusal to answer, or why nobody could be asked. */
export type QuestionAnswer = { answer: string } | { declined: true } | { unavailable: string }

/** Puts the model's questions to the user. Provided by the interface layer; absent where nobody can answer. */
export interface Questioner {
  /** Resolves when the user answered or declined; when `signal` aborts first, the answer does not matter. */
  ask(question: Question, signal: AbortSignal): Promise<QuestionAnswer>
}

// ───────────────────────── Checkpoints ─────────────────────────

/** Records and restores the files of the workspace, apart from the project's own version control. */
export interface Checkpointer {
  /**
   * Records the workspace files as they are now and returns the checkpoint
   * id. Two calls with no file change in between return the same id. Resolves
   * `undefined` when nothing can be recorded; never rejects.
   */
  save(): Promise<string | undefined>
  /**
   * Puts the workspace files back as checkpoint `id` recorded them and returns
   * the paths it changed, relative to the project root. Throws
   * `HarnessError('checkpoint_failed')` when it cannot.
   */
  restore(id: string): Promise<string[]>
  /**
   * Undoes the changes between pairs of checkpoints and nothing else: what a
   * file gained from `from` to `to` of a span is taken out of it, newest span
   * first. A file not touched since goes back as `from` recorded it; one
   * changed since keeps those changes (a line-based three-way merge); all
   * other files are left alone. `to` left out means the workspace as it is
   * now. Returns the paths it changed, relative to the project root. Throws
   * `HarnessError('checkpoint_failed')`, having changed no file, when it
   * cannot: also when a later change does not merge with taking a span back.
   */
  revert(spans: readonly CheckpointSpan[]): Promise<string[]>
}

/** The file changes from checkpoint `from` to checkpoint `to`. */
export interface CheckpointSpan {
  from: string
  to?: string
}

// ───────────────────────── MCP ─────────────────────────

export interface McpServerStatus {
  name: string
  state: 'connected' | 'failed' | 'disabled'
  /** Names of the tools the server offers, as registered with the loop. */
  tools: string[]
  /** Why the server is not connected. */
  error?: string
  /**
   * What the user may try, said next to `error`. A guess: the harness cannot see why a server
   * gave up.
   */
  hint?: string
  /**
   * How a stdio server's process is confined: `sandboxed`, or `unconfined` where the user marked
   * it as trusted. Absent for an HTTP server, which is no process of the harness.
   */
  sandbox?: 'sandboxed' | 'unconfined'
}

// ───────────────────────── Context ─────────────────────────

export interface ContextLoader {
  /** Builds the system prompt once, at session creation. */
  systemPrompt(input: { cwd: string; tools: ToolSpec[]; model: string }): Promise<string>
  /**
   * Called after a tool touched `absPath`. Returns instruction text from
   * nested context files not yet shown to the model, or `undefined`.
   */
  onPathAccess(absPath: string): Promise<string | undefined>
}

// ───────────────────────── Loop ─────────────────────────

/** `empty`: the model returned neither text nor a tool call, also after being reminded. */
export type TurnEndReason = 'done' | 'length' | 'max_steps' | 'token_budget' | 'aborted' | 'empty'

export type AgentEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  /** `model` is the model that made the reply; a nested run may use another one than the run around it. */
  | { type: 'assistant_message'; message: AssistantMessage; usage: Usage; model?: string }
  | { type: 'tool_start'; call: ToolCall }
  | {
      type: 'tool_end'
      call: ToolCall
      result: ToolResult
      /** How long the tool ran, without the wait for a person's approval; 0 when it did not run. */
      durationMs: number
    }
  | {
      type: 'permission'
      request: PermissionRequest
      verdict: PermissionVerdict
      answer?: ApprovalAnswer
    }
  | { type: 'compaction'; event: SessionEvent }
  | { type: 'turn_end'; reason: TurnEndReason }
  /** An event of an agent run nested in tool call `call`. */
  | { type: 'subagent'; call: ToolCall; event: AgentEvent }

export interface TurnResult {
  reason: TurnEndReason
  /** Final assistant text of the turn, empty when none. */
  text: string
  /** Number of model requests made. */
  steps: number
  /** Usage summed over the turn. */
  usage: Usage
}
