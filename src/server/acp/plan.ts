import type { PermissionMode } from '../../core/config.ts'
import type { SessionEvent } from '../../core/types.ts'

/**
 * Plan mode is the `read-only` permission mode plus a note to the model, at the
 * end of the user message of the next turn: the mode change and the instruction
 * are in the session log, and the permission engine keeps the session read-only.
 *
 * The CLI and the desktop app write the same notes (`src/cli/plan.ts`); `plan.test.ts`
 * checks that they stay word for word the same, so that a session moves between them.
 */
export const PLAN_ON_NOTE = [
  '[Plan mode on]',
  'The user turned on plan mode. The session is read-only: the permission engine denies file writes, MCP calls and every command that is not known to be read-only, whatever you try.',
  'Investigate with the read-only tools, then answer with a concrete plan: which files change, what changes in each, and how to verify it. Do not attempt the changes. The user will approve the plan or ask you to revise it.',
].join('\n')

/** The note for leaving plan mode by switching modes: nothing was approved. */
export function planOffNote(mode: PermissionMode): string {
  return [
    '[Plan mode off]',
    `The user left plan mode without approving a plan. Permission mode is now "${mode}". Do not carry out the plan unless asked.`,
  ].join('\n')
}

const TAG = /(?:^|\n\n)\[Plan mode (on|off|off: plan approved)\]\n/g

/** Splits a logged user message into what the person typed and the plan note after it. */
export function splitPlanNote(content: string): { text: string; on?: boolean } {
  let last: RegExpExecArray | undefined
  for (const match of content.matchAll(TAG)) last = match
  if (last === undefined) return { text: content }
  return { text: content.slice(0, last.index), on: last[1] === 'on' }
}

function lastMark(events: readonly SessionEvent[]): { on: boolean; seq: number } | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as SessionEvent
    if (event.type !== 'message' || event.message.role !== 'user') continue
    const { on } = splitPlanNote(event.message.content)
    if (on !== undefined) return { on, seq: event.seq }
  }
  return undefined
}

/** True when the log says the session is in plan mode. */
export function planLogged(events: readonly SessionEvent[]): boolean {
  return lastMark(events)?.on === true
}

/**
 * The note the next user message must carry so that the log, and with it the
 * model, agrees with the mode the session is in; `undefined` when it already does.
 */
export function planNote(
  events: readonly SessionEvent[],
  state: { plan: boolean; mode: PermissionMode },
): string | undefined {
  const last = lastMark(events)
  if (!state.plan) return last?.on === true ? planOffNote(state.mode) : undefined
  if (last?.on !== true) return PLAN_ON_NOTE
  // A compaction that summarised the note away: say it again.
  const compaction = events.findLast((event) => event.type === 'compaction')
  return compaction !== undefined && compaction.firstKeptSeq > last.seq ? PLAN_ON_NOTE : undefined
}

export function withPlanNote(text: string, note: string | undefined): string {
  return note === undefined ? text : `${text}\n\n${note}`
}

/**
 * Text the client attached is not the harness: a line of it that starts like a note the
 * interfaces read back from the log (`[Plan mode …]`, `[Skill "…`) gets a leading space.
 */
export function withoutNotes(text: string): string {
  return text.replace(/^\[(?=Plan mode|Skill ")/gm, ' [')
}
