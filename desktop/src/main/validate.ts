import type { ClientMethod, ClientMethods } from '../../../src/core/protocol.ts'
import type { PermissionMode } from '../../../src/core/config.ts'
import type { ApprovalAnswer } from '../../../src/core/types.ts'
import type { SandboxEngine, SettingsPatch } from '../shared/api.ts'
import { DesktopError } from './errors.ts'
import { isDistroName } from './wsl.ts'

/**
 * Checks of values that cross a trust boundary: IPC arguments of the
 * renderer and the settings file. Each returns a fresh value holding only
 * the checked fields, or throws.
 */

const MODES: readonly PermissionMode[] = ['default', 'accept-edits', 'read-only', 'yolo']
const THEMES = ['system', 'light', 'dark'] as const
const MAX_INPUT_CHARS = 2_000_000
const MAX_FEEDBACK_CHARS = 20_000
const MAX_KEY_CHARS = 4096

function invalid(what: string): DesktopError {
  return new DesktopError('invalid_argument', `Invalid ${what}.`)
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(what)
  return value as Record<string, unknown>
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid(`${what}: unknown field "${key.slice(0, 40)}"`)
  }
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value)
}

export function isSandboxEngine(value: unknown): value is SandboxEngine {
  return value === 'wsl2' || value === 'native'
}

export function isTheme(value: unknown): value is (typeof THEMES)[number] {
  return typeof value === 'string' && (THEMES as readonly string[]).includes(value)
}

/** Ids this process hands out are UUIDs. */
export function checkId(value: unknown, what: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/.test(value)) throw invalid(what)
  return value
}

/** Session ids come from the harness; they end up in a JSON string, never in a command line. */
export function checkSessionId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw invalid('session id')
  }
  return value
}

/** Empty means "use what the harness is configured with". */
export function checkBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2000) throw invalid('provider address')
  const text = value.trim()
  if (text === '') return ''
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new DesktopError('invalid_argument', '接口地址不是一个网址。')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new DesktopError('invalid_argument', '接口地址必须以 https:// 或 http:// 开头。')
  }
  if (url.username !== '' || url.password !== '') {
    throw new DesktopError(
      'invalid_argument',
      '接口地址里不能带用户名或密码，密钥请填在“API 密钥”里。',
    )
  }
  if (hasControl(text)) throw invalid('provider address')
  return text
}

/** Empty means "use what the harness is configured with". Becomes the value of `--model`. */
export function checkModel(value: unknown): string {
  if (typeof value !== 'string' || value.length > 200) throw invalid('model name')
  const text = value.trim()
  if (text === '') return ''
  if (text.startsWith('-') || hasControl(text)) throw invalid('model name')
  return text
}

export function checkSettingsPatch(value: unknown): SettingsPatch {
  const raw = record(value, 'settings')
  onlyKeys(raw, ['theme', 'provider', 'permissionMode', 'wslDistro', 'sandboxEngine'], 'settings')
  const patch: SettingsPatch = {}
  if (raw.theme !== undefined) {
    if (!isTheme(raw.theme)) throw invalid('theme')
    patch.theme = raw.theme
  }
  if (raw.provider !== undefined) {
    const provider = record(raw.provider, 'provider settings')
    onlyKeys(provider, ['baseUrl', 'model'], 'provider settings')
    patch.provider = {
      baseUrl: checkBaseUrl(provider.baseUrl),
      model: checkModel(provider.model),
    }
  }
  if (raw.permissionMode !== undefined) {
    if (!isPermissionMode(raw.permissionMode)) throw invalid('permission mode')
    patch.permissionMode = raw.permissionMode
  }
  if ('wslDistro' in raw) {
    // An explicit `undefined` (or an empty name) goes back to the default distribution.
    if (raw.wslDistro === undefined || raw.wslDistro === '') patch.wslDistro = undefined
    else if (isDistroName(raw.wslDistro)) patch.wslDistro = raw.wslDistro
    else throw invalid('WSL distribution name')
  }
  if (raw.sandboxEngine !== undefined) {
    if (!isSandboxEngine(raw.sandboxEngine)) throw invalid('sandbox engine')
    patch.sandboxEngine = raw.sandboxEngine
  }
  return patch
}

