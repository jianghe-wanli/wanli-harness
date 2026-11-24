import { projectMessages } from '../core/projection.ts'
import type {
  Approver,
  ApprovalAnswer,
  ChatDelta,
  ChatRequest,
  ChatResponse,
  CheckpointSpan,
  Checkpointer,
  Compactor,
  ContextLoader,
  LLMProvider,
  Message,
  PermissionEngine,
  PermissionRequest,
  PermissionVerdict,
  Session,
  SessionEvent,
  SessionEventBody,
  SessionMeta,
  ToolCall,
} from '../core/types.ts'

/** In-memory fakes for unit tests. Not shipped in the build. */

export type ScriptedStep =
  | { text?: string; toolCalls?: ToolCall[]; finishReason?: ChatResponse['finishReason'] }
  | { error: unknown }
  | ((request: ChatRequest) => ScriptedStep | Promise<ScriptedStep>)

/** Replays scripted responses in order and records every request. */
export class ScriptedLLM implements LLMProvider {
  readonly id = 'scripted'
  readonly model = 'scripted-model'
  readonly contextWindow: number
  readonly requests: ChatRequest[] = []
  readonly #steps: ScriptedStep[]

  constructor(steps: ScriptedStep[], contextWindow = 100_000) {
    this.#steps = [...steps]
    this.contextWindow = contextWindow
  }

  async chat(request: ChatRequest, onDelta?: (delta: ChatDelta) => void): Promise<ChatResponse> {
    this.requests.push({ ...request, messages: structuredClone(request.messages) })
    let step = this.#steps.shift()
    if (step === undefined) throw new Error('ScriptedLLM: no scripted response left')
    while (typeof step === 'function') step = await step(request)
    if ('error' in step) throw step.error
    const text = step.text ?? ''
    if (text !== '') onDelta?.({ type: 'text', text })
    const hasCalls = (step.toolCalls?.length ?? 0) > 0
    return {
      message: {
        role: 'assistant',
        content: text,
        ...(hasCalls ? { toolCalls: step.toolCalls } : {}),
      },
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: step.finishReason ?? (hasCalls ? 'tool_calls' : 'stop'),
    }
  }
}

export class MemorySession implements Session {
  readonly meta: SessionMeta
  readonly #events: SessionEvent[] = []
  closed = false

  constructor(meta: Partial<SessionMeta> = {}) {
    this.meta = {
      id: meta.id ?? 'test-session',
      cwd: meta.cwd ?? '/workspace',
      createdAt: meta.createdAt ?? new Date(0).toISOString(),
      ...(meta.parentId !== undefined ? { parentId: meta.parentId } : {}),
      ...(meta.kind !== undefined ? { kind: meta.kind } : {}),
    }
  }

  async append(body: SessionEventBody): Promise<SessionEvent> {
    const event = {
      ...structuredClone(body),
      seq: this.#events.length + 1,
      ts: new Date().toISOString(),
    } as SessionEvent
    this.#events.push(event)
    return event
  }

  events(): readonly SessionEvent[] {
    return this.#events
  }

  messages(): Message[] {
    return projectMessages(this.#events)
  }

  /** Set to make `claim` fail, like a session another process is writing. */
  claimError: unknown

  async claim(): Promise<void> {
    if (this.claimError !== undefined) throw this.claimError
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

/** Hands out the scripted ids in order, then `undefined`; records what was restored and reverted. */
export class FakeCheckpointer implements Checkpointer {
  readonly restored: string[] = []
  readonly reverted: CheckpointSpan[][] = []
  readonly #ids: Array<string | undefined>
  /** Paths `restore` and `revert` report as changed. */
  files: string[] = []

  constructor(ids: Array<string | undefined> = []) {
    this.#ids = [...ids]
  }

  async save(): Promise<string | undefined> {
    return this.#ids.shift()
  }

  async restore(id: string): Promise<string[]> {
    this.restored.push(id)
    return this.files
  }

  async revert(spans: readonly CheckpointSpan[]): Promise<string[]> {
    this.reverted.push([...spans])
    return this.files
  }
}

/** Fixed verdict for every request; records what it saw. */
export class StaticPermissions implements PermissionEngine {
  readonly evaluated: PermissionRequest[] = []
  readonly remembered: Array<{ request: PermissionRequest; decision: string; scope: string }> = []
  readonly #decide: (request: PermissionRequest) => PermissionVerdict

  constructor(
    decide: PermissionVerdict['decision'] | ((request: PermissionRequest) => PermissionVerdict),
  ) {
    this.#decide =
      typeof decide === 'function'
        ? decide
        : () => ({ decision: decide, reason: `static ${decide}` })
  }

  evaluate(request: PermissionRequest): PermissionVerdict {
    this.evaluated.push(request)
    return this.#decide(request)
  }

  async remember(
    request: PermissionRequest,
    decision: 'allow' | 'deny',
    scope: 'session' | 'project',
  ): Promise<void> {
    this.remembered.push({ request, decision, scope })
  }
}

export function staticApprover(answer: ApprovalAnswer): Approver & { asked: PermissionRequest[] } {
  const asked: PermissionRequest[] = []
  return {
    asked,
    async ask(request) {
      asked.push(request)
      return answer
    },
  }
}

export const noContext: ContextLoader = {
  async systemPrompt() {
    return 'You are a test agent.'
  },
  async onPathAccess() {
    return undefined
  },
}

export const noCompaction: Compactor = {
  shouldCompact: () => false,
  compact: async () => undefined,
}
