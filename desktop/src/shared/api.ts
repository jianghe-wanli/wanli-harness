/**
 * The contract between the Electron main process and the renderer. The
 * preload script exposes one `DesktopApi` as `window.wanli`; the renderer
 * uses nothing else to reach outside its page. Types only.
 */
import type {
  ClientMethod,
  ClientMethods,
  ServerInfo,
  ServerMethods,
  ServerNotificationName,
  ServerNotifications,
  SessionSummary,
} from '../../../src/core/protocol.ts'
import type { PermissionMode, PricingConfig } from '../../../src/core/config.ts'
import type { SessionEvent } from '../../../src/core/types.ts'

/** The protocol requests about long-term memory; sent with `DesktopApi.memory` only. */
export type MemoryMethod = 'memory/list' | 'memory/read' | 'memory/write' | 'memory/delete'

export interface Project {
  /** Stable id chosen by the main process. */
  id: string
  /** Folder name, for display. */
  name: string
  /** The folder as the user picked it (a Windows path on Windows). */
  path: string
}

/** Whether harness processes can be started on this machine. */
export type EnvironmentStatus =
  | { ok: true; platform: 'win32' | 'linux' | 'darwin'; detail: string }
  | {
      ok: false
      platform: 'win32' | 'linux' | 'darwin'
      /** What is missing, in the user's language. */
      reason: string
      /** A command or step that fixes it, when there is one. */
      fix?: string
    }

/**
 * What confines commands on Windows. `wsl2`: bubblewrap inside a WSL 2 distribution, the default.
 * `native`: a Microsoft MXC process container on Windows itself, weaker, chosen only by the user.
 */
export type SandboxEngine = 'wsl2' | 'native'

/** Wire format of the model API, as `provider.api` of the harness; empty follows the harness configuration. */
export type ProviderApiChoice = '' | 'openai' | 'anthropic' | 'gemini'

export interface Settings {
  theme: 'system' | 'light' | 'dark'
  provider: { api: ProviderApiChoice; baseUrl: string; model: string }
  /** True when an API key is stored for `provider.api`. The key itself never reaches the renderer. */
  hasApiKey: boolean
  /** The choices of `provider.api` an API key is stored for; each has its own. */
  savedApiKeys: ProviderApiChoice[]
  /** Mode new connections start in. */
  permissionMode: PermissionMode
  /** WSL distribution harness processes run in; `undefined` uses the default one. Windows only. */
  wslDistro?: string
  /**
   * Windows only; `wsl2` elsewhere and until the user picks `native`. The main process accepts
   * `native` only while the notice is acknowledged (`DesktopApi.acknowledgeNativeSandbox`).
   */
  sandboxEngine: SandboxEngine
}

export type SettingsPatch = Partial<Omit<Settings, 'hasApiKey' | 'savedApiKeys'>>

/** The native Windows sandbox as the main process and the kernel on Windows see it. */
export interface NativeSandboxState {
  /** False where native mode cannot be chosen at all; `unavailable` says why. */
  available: boolean
  unavailable?: string
  /** Whether the notice in its current version is acknowledged, in the file the CLI uses too. */
  acknowledged: boolean
  acknowledgedAt?: string
  /** The kernel's notice, verbatim; this is the text an acknowledgement refers to. */
  notice: string
}

/** The prices of the kernel's user configuration, where harness processes run. */
export interface PricingState {
  /** Per million tokens; `models` holds the models priced on their own. All zero: no cost shown. */
  pricing: PricingConfig
  /** The file they are kept in, as a path where the kernel runs (inside WSL on the WSL 2 path). */
  file: string
  /** The engine whose user configuration this is; absent on Linux. */
  engine?: SandboxEngine
  /** The WSL distribution whose user configuration this is; only on the WSL 2 path. */
  distro?: string
}

/** Which user configuration prices are saved to: the one they were read from. */
export interface PricingHome {
  engine?: SandboxEngine
  distro?: string
}

/** A running harness process serving one session. */
export interface Connection {
  id: string
  projectId: string
  /** What the process was started under; absent on Linux, where there is no choice. */
  engine?: SandboxEngine
  /** The WSL distribution the process runs in; only on the WSL 2 path. */
  distro?: string
  info: ServerInfo
  session: SessionSummary
  events: SessionEvent[]
}

