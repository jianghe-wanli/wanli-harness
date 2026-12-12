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
 * revert. A span runs from a checkpoint taken right before tool calls ran to
 * the next checkpoint in the log, which the loop takes as soon as they are
 * over or have to wait for a person. A checkpoint marked `background` starts a
 * span as well, the turn's first one included: a background command was
 * running and may write at any time, also after the turn. What somebody else
 * changed outside the spans is in none. A span with no checkpoint after it
 * (the run was killed, or a background command is still running) reaches up to
 * the workspace as it is now.
 */
export function undoSpans(events: readonly SessionEvent[], target: UndoTarget): CheckpointSpan[] {
  const start = events.find((event) => event.seq === target.seq)
  if (start?.type !== 'checkpoint' || start.beforeTools === undefined) {
    return legacySpans(events, target)
  }
  const spans: CheckpointSpan[] = []
  let from = start.background === true ? start.id : undefined
  for (const event of events) {
    if (event.seq <= target.seq) continue
    if (event.type === 'restore') break
    if (event.type !== 'checkpoint') continue
    if (from !== undefined && event.id !== from) spans.push({ from, to: event.id })
    from = undefined
    if (event.turnStart === true) return spans
    if (event.beforeTools === true || event.background === true) from = event.id
  }
  if (from !== undefined) spans.push({ from })
  return spans
}

/**
 * Spans of a turn logged before checkpoints said whether tool calls follow.
 * There is one before each batch, unless the files had not changed since the
 * one before, and none after: a batch ran from the last checkpoint before its
 * results to the next one. Calls without a result may have run, too.
 */
function legacySpans(events: readonly SessionEvent[], target: UndoTarget): CheckpointSpan[] {
  const spans: CheckpointSpan[] = []
  let last = target.id
  let open = false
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
