import type { Connection, ConnectionMessage } from '../../../shared/api.ts'
import type { ServerInfo } from '../../../../../src/core/protocol.ts'
import type {
  AgentEvent,
  ApprovalOrigin,
  PermissionRequest,
  PermissionVerdict,
  SessionEvent,
  SessionEventBody,
  TurnEndReason,
} from '../../../../../src/core/types.ts'
import { buildView, type Overlay, type View } from './view.ts'

/** Everything known about one connected session. Replaced, never mutated. */
export interface SessionState extends Overlay {
  info: ServerInfo
  log: SessionEvent[]
  /**
   * Keys of events the log announced during the running turn before the live
   * event for them arrived. The server sends the two in either order.
   */
  echoed: string[]
  /** A failed turn or request, for display. */
  error?: string
  /** Set once the process ended. */
  closed?: { error?: string }
  view: View
}

export type Action =
  | { type: 'appended'; events: SessionEvent[] }
  /** `turn/run` was sent. `at` is ISO 8601. */
  | { type: 'turn_started'; input: string; at: string }
  | { type: 'turn_event'; event: AgentEvent; at: string }
  /** `turn/run` resolved (`reason`) or rejected (`error`). */
  | { type: 'turn_finished'; reason?: TurnEndReason; error?: string }
  | {
      type: 'approval_asked'
      requestId: number
      request: PermissionRequest
      verdict: PermissionVerdict
      origin?: ApprovalOrigin
    }
  | { type: 'approval_cancelled'; id: number }
  | { type: 'approval_answered'; requestId: number }
  | { type: 'question_asked'; requestId: number; question: string; options: string[] }
  /** Cancelled by the kernel, or answered here. */
  | { type: 'question_closed'; requestId: number }
  | {
      type: 'status'
      status: Partial<Pick<ServerInfo, 'sandbox' | 'mcp' | 'lsp' | 'background' | 'warnings'>>
    }
  /** The user saved other prices; what the log says was used is priced again. */
  | { type: 'pricing'; pricing: ServerInfo['pricing'] }
  | { type: 'error'; message: string | undefined }
  | { type: 'closed'; error?: string }

const IDLE: Overlay = {
  pending: [],
  stream: { text: '', reasoning: '' },
  started: {},
  durations: {},
  subs: {},
  approvals: [],
  questions: [],
  running: false,
}

export function openSession(connection: Pick<Connection, 'info' | 'events'>): SessionState {
  const log = [...connection.events].sort((a, b) => a.seq - b.seq)
  return {
    ...IDLE,
    echoed: [],
    info: connection.info,
    log,
    view: buildView(connection.info, log, IDLE),
  }
}

/** Identifies a log event with the live event that announced it. */
function echoKey(body: SessionEventBody): string | undefined {
  switch (body.type) {
    case 'message': {
      const m = body.message
      if (m.role === 'user') return `u:${m.content}`
      if (m.role === 'assistant') {
        return `a:${m.content}:${(m.toolCalls ?? []).map((c) => c.id).join(',')}`
      }
      if (m.role === 'tool') return `t:${m.toolCallId}`
      return undefined
    }
    case 'usage':
      return `usage:${body.source ?? ''}:${body.usage.inputTokens}:${body.usage.outputTokens}`
    case 'permission':
      return `p:${JSON.stringify(body.request)}`
    case 'diagnostics':
      return `d:${body.toolCallId}:${body.run.server}:${body.run.file}`
    default:
      return undefined
  }
}

function provisional(body: SessionEventBody, at: string): SessionEvent {
  // seq 0 never occurs in a log; it marks an event the log has not confirmed yet.
  return { ...body, seq: 0, ts: at }
}

/** Adds live events as provisional ones, except those the log already holds. */
function announce(
  state: SessionState,
  bodies: SessionEventBody[],
  at: string,
): Partial<SessionState> {
  const echoed = [...state.echoed]
  const pending = [...state.pending]
  for (const body of bodies) {
    const key = echoKey(body)
    const known = key === undefined ? -1 : echoed.indexOf(key)
    if (known >= 0) echoed.splice(known, 1)
    else pending.push(provisional(body, at))
  }
  return { echoed, pending }
}

function foldTurnEvent(state: SessionState, event: AgentEvent, at: string): Partial<SessionState> {
  switch (event.type) {
    case 'text_delta':
      return { stream: { ...state.stream, text: state.stream.text + event.text } }
    case 'reasoning_delta':
      return { stream: { ...state.stream, reasoning: state.stream.reasoning + event.text } }
    case 'assistant_message':
      return {
        stream: { text: '', reasoning: '' },
        ...announce(
          state,
          [
            { type: 'message', message: event.message },
            { type: 'usage', usage: event.usage, model: state.info.provider.model },
          ],
          at,
        ),
      }
    case 'tool_start':
      return { started: { ...state.started, [event.call.id]: true } }
    case 'tool_end':
      return {
        durations: { ...state.durations, [event.call.id]: event.durationMs },
        ...announce(
          state,
          [
            // In the order the log has them: what language servers said, then the result.
            ...(event.result.diagnostics ?? []).map((run): SessionEventBody => ({
              type: 'diagnostics',
              run,
              toolCallId: event.call.id,
            })),
            {
              type: 'message',
              message: {
                role: 'tool',
                toolCallId: event.call.id,
                name: event.call.name,
                content: event.result.content,
                ...(event.result.isError ? { isError: true } : {}),
              },
            },
            ...(event.result.spent ?? []).map((spend): SessionEventBody => ({
              type: 'usage',
              usage: spend.usage,
              model: spend.model,
              source: 'subagent',
            })),
          ],
          at,
        ),
      }
    case 'permission':
      // Only what the log also records: a denial, or a person's answer.
      if (!event.answer && event.verdict.decision !== 'deny') return {}
      return announce(
        state,
        [
          {
            type: 'permission',
            request: event.request,
            verdict: event.verdict,
            ...(event.answer ? { answer: event.answer } : {}),
          },
        ],
        at,
      )
    case 'subagent':
      return {
        subs: {
          ...state.subs,
          [event.call.id]: [...(state.subs[event.call.id] ?? []), event.event],
        },
      }
    case 'turn_end':
      return { end: { reason: event.reason, turns: -1 } }
    case 'compaction':
      return {}
  }
}

