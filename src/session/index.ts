import type { Compactor, SessionStore } from '../core/types.ts'
import { createIncrementalCompactor, type CompactorOptions } from './compaction.ts'
import { createJsonlSessionStore, type SessionStoreOptions } from './store.ts'

export {
  rebuildSummaryRequests,
  type CompactorOptions,
  type RebuiltSummaryRequest,
  type SummaryRequestRecord,
} from './compaction.ts'
export type { LockHolder } from './lock.ts'
export { SESSION_FORMAT_VERSION, type SessionStoreOptions } from './store.ts'

/** JSONL session store. See docs/architecture.md#session. */
export function createSessionStore(options: SessionStoreOptions): SessionStore {
  return createJsonlSessionStore(options)
}

/** Threshold-triggered incremental summariser. See docs/architecture.md#session. */
export function createCompactor(options: CompactorOptions): Compactor {
  return createIncrementalCompactor(options)
}
