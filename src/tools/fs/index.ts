import { NotImplementedError } from '../../core/errors.ts'
import type { Tool } from '../../core/types.ts'

export interface FsToolsOptions {
  /** Absolute project root, used for relative display paths and ignore files. */
  projectRoot: string
}

/** Returns `read`, `write`, `edit`, `grep`, `glob`. See docs/architecture.md#toolsfs. */
export function createFsTools(_options: FsToolsOptions): Tool[] {
  throw new NotImplementedError('createFsTools')
}
