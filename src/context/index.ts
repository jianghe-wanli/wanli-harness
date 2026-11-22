import { NotImplementedError } from '../core/errors.ts'
import type { ContextLoader } from '../core/types.ts'

export interface ContextLoaderOptions {
  /** Absolute project root. */
  projectRoot: string
  /** Harness state root (`~/.wanli`): global `AGENTS.md` and `skills/`. */
  home: string
}

/** AGENTS.md, skills and system prompt. See docs/architecture.md#context. */
export function createContextLoader(_options: ContextLoaderOptions): ContextLoader {
  throw new NotImplementedError('createContextLoader')
}
