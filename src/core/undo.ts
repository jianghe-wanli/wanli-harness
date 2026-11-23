import type { CheckpointSpan, SessionEvent } from './types.ts'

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

/**
 * What the turn starting at checkpoint event `target` changed, as spans to
 * revert. Each batch of tool calls is one span, from the checkpoint before it
 * to the next one in the log, which the loop takes as soon as the batch is
 * over. What somebody else changed between batches or after the turn is in no
 * span. A batch with no checkpoint after it (the run was killed) spans up to
 * the workspace as it is now.
 */
export function undoSpans(events: readonly SessionEvent[], target: UndoTarget): CheckpointSpan[] {
  const spans: CheckpointSpan[] = []
  let last = target.id
  /** Tool calls were answered since the last checkpoint. */
  let open = false
  /** Calls the model made that have no result yet: they may have run without being logged. */
  const unanswered = new Set<string>()
  for (const event of events) {
    if (event.seq <= target.seq) continue
    if (event.type === 'restore') break
    if (event.type === 'checkpoint') {
      if (open && event.id !== last) spans.push({ from: last, to: event.id })
      open = false
      if (event.turnStart === true) return spans
      last = event.id
    } else if (event.type === 'message' && event.message.role === 'tool') {
      unanswered.delete(event.message.toolCallId)
      open = true
    } else if (event.type === 'message' && event.message.role === 'assistant') {
      for (const call of event.message.toolCalls ?? []) unanswered.add(call.id)
    }
  }
  if (open || unanswered.size > 0) spans.push({ from: last })
  return spans
}
