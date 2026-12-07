import type { PermissionMode } from '../../../../../src/core/config.ts'
import type { SessionEvent } from '../../../../../src/core/types.ts'
import { TODO_NOTE_HEAD } from './todos.ts'

/**
 * Plan mode is the `read-only` permission mode plus a note to the model. The
 * note travels at the end of the user message of the next turn, so both the
 * mode change and the instruction are in the session log; what keeps the
 * session read-only is the permission engine, not the note.
 *
 * The CLI writes the same notes (`src/cli/plan.ts`), where a test checks that the
 * two stay word for word the same: the model reads one wording, whichever interface wrote it.
 */
export const PLAN_ON_NOTE = [
  '[Plan mode on]',
  'The user turned on plan mode. The session is read-only: the permission engine denies file writes, MCP calls and every command that is not known to be read-only, whatever you try.',
  'Investigate with the read-only tools, then answer with a concrete plan: which files change, what changes in each, and how to verify it. Do not attempt the changes. The user will approve the plan or ask you to revise it.',
].join('\n')

export function planOffNote(mode: PermissionMode, approved: boolean): string {
  return approved
    ? [
        '[Plan mode off: plan approved]',
        `The user approved your plan. Permission mode is now "${mode}". Carry out the plan.`,
      ].join('\n')
    : [
        '[Plan mode off]',
        `The user left plan mode without approving a plan. Permission mode is now "${mode}". Do not carry out the plan unless asked.`,
      ].join('\n')
}

export type PlanMark = 'on' | 'off' | 'approved'

const TAG = /(?:^|\n\n)\[Plan mode (on|off|off: plan approved)\]\n/g

/** Splits a logged user message into what the person typed and the plan note after it. */
export function splitPlanNote(content: string): { text: string; mark?: PlanMark } {
  let last: RegExpExecArray | undefined
  for (const match of content.matchAll(TAG)) last = match
  if (last === undefined) return { text: content }
  const tag = last[1]
  return {
    text: content.slice(0, last.index),
    mark: tag === 'on' ? 'on' : tag === 'off' ? 'off' : 'approved',
  }
}

function lastMark(events: readonly SessionEvent[]): { mark: PlanMark; seq: number } | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as SessionEvent
    if (event.type !== 'message' || event.message.role !== 'user') continue
    const { mark } = splitPlanNote(event.message.content)
    if (mark !== undefined) return { mark, seq: event.seq }
  }
  return undefined
}

/** True when the log says the session is in plan mode. */
export function planLogged(events: readonly SessionEvent[]): boolean {
  return lastMark(events)?.mark === 'on'
}

type MessageEvent = Extract<SessionEvent, { type: 'message' }>

/** The last message of the conversation; the todo list the harness repeats after a compaction is not part of it. */
function lastSpoken(events: readonly SessionEvent[]): MessageEvent | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as SessionEvent
    if (event.type !== 'message') continue
    const repeated =
      event.message.role === 'user' &&
      events[index - 1]?.type === 'compaction' &&
      event.message.content.startsWith(TODO_NOTE_HEAD)
    if (!repeated) return event
  }
  return undefined
}

/** True when the last turn since plan mode was turned on ended with an answer: there is a plan to approve. */
export function planProposed(events: readonly SessionEvent[]): boolean {
  const last = lastMark(events)
  if (last?.mark !== 'on') return false
  // The turn must have ended with an answer: text next to a tool call is not a plan the user was shown.
  const final = lastSpoken(events)
  return (
    final !== undefined &&
    final.seq > last.seq &&
    final.message.role === 'assistant' &&
    final.message.content.trim() !== '' &&
    !final.message.toolCalls?.length
  )
}

/**
 * The note the next user message must carry so that the log, and with it the
 * model, agrees with the mode the session is in; `undefined` when it already does.
 */
export function planNote(
  events: readonly SessionEvent[],
  state: { plan: boolean; mode: PermissionMode; approved?: boolean },
): string | undefined {
  const last = lastMark(events)
  if (!state.plan) {
    return last?.mark === 'on' ? planOffNote(state.mode, state.approved === true) : undefined
  }
  if (last?.mark !== 'on') return PLAN_ON_NOTE
  // A compaction that summarised the note away: say it again.
  const compaction = events.findLast((event) => event.type === 'compaction')
  return compaction !== undefined && compaction.firstKeptSeq > last.seq ? PLAN_ON_NOTE : undefined
}

export function withPlanNote(text: string, note: string | undefined): string {
  if (note === undefined) return text
  return text === '' ? note : `${text}\n\n${note}`
}

/** The mode approving a plan switches to: the one plan mode was entered from, when edits can happen in it. */
export function modeAfterPlan(back: PermissionMode): PermissionMode {
  return back === 'read-only' ? 'default' : back
}
