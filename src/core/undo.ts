import type { SessionEvent } from './types.ts'

export interface UndoTarget {
  /** Checkpoint id to restore. */
  id: string
  /** `seq` of the checkpoint event. */
  seq: number
}

/**
 * The checkpoint an undo restores: the one taken before the latest user turn
 * that has not been undone yet. Each `restore` event takes back the turn it
 * names and every later one, so repeated undos step back turn by turn.
 */
export function undoTarget(events: readonly SessionEvent[]): UndoTarget | undefined {
  const turns: UndoTarget[] = []
  for (const event of events) {
    if (event.type === 'checkpoint' && event.turnStart === true) {
      turns.push({ id: event.id, seq: event.seq })
    } else if (event.type === 'restore') {
      while (turns.length > 0 && (turns.at(-1)?.seq ?? 0) >= event.checkpointSeq) turns.pop()
    }
  }
  return turns.at(-1)
}
