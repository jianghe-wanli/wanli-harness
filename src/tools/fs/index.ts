import { homedir } from 'node:os'
import { resolve } from 'node:path'
import type { Tool } from '../../core/types.ts'
import type { FsEnv } from './common.ts'
import { createEditTool } from './edit.ts'
import { createGlobTool } from './glob.ts'
import { createGrepTool } from './grep.ts'
import { resolveReal } from './paths.ts'
import { createReadTool } from './read.ts'
import { ReadTracker } from './state.ts'
import { createWriteTool } from './write.ts'

export interface FsToolsOptions {
  /** Absolute project root, used for relative display paths and ignore files. */
  projectRoot: string
  /** Directory `~` expands to. Defaults to the user's home directory. */
  homeDir?: string
  /** ripgrep executable used by `grep`; `null` forces the built-in search. Defaults to `rg`. */
  rgPath?: string | null
}

/** Returns `read`, `write`, `edit`, `grep`, `glob`. See docs/architecture.md#toolsfs. */
export function createFsTools(options: FsToolsOptions): Tool[] {
  const env: FsEnv = {
    projectRoot: resolveReal(resolve(options.projectRoot)),
    homeDir: options.homeDir ?? homedir(),
    rgPath: options.rgPath === null ? undefined : (options.rgPath ?? 'rg'),
    tracker: new ReadTracker(),
  }
  return [
    createReadTool(env),
    createWriteTool(env),
    createEditTool(env),
    createGrepTool(env),
    createGlobTool(env),
  ]
}