/** Something a connection sent that the renderer did not ask for. */
export type ConnectionMessage =
  | {
      [N in ServerNotificationName]: {
        kind: 'notification'
        connectionId: string
        method: N
        params: ServerNotifications[N]
      }
    }[ServerNotificationName]
  | {
      /** Answer with `DesktopApi.answer`. */
      kind: 'request'
      connectionId: string
      requestId: number
      method: 'approval/ask'
      params: ServerMethods['approval/ask']['params']
    }
  | {
      /** A question of the model. Answer with `DesktopApi.answerQuestion`. */
      kind: 'request'
      connectionId: string
      requestId: number
      method: 'question/ask'
      params: ServerMethods['question/ask']['params']
    }
  | {
      /** The process ended; the connection id is no longer valid. */
      kind: 'closed'
      connectionId: string
      /** Absent for a close the renderer asked for. */
      error?: string
    }

export interface DesktopApi {
  environment(): Promise<EnvironmentStatus>

  getSettings(): Promise<Settings>
  setSettings(patch: SettingsPatch): Promise<Settings>
  /**
   * Stores the key encrypted for this OS user, as the key of `api` (without it, of the
   * `provider.api` in the settings); an empty string removes that key.
   */
  setApiKey(key: string, api?: ProviderApiChoice): Promise<void>

  /** Reads the notice and whether it is acknowledged. Changes nothing. */
  nativeSandbox(): Promise<NativeSandboxState>
  /**
   * Records that the user accepted the notice, through the kernel's own
   * `wanli native-sandbox acknowledge`. Call only from the user's click under the full notice.
   * Does not switch the engine; `setSettings({ sandboxEngine: 'native' })` does.
   */
  acknowledgeNativeSandbox(): Promise<NativeSandboxState>
  /** Withdraws the acknowledgement and goes back to WSL 2. */
  revokeNativeSandbox(): Promise<NativeSandboxState>

  /**
   * Reads the prices the cost display uses, through the kernel's own `wanli pricing show`: the
   * `pricing` section of the user configuration of the engine in the settings. A project's
   * configuration never changes them.
   */
  getPricing(): Promise<PricingState>
  /**
   * Replaces those prices through `wanli pricing set`, which checks them again and keeps the rest
   * of the file. Rejects with a message fit for display; then nothing was written. Open
   * connections keep the prices they started with in `Connection.info`.
   */
  setPricing(pricing: PricingConfig, home: PricingHome): Promise<PricingState>

  listProjects(): Promise<Project[]>
  /** Shows the folder picker. Resolves `undefined` when dismissed. */
  addProject(): Promise<Project | undefined>
  removeProject(projectId: string): Promise<void>

  /** Sessions of a project, newest first. Starts no long-lived process. */
  listSessions(projectId: string): Promise<SessionSummary[]>

  /**
   * Long-term memory as the user sees and edits it: the user-level files and
   * those of the project. The main process checks the request and hands it to
   * a harness process, which reads and writes the files; neither the renderer
   * nor the main process touches them. A change shows in sessions created
   * afterwards, never in one that already exists. Rejects with a message fit
   * for display, e.g. when the content is over the budget.
   */
  memory<M extends MemoryMethod>(
    projectId: string,
    method: M,
    params: ClientMethods[M]['params'],
  ): Promise<ClientMethods[M]['result']>

  /**
   * Starts a harness process for the project and opens `sessionId` in it, or
   * a new session when omitted. `mode` overrides `Settings.permissionMode`.
   * Rejects with a message fit for display when the process cannot start or
   * the session is being written by another process.
   */
  connect(input: {
    projectId: string
    sessionId?: string
    mode?: PermissionMode
  }): Promise<Connection>
  /** Sends a protocol request on a connection. Rejects with the protocol error's message. */
  request<M extends Exclude<ClientMethod, 'initialize' | 'session/open' | MemoryMethod>>(
    connectionId: string,
    method: M,
    params: ClientMethods[M]['params'],
  ): Promise<ClientMethods[M]['result']>
  /** Answers a `request` message. */
  answer(
    connectionId: string,
    requestId: number,
    result: ServerMethods['approval/ask']['result'],
  ): Promise<void>
  /** Answers a `question/ask` message. It is a separate call so that an answer to a question can never be taken for an approval. */
  answerQuestion(
    connectionId: string,
    requestId: number,
    result: ServerMethods['question/ask']['result'],
  ): Promise<void>
  /** Aborts a running turn and ends the process. */
  disconnect(connectionId: string): Promise<void>
  /** Subscribes to connection messages; returns the unsubscribe function. */
  onMessage(listener: (message: ConnectionMessage) => void): () => void

  windowControl(action: 'minimize' | 'toggle-maximize' | 'close'): Promise<void>
}

declare global {
  interface Window {
    wanli: DesktopApi
  }
}
