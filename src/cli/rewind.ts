import { EMPTY_REPLY_REMINDER, UNANSWERED_NOTE } from '../core/loop.ts'
import { TODO_NOTE_HEAD } from '../app.ts'
import type { SessionEvent } from '../core/types.ts'

// The server keeps the same rules in src/server/rewind.ts: modules do not import each other.

/** A user turn of a session log, as a point the conversation can go back to. */
export interface TurnPoint {
  /** 1-based position among the turns of the log. */
  index: number
  /** `seq` of the user message that started the turn. */
  seq: number
  /** Fork point that keeps everything before the turn: the last `seq` before its checkpoint and message. */
  cut: number
  /** `seq` of the checkpoint event taken before the turn; absent when none was taken. */
  checkpointSeq?: number
  /** What the person typed. */
  input: string
}

// How the note `App.undo` logs after a restore begins; an undo that put no file back logs none.
const UNDO_NOTE_HEAD = 'The user undid the file changes of your last turn'

/**
 * The turns a person started, oldest first. User messages the harness wrote
 * itself (the note after an undo, the reminder after an empty reply, the note after a
 * turn stopped before a reply, the todo list repeated after a compaction) start no turn.
 */
export function turnPoints(events: readonly SessionEvent[]): TurnPoint[] {
  const turns: TurnPoint[] = []
  let previous: SessionEvent | undefined
  for (const event of events) {
    if (
      event.type === 'message' &&
      event.message.role === 'user' &&
      !(previous?.type === 'restore' && event.message.content.startsWith(UNDO_NOTE_HEAD)) &&
      event.message.content !== EMPTY_REPLY_REMINDER &&
      event.message.content !== UNANSWERED_NOTE &&
      !(previous?.type === 'compaction' && event.message.content.startsWith(TODO_NOTE_HEAD))
    ) {
      const checkpointSeq =
        previous?.type === 'checkpoint' && previous.turnStart === true ? previous.seq : undefined
      turns.push({
        index: turns.length + 1,
        seq: event.seq,
        cut: (checkpointSeq ?? event.seq) - 1,
        ...(checkpointSeq !== undefined ? { checkpointSeq } : {}),
        input: event.message.content,
      })
    }
    previous = event
  }
  return turns
}

/**
 * Why the files cannot be put back as they were at fork point `uptoSeq`, or
 * `undefined` when they can: every turn started after it needs the checkpoint
 * taken before it, because a turn without one cannot be undone and whatever it
 * changed would silently stay.
 */
export function restoreProblem(
  events: readonly SessionEvent[],
  uptoSeq: number,
): string | undefined {
  // An undo logged after the fork point that reached back before it: the fork would
  // keep the conversation of turns whose file changes are gone and stay gone.
  const undone = events.some(
    (event) =>
      event.type === 'restore' &&
      event.files.length > 0 &&
      event.seq > uptoSeq &&
      event.checkpointSeq <= uptoSeq,
  )
  if (undone) {
    return 'the file changes of a turn before that point were undone later, and an undo cannot be taken back'
  }
  const missing = turnPoints(events).filter(
    (turn) => turn.seq > uptoSeq && turn.checkpointSeq === undefined,
  )
  if (missing.length === 0) return undefined
  const names = missing.map((turn) => turn.index).join(', ')
  return `no checkpoint was recorded before turn ${names}, so what ${missing.length === 1 ? 'it' : 'they'} changed cannot be undone`
}
