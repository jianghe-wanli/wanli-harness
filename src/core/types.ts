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
  | { kind: 'exec'; tool: string; command: string; cwd: string }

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

/** Implemented by the interface layer (CLI). Called only for `ask` verdicts. */
export interface Approver {
  ask(
    request: PermissionRequest,
    verdict: PermissionVerdict,
    signal: AbortSignal,
  ): Promise<ApprovalAnswer>
}

// ───────────────────────── Tools ─────────────────────────

export interface ToolContext {
  /** Absolute working directory of the session. */
  cwd: string
  sessionId: string
  signal: AbortSignal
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
}

export interface ToolResult {
  /** Model-visible output. Tools truncate their own output. */
  content: string
  isError?: boolean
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
  /** Runs the call. Expected failures return `isError: true`, not throw. */
  execute(args: unknown, ctx: ToolContext): Promise<ToolResult>
}

// ───────────────────────── Session ─────────────────────────

export interface SessionMeta {
  id: string
  /** Absolute working directory the session was created in. */
  cwd: string
  createdAt: string
  parentId?: string
}

export type SessionEventBody =
  | { type: 'message'; message: Message }
  | { type: 'usage'; usage: Usage; model: string }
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
}

export interface SessionStore {
  create(input: { cwd: string; parentId?: string }): Promise<Session>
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
  | { type: 'assistant_message'; message: AssistantMessage; usage: Usage }
  | { type: 'tool_start'; call: ToolCall }
  | { type: 'tool_end'; call: ToolCall; result: ToolResult; durationMs: number }
  | {
      type: 'permission'
      request: PermissionRequest
      verdict: PermissionVerdict
      answer?: ApprovalAnswer
    }
  | { type: 'compaction'; event: SessionEvent }
  | { type: 'turn_end'; reason: TurnEndReason }

export interface TurnResult {
  reason: TurnEndReason
  /** Final assistant text of the turn, empty when none. */
  text: string
  /** Number of model requests made. */
  steps: number
  /** Usage summed over the turn. */
  usage: Usage
}
