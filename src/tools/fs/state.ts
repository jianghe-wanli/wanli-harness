import { createHash } from 'node:crypto'
import { fileKey } from '../../core/paths.ts'

export type Freshness = 'fresh' | 'unread' | 'stale'

export function contentHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * One per process, not per tracker: the CLI builds the tools again when the
 * permission mode changes (`/plan`, `/go`), and what a session has read must
 * survive that. A hash only ever matches content the model was shown.
 */
const SESSIONS = new Map<string, Map<string, string>>()

/** Remembers, per session, the content of each file as the model last saw it. */
export class ReadTracker {
  readonly #sessions = SESSIONS

  record(sessionId: string, realPath: string, bytes: Uint8Array): void {
    let files = this.#sessions.get(sessionId)
    if (files === undefined) {
      files = new Map()
      this.#sessions.set(sessionId, files)
    }
    files.set(fileKey(realPath), contentHash(bytes))
  }

  check(sessionId: string, realPath: string, currentBytes: Uint8Array): Freshness {
    const seen = this.#sessions.get(sessionId)?.get(fileKey(realPath))
    if (seen === undefined) return 'unread'
    return seen === contentHash(currentBytes) ? 'fresh' : 'stale'
  }
}

export function freshnessError(freshness: 'unread' | 'stale', shown: string, verb: string): string {
  return freshness === 'unread'
    ? `${shown} has not been read in this session. Read it first, then ${verb} it.`
    : `${shown} changed on disk since you last read it. Read it again, then ${verb} it.`
}
