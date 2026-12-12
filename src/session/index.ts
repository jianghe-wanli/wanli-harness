import type { Compactor, SessionStore } from '../core/types.ts'
import { createIncrementalCompactor, type CompactorOptions } from './compaction.ts'
import { acquireWriterLock } from './lock.ts'
import { createJsonlSessionStore, type SessionStoreOptions } from './store.ts'

export {
  rebuildSummaryRequests,
  type CompactorOptions,
  type RebuiltSummaryRequest,
} from './compaction.ts'
export { probeLock, type LockHolder, type LockState } from './lock.ts'
export { SESSION_FORMAT_VERSION, type SessionStoreOptions } from './store.ts'

/** JSONL session store. See docs/architecture.md#session. */
export function createSessionStore(options: SessionStoreOptions): SessionStore {
  return createJsonlSessionStore(options)
}

/** Threshold-triggered incremental summariser. See docs/architecture.md#session. */
export function createCompactor(options: CompactorOptions): Compactor {
  return createIncrementalCompactor(options)
}

/**
 * Takes the lock file at `path` for `what` (used in messages), as a session
 * takes its writer lock: throws `HarnessError('session_locked')` while a live
 * process holds it and takes over one whose holder is gone.
 */
export async function acquireLock(
  path: string,
  what: string,
): Promise<{ release(): Promise<void> }> {
  return acquireWriterLock(path, what, () => new Date())
}