export function checkApiKey(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_KEY_CHARS) throw invalid('API key')
  const key = value.trim()
  if (hasControl(key)) {
    throw new DesktopError('invalid_argument', 'API 密钥里有换行或控制字符。')
  }
  return key
}

export function checkConnectInput(value: unknown): {
  projectId: string
  sessionId?: string
  mode?: PermissionMode
} {
  const raw = record(value, 'connect input')
  onlyKeys(raw, ['projectId', 'sessionId', 'mode'], 'connect input')
  if (raw.mode !== undefined && !isPermissionMode(raw.mode)) throw invalid('permission mode')
  return {
    projectId: checkId(raw.projectId, 'project id'),
    sessionId: checkSessionId(raw.sessionId),
    mode: raw.mode,
  }
}

export type RendererMethod = Exclude<ClientMethod, 'initialize' | 'session/open'>

/** The request methods a renderer may send, and their parameters rebuilt from checked fields. */
export function checkRequest(
  method: unknown,
  params: unknown,
): { method: RendererMethod; params: ClientMethods[RendererMethod]['params'] } {
  if (typeof method !== 'string') throw invalid('method')
  const raw = params === undefined ? {} : record(params, 'parameters')
  switch (method) {
    case 'session/list':
      onlyKeys(raw, ['all'], 'parameters')
      if (raw.all !== undefined && typeof raw.all !== 'boolean') throw invalid('parameters')
      return { method, params: raw.all === undefined ? {} : { all: raw.all } }
    case 'turn/run':
      onlyKeys(raw, ['input'], 'parameters')
      if (typeof raw.input !== 'string' || raw.input.length > MAX_INPUT_CHARS) {
        throw invalid('parameters')
      }
      return { method, params: { input: raw.input } }
    case 'session/fork': {
      onlyKeys(raw, ['uptoSeq', 'restoreFiles'], 'parameters')
      const { uptoSeq, restoreFiles } = raw
      if (uptoSeq !== undefined && (!Number.isSafeInteger(uptoSeq) || (uptoSeq as number) < 0)) {
        throw invalid('parameters')
      }
      if (restoreFiles !== undefined && typeof restoreFiles !== 'boolean') {
        throw invalid('parameters')
      }
      if (restoreFiles === true && uptoSeq === undefined) throw invalid('parameters')
      return {
        method,
        params: {
          ...(uptoSeq !== undefined ? { uptoSeq: uptoSeq as number } : {}),
          ...(restoreFiles !== undefined ? { restoreFiles } : {}),
        },
      }
    }
    case 'turn/abort':
    case 'session/undo':
    case 'session/compact':
    case 'status/get':
      onlyKeys(raw, [], 'parameters')
      return { method, params: {} }
    default:
      throw new DesktopError('invalid_argument', 'This method cannot be sent from the interface.')
  }
}

export function checkRequestId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw invalid('request id')
  return value
}

export function checkApprovalAnswer(value: unknown): ApprovalAnswer {
  const raw = record(value, 'answer')
  onlyKeys(raw, ['decision', 'remember', 'feedback'], 'answer')
  if (raw.decision !== 'allow' && raw.decision !== 'deny') throw invalid('answer')
  const answer: ApprovalAnswer = { decision: raw.decision }
  if (raw.remember !== undefined) {
    if (raw.remember !== 'session' && raw.remember !== 'project') throw invalid('answer')
    answer.remember = raw.remember
  }
  if (raw.feedback !== undefined) {
    if (typeof raw.feedback !== 'string' || raw.feedback.length > MAX_FEEDBACK_CHARS) {
      throw invalid('answer')
    }
    answer.feedback = raw.feedback
  }
  return answer
}

export function checkWindowAction(value: unknown): 'minimize' | 'toggle-maximize' | 'close' {
  if (value !== 'minimize' && value !== 'toggle-maximize' && value !== 'close') {
    throw invalid('window action')
  }
  return value
}

function hasControl(text: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(text)
}
