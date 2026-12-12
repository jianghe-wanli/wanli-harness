import type { BackgroundCommandStatus, Tool } from '../../core/types.ts'
import { BackgroundCommands, type BackgroundLimits } from './background.ts'
import { backgroundNews, backgroundTools } from './background-tools.ts'
import { selectSandboxBackend, type SandboxBackend } from './backend.ts'
import {
  backendStatus,
  bashTool,
  outputLimit,
  type BashToolOptions,
  type SandboxStatus,
} from './tool.ts'

export type { BackgroundLimits } from './background.ts'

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

/** The background commands of one harness process, as the composition root drives them. */
export interface BackgroundControl {
  /** Every background command still known, in the order they were started. */
  status(): BackgroundCommandStatus[]
  /** Stops command `id` on the user's behalf; false when there is none or it has ended. */
  stop(id: string): Promise<boolean>
  /** Stops what `sessionId` started, because its turn was interrupted. */
  abortSession(sessionId: string): Promise<void>
  /** Stops everything and refuses new commands from then on. */
  close(): Promise<void>
  /**
   * One short note for the model of `sessionId` about its commands that ended or have new output
   * since it was last told, and counts them as told. `undefined` when there is nothing new.
   * The caller puts it into text that is logged.
   */
  news(sessionId: string): string | undefined
  /** Calls `listener` whenever a command starts or ends; returns the unsubscribe function. */
  onChange(listener: () => void): () => void
}

export interface BashTools {
  /** `bash` with `background`, `bash_output` and `bash_stop`. */
  tools: Tool[]
  background: BackgroundControl
}

/** Returns `bash` with background commands, the tools that read and stop them, and their control. */
export function createBashTools(options: BashToolOptions, limits?: BackgroundLimits): BashTools {
  const commands = new BackgroundCommands(limits)
  return {
    tools: [
      bashTool(options, backendFor(options), commands),
      ...backgroundTools(commands, outputLimit(options)),
    ],
    background: {
      status: () => commands.status(),
      stop: (id) => commands.stopById(id, 'user'),
      abortSession: (sessionId) => commands.stopSession(sessionId, 'abort'),
      close: () => commands.close(),
      news: (sessionId) => backgroundNews(commands, sessionId),
      onChange: (listener) => commands.onChange(listener),
    },
  }
}

/** Reports whether the configured sandbox can actually be applied on this host. */
export function sandboxStatus(options: BashToolOptions): Promise<SandboxStatus> {
  return backendStatus(options, backendFor(options))
}
