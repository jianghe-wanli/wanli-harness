import type { EnvironmentStatus, Project, Settings } from '../shared/api.ts'
import { API_METHODS } from './channels.ts'
import type { ApiMethod, CallOutcome } from './channels.ts'
import type { ConnectionManager } from './connections.ts'
import { DesktopError } from './errors.ts'
import { checkId, checkWindowAction } from './validate.ts'

export interface ApiHostOptions {
  launcher: { environment(settings: { wslDistro: string | undefined }): Promise<EnvironmentStatus> }
  store: {
    settings(): Settings
    update(patch: unknown): Settings
    setApiKey(key: unknown): void
    projects(): Project[]
    addProject(path: string): Project
    removeProject(id: string): void
  }
  connections: Pick<
    ConnectionManager,
    'connect' | 'request' | 'answer' | 'disconnect' | 'disconnectProject' | 'listSessions'
  >
  /** Shows the folder picker; `undefined` when dismissed. */
  pickFolder(): Promise<string | undefined>
  windowControl(action: 'minimize' | 'toggle-maximize' | 'close'): void
  /** Called after settings changed, e.g. to apply the theme. */
  settingsChanged(settings: Settings): void
  /** Where unexpected errors are reported; never receives secrets. */
  log(text: string): void
}

/**
 * The main-process side of `DesktopApi`: takes a method name and arguments
 * as the renderer sent them, checks them and runs the method. Never throws.
 */
export function createApiHost(
  options: ApiHostOptions,
): (method: unknown, args: unknown) => Promise<CallOutcome> {
  const { store, connections } = options

  const methods: Record<ApiMethod, (args: unknown[]) => unknown> = {
    environment: () => options.launcher.environment({ wslDistro: store.settings().wslDistro }),
    getSettings: () => store.settings(),
    setSettings: ([patch]) => {
      const settings = store.update(patch)
      options.settingsChanged(settings)
      return settings
    },
    setApiKey: ([key]) => store.setApiKey(key),
    listProjects: () => store.projects(),
    addProject: async () => {
      const path = await options.pickFolder()
      return path === undefined ? undefined : store.addProject(path)
    },
    removeProject: async ([projectId]) => {
      const id = checkId(projectId, 'project id')
      await connections.disconnectProject(id)
      store.removeProject(id)
    },
    listSessions: ([projectId]) => connections.listSessions(projectId),
    connect: ([input]) => connections.connect(input),
    request: ([connectionId, method, params]) => connections.request(connectionId, method, params),
    answer: ([connectionId, requestId, result]) =>
      connections.answer(connectionId, requestId, result),
    disconnect: ([connectionId]) => connections.disconnect(connectionId),
    windowControl: ([action]) => options.windowControl(checkWindowAction(action)),
  }

  return async (method, args) => {
    try {
      if (typeof method !== 'string' || !(API_METHODS as readonly string[]).includes(method)) {
        throw new DesktopError('invalid_argument', 'Unknown method.')
      }
      if (!Array.isArray(args) || args.length > 3) {
        throw new DesktopError('invalid_argument', 'Invalid arguments.')
      }
      return { ok: true, value: await methods[method as ApiMethod](args) }
    } catch (error) {
      if (error instanceof DesktopError) return { ok: false, message: error.message }
      options.log(
        `unexpected error in ${String(method)}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      )
      return { ok: false, message: '出现了内部错误，详情见应用日志。' }
    }
  }
}
