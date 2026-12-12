import type { PricingConfig } from '../../../src/core/config.ts'
import type {
  EnvironmentStatus,
  NativeSandboxState,
  PricingState,
  Project,
  SandboxEngine,
  Settings,
} from '../shared/api.ts'
import { API_METHODS } from './channels.ts'
import type { ApiMethod, CallOutcome } from './channels.ts'
import type { ConnectionManager } from './connections.ts'
import { DesktopError } from './errors.ts'
import { checkId, checkPricingArg, checkPricingHome, checkWindowAction } from './validate.ts'

export interface ApiHostOptions {
  launcher: {
    environment(settings: {
      wslDistro: string | undefined
      engine?: SandboxEngine
    }): Promise<EnvironmentStatus>
    nativeSandbox(command: 'status' | 'acknowledge' | 'revoke'): Promise<NativeSandboxState>
    pricing(
      settings: { wslDistro: string | undefined; engine?: SandboxEngine },
      next?: PricingConfig,
    ): Promise<PricingState>
  }
  store: {
    settings(): Settings
    update(patch: unknown): Settings
    setApiKey(key: unknown, api?: unknown): void
    projects(): Project[]
    addProject(path: string): Project
    removeProject(id: string): void
  }
  connections: Pick<
    ConnectionManager,
    | 'connect'
    | 'request'
    | 'answer'
    | 'answerQuestion'
    | 'disconnect'
    | 'disconnectProject'
    | 'listSessions'
    | 'memory'
  >
  /** Shows the folder picker; `undefined` when dismissed. */
  pickFolder(): Promise<string | undefined>
  /**
   * Asks the user, in a window the renderer does not draw, whether to accept the
   * native sandbox notice; `true` only when they accept.
   */
  confirmNativeSandbox(notice: string): Promise<boolean>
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
    environment: () => {
      const { wslDistro, sandboxEngine } = store.settings()
      return options.launcher.environment({ wslDistro, engine: sandboxEngine })
    },
    getSettings: () => store.settings(),
    setSettings: async ([patch]) => {
      if (isRecord(patch) && patch.sandboxEngine === 'native') {
        // The renderer's word is not enough: the kernel says whether the notice is acknowledged.
        const state = await options.launcher.nativeSandbox('status')
        if (!state.available) {
          throw new DesktopError(
            'native_sandbox',
            state.unavailable ?? '原生沙箱在这台电脑上不可用。',
          )
        }
        if (!state.acknowledged) {
          throw new DesktopError(
            'native_sandbox',
            '原生 Windows 沙箱没有开启：需要先阅读并确认它的告知。',
          )
        }
      }
      const settings = store.update(patch)
      options.settingsChanged(settings)
      return settings
    },
    setApiKey: ([key, api]) => store.setApiKey(key, api),
    nativeSandbox: () => options.launcher.nativeSandbox('status'),
    acknowledgeNativeSandbox: async () => {
      const state = await options.launcher.nativeSandbox('status')
      if (!state.available || state.acknowledged) return state
      // A page that was taken over could call this without anyone having read the notice.
      if (!(await options.confirmNativeSandbox(state.notice))) return state
      return options.launcher.nativeSandbox('acknowledge')
    },
    revokeNativeSandbox: async () => {
      const state = await options.launcher.nativeSandbox('revoke')
      // Without the acknowledgement native mode refuses every command; the default works.
      if (store.settings().sandboxEngine === 'native') {
        options.settingsChanged(store.update({ sandboxEngine: 'wsl2' }))
      }
      return state
    },
    getPricing: () => {
      const { wslDistro, sandboxEngine } = store.settings()
      return options.launcher.pricing({ wslDistro, engine: sandboxEngine })
    },
    setPricing: ([pricing, where]) => {
      const next = checkPricingArg(pricing)
      const home = checkPricingHome(where)
      // Saved where the editor read them, whatever the settings say by now.
      return options.launcher.pricing(
        { wslDistro: home.distro ?? store.settings().wslDistro, engine: home.engine },
        next,
      )
    },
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
    memory: ([projectId, method, params]) => connections.memory(projectId, method, params),
    connect: ([input]) => connections.connect(input),
    request: ([connectionId, method, params]) => connections.request(connectionId, method, params),
    answer: ([connectionId, requestId, result]) =>
      connections.answer(connectionId, requestId, result),
    answerQuestion: ([connectionId, requestId, result]) =>
      connections.answerQuestion(connectionId, requestId, result),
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
