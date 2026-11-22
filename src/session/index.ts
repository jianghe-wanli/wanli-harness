import type { CompactionConfig } from '../core/config.ts'
import { NotImplementedError } from '../core/errors.ts'
import type { Compactor, SessionStore } from '../core/types.ts'

export interface SessionStoreOptions {
  /** Directory holding one append-only JSONL file per session. */
  sessionsDir: string
}

export interface CompactorOptions {
  config: CompactionConfig
}

/** JSONL session store. See docs/architecture.md#session. */
export function createSessionStore(_options: SessionStoreOptions): SessionStore {
  throw new NotImplementedError('createSessionStore')
}

/** Threshold-triggered incremental summariser. See docs/architecture.md#session. */
export function createCompactor(_options: CompactorOptions): Compactor {
  throw new NotImplementedError('createCompactor')
}
