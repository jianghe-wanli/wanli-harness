import type { Tool } from '../../core/types.ts'
import { selectSandboxBackend, type SandboxBackend } from './backend.ts'
import { backendStatus, bashTool, type BashToolOptions, type SandboxStatus } from './tool.ts'

export type { BashToolOptions, SandboxStatus } from './tool.ts'
export type { ConfinedProcess, NativeSandboxStatus } from './backend.ts'
export {
  SERVER_DATA_ENV,
  createServerLauncher,
  type ServerLaunch,
  type ServerLauncher,
  type ServerLauncherOptions,
  type ServerStart,
} from './server.ts'
export {
  NATIVE_SANDBOX_NOTICE,
  acknowledgeNativeSandbox,
  readNativeSandboxAck,
  revokeNativeSandboxAck,
  type NativeSandboxAck,
} from './mxc-ack.ts'

function backendFor(options: BashToolOptions): SandboxBackend {
  return selectSandboxBackend(
    options.platform ?? process.platform,
    {
      ...(options.bwrapPath !== undefined ? { bwrapPath: options.bwrapPath } : {}),
      ...(options.egress !== undefined ? { egress: options.egress } : {}),
    },
    {
      ...(options.sandbox.windows !== undefined ? { windows: options.sandbox.windows } : {}),
      ...(options.mxc !== undefined ? { mxc: options.mxc } : {}),
    },
  )
}

/** Returns the `bash` tool. See docs/architecture.md#toolsbash. */
export function createBashTool(options: BashToolOptions): Tool {
  return bashTool(options, backendFor(options))
}

/** Reports whether the configured sandbox can actually be applied on this host. */
export function sandboxStatus(options: BashToolOptions): Promise<SandboxStatus> {
  return backendStatus(options, backendFor(options))
}
