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
import type { PermissionMode } from '../../../src/core/config.ts'
import type { SessionEvent } from '../../../src/core/types.ts'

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

export interface Settings {
  theme: 'system' | 'light' | 'dark'
  provider: { baseUrl: string; model: string }
  /** True when an API key is stored. The key itself never reaches the renderer. */
  hasApiKey: boolean
  /** Mode new connections start in. */
  permissionMode: PermissionMode
  /** WSL distribution harness processes run in; `undefined` uses the default one. Windows only. */
  wslDistro?: string
}

export type SettingsPatch = Partial<Omit<Settings, 'hasApiKey'>>

/** A running harness process serving one session. */
export interface Connection {
  id: string
  projectId: string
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
  /** Stores the key encrypted for this OS user; an empty string removes it. */
  setApiKey(key: string): Promise<void>

  listProjects(): Promise<Project[]>
  /** Shows the folder picker. Resolves `undefined` when dismissed. */
  addProject(): Promise<Project | undefined>
  removeProject(projectId: string): Promise<void>

  /** Sessions of a project, newest first. Starts no long-lived process. */
  listSessions(projectId: string): Promise<SessionSummary[]>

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
  request<M extends Exclude<ClientMethod, 'initialize' | 'session/open'>>(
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
