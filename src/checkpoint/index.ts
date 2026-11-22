import { HarnessError } from '../core/errors.ts'
import type { Checkpointer } from '../core/types.ts'

export interface CheckpointerOptions {
  /** Absolute directory whose files are recorded. */
  projectRoot: string
  /** Absolute directory, outside the project, where checkpoints are stored. Created on demand. */
  storeDir: string
  /** Receives each non-fatal problem once, such as `git` not being installed. */
  onWarning?: (warning: string) => void
}

/** Checkpoints kept in a shadow git directory. See docs/architecture.md#checkpoint. */
export function createCheckpointer(options: CheckpointerOptions): Checkpointer {
  void options
  // Stub: records nothing until the module is implemented.
  return {
    save: async () => undefined,
    restore: async () => {
      throw new HarnessError('checkpoint_failed', 'Checkpoints are not implemented yet.')
    },
  }
}
