import type { Message, SessionEvent } from './types.ts'

export const COMPACTION_SUMMARY_PREFIX =
  'Earlier conversation was compacted. Summary of everything before this point:\n\n'

/**
 * The single definition of what the model sees for a session log.
 *
 * Without compaction: every message event in order. With compaction: system
 * messages logged before the kept region, then the latest summary as a user
 * message, then every message event from `firstKeptSeq` on.
 */
export function projectMessages(events: readonly SessionEvent[]): Message[] {
  let compaction: Extract<SessionEvent, { type: 'compaction' }> | undefined
  for (const event of events) {
    if (event.type === 'compaction') compaction = event
  }

  const messages: Message[] = []
  if (compaction === undefined) {
    for (const event of events) {
      if (event.type === 'message') messages.push(event.message)
    }
    return messages
  }

  for (const event of events) {
    if (
      event.type === 'message' &&
      event.message.role === 'system' &&
      event.seq < compaction.firstKeptSeq
    ) {
      messages.push(event.message)
    }
  }
  messages.push({ role: 'user', content: COMPACTION_SUMMARY_PREFIX + compaction.summary })
  for (const event of events) {
    if (event.type === 'message' && event.seq >= compaction.firstKeptSeq) {
      messages.push(event.message)
    }
  }
  return messages
}