function fold(state: SessionState, action: Action): Partial<SessionState> {
  switch (action.type) {
    case 'appended': {
      const lastSeq = state.log.at(-1)?.seq ?? 0
      const fresh = action.events.filter((e) => e.seq > lastSeq)
      if (fresh.length === 0) return {}
      const pending = [...state.pending]
      const echoed = [...state.echoed]
      for (const event of fresh) {
        const key = echoKey(event)
        if (key === undefined) continue
        const at = pending.findIndex((p) => echoKey(p) === key)
        if (at >= 0) pending.splice(at, 1)
        else if (state.running) echoed.push(key)
      }
      return { log: [...state.log, ...fresh], pending, echoed }
    }
    case 'turn_started': {
      return {
        ...IDLE,
        echoed: [],
        approvals: state.approvals,
        questions: state.questions,
        running: true,
        end: undefined,
        error: undefined,
        pending: [
          provisional(
            { type: 'message', message: { role: 'user', content: action.input } },
            action.at,
          ),
        ],
      }
    }
    case 'turn_event':
      // Events of a turn nobody here started (or that already ended) have nothing to attach to.
      if (!state.running) return {}
      return foldTurnEvent(state, action.event, action.at)
    case 'turn_finished': {
      if (!state.running) return {}
      const reason = action.reason ?? state.end?.reason
      return {
        running: false,
        stream: { text: '', reasoning: '' },
        approvals: [],
        questions: [],
        // The server sends what it logged before it answers `turn/run`; what is still unconfirmed
        // then was never logged, except when the request itself failed.
        pending: action.error === undefined ? [] : state.pending,
        echoed: [],
        end: reason ? { reason, turns: -1 } : undefined,
        ...(action.error === undefined ? {} : { error: action.error }),
      }
    }
    case 'approval_asked':
      if (state.approvals.some((a) => a.requestId === action.requestId)) return {}
      return {
        approvals: [
          ...state.approvals,
          {
            requestId: action.requestId,
            request: action.request,
            verdict: action.verdict,
            ...(action.origin === undefined ? {} : { origin: action.origin }),
          },
        ],
      }
    case 'approval_cancelled':
      return { approvals: state.approvals.filter((a) => a.requestId !== action.id) }
    case 'approval_answered':
      return { approvals: state.approvals.filter((a) => a.requestId !== action.requestId) }
    case 'question_asked':
      if (state.questions.some((q) => q.requestId === action.requestId)) return {}
      return {
        questions: [
          ...state.questions,
          { requestId: action.requestId, question: action.question, options: action.options },
        ],
      }
    case 'question_closed':
      return { questions: state.questions.filter((q) => q.requestId !== action.requestId) }
    case 'status':
      return { info: { ...state.info, ...action.status } }
    case 'pricing':
      return { info: { ...state.info, pricing: action.pricing } }
    case 'error':
      return { error: action.message }
    case 'closed':
      return {
        running: false,
        approvals: [],
        questions: [],
        stream: { text: '', reasoning: '' },
        closed: action.error === undefined ? {} : { error: action.error },
        ...(state.running ? { end: { reason: 'aborted' as const, turns: -1 } } : {}),
      }
  }
}

export function reduce(state: SessionState, action: Action): SessionState {
  if (state.closed) return state
  const patch = fold(state, action)
  const next: SessionState = { ...state, ...patch }
  if (next.end === undefined) delete next.end
  if (next.error === undefined) delete next.error
  const first = buildView(next.info, next.log, next)
  if (next.end && next.end.turns < 0) {
    // The end reason belongs to the turn that was last when it arrived.
    next.end = { reason: next.end.reason, turns: first.turns.length }
    next.view = buildView(next.info, next.log, next)
  } else {
    next.view = first
  }
  return next
}

/** The action a connection message stands for. `closed` included. */
export function messageAction(message: ConnectionMessage, at: string): Action {
  if (message.kind === 'closed') {
    return { type: 'closed', ...(message.error === undefined ? {} : { error: message.error }) }
  }
  if (message.kind === 'request' && message.method === 'question/ask') {
    return {
      type: 'question_asked',
      requestId: message.requestId,
      question: message.params.question,
      options: message.params.options ?? [],
    }
  }
  if (message.kind === 'request') {
    return {
      type: 'approval_asked',
      requestId: message.requestId,
      request: message.params.request,
      verdict: message.params.verdict,
      ...(message.params.origin === undefined ? {} : { origin: message.params.origin }),
    }
  }
  switch (message.method) {
    case 'turn/event':
      return { type: 'turn_event', event: message.params.event, at }
    case 'session/appended':
      return { type: 'appended', events: message.params.events }
    case 'approval/cancelled':
      return { type: 'approval_cancelled', id: message.params.id }
    case 'background/changed':
      return { type: 'status', status: { background: message.params.background } }
    case 'lsp/changed':
      return { type: 'status', status: { lsp: message.params.lsp } }
    case 'question/cancelled':
      return { type: 'question_closed', requestId: message.params.id }
  }
}
