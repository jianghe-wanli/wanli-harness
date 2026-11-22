import type { BashConfig, SandboxConfig } from '../../core/config.ts'
import { NotImplementedError } from '../../core/errors.ts'
import type { Tool } from '../../core/types.ts'

export interface BashToolOptions {
  bash: BashConfig
  sandbox: SandboxConfig
  /** Absolute project root; the writable workspace in `workspace-write`. */
  projectRoot: string
  /** Base environment for commands; defaults to `process.env`. */
  env?: Record<string, string | undefined>
  /** Variable names removed from the command environment, e.g. the API key. */
  hiddenEnv?: string[]
}

export interface SandboxStatus {
  /** True when commands will run confined. */
  active: boolean
  /** e.g. `bubblewrap`, `none`. */
  backend: string
  /** Why the sandbox is inactive or unavailable, when it is. */
  reason?: string
}

/** Returns the `bash` tool. See docs/architecture.md#toolsbash. */
export function createBashTool(_options: BashToolOptions): Tool {
  throw new NotImplementedError('createBashTool')
}

/** Reports whether the configured sandbox can actually be applied on this host. */
export async function sandboxStatus(_options: BashToolOptions): Promise<SandboxStatus> {
  throw new NotImplementedError('sandboxStatus')
}
