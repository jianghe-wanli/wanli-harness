import type { Message, SessionEvent, ToolSpec } from './types.ts'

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

/**
 * The single definition of the tool list the model is given for a session
 * log: the `tools` events applied in order. A changed tool keeps its place, a
 * new one goes last.
 */
export function projectTools(events: readonly SessionEvent[]): ToolSpec[] {
  const tools = new Map<string, ToolSpec>()
  for (const event of events) {
    if (event.type !== 'tools') continue
    for (const name of event.removed) tools.delete(name)
    for (const spec of event.added) tools.set(spec.name, spec)
  }
  return [...tools.values()]
}

/** What a `tools` event must say to turn `recorded` into `current`, or `undefined` when they agree. */
export function diffTools(
  recorded: readonly ToolSpec[],
  current: readonly ToolSpec[],
): { added: ToolSpec[]; removed: string[] } | undefined {
  const before = new Map(recorded.map((spec) => [spec.name, JSON.stringify(spec)]))
  const names = new Set(current.map((spec) => spec.name))
  const added = current.filter((spec) => before.get(spec.name) !== JSON.stringify(spec))
  const removed = recorded.map((spec) => spec.name).filter((name) => !names.has(name))
  return added.length === 0 && removed.length === 0 ? undefined : { added, removed }
}
