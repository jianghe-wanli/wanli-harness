import type { ClientMethod, ClientMethods } from '../../../src/core/protocol.ts'
import type { PermissionMode, PricingConfig } from '../../../src/core/config.ts'
import type {
  ApprovalAnswer,
  BackgroundCommandStatus,
  LspServerStatus,
} from '../../../src/core/types.ts'
import type {
  MemoryMethod,
  PricingHome,
  ProviderApiChoice,
  SandboxEngine,
  SettingsPatch,
} from '../shared/api.ts'
import { checkPricing, PricingProblem } from '../shared/pricing.ts'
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
/** A skill is named, never given as a path; the kernel checks both again. */
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_SKILL_ARGS_CHARS = 100_000
const MAX_FEEDBACK_CHARS = 20_000
const MAX_KEY_CHARS = 4096
const MAX_SERVER_NAME_CHARS = 200
const BACKGROUND_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_BACKGROUND_COMMANDS = 256
const MAX_LSP_SERVERS = 64
const MAX_LSP_EXTENSIONS = 64
const MAX_LSP_ERROR_CHARS = 2000
const MAX_BACKGROUND_COMMAND_CHARS = 2000
const MAX_MEMORY_CHARS = 256 * 1024
const TOPIC_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/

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

const PROVIDER_APIS: readonly ProviderApiChoice[] = ['', 'openai', 'anthropic', 'gemini']

/** Empty means "use what the harness is configured with". Becomes the value of `--api`. */
export function checkProviderApi(value: unknown): ProviderApiChoice {
  const api = PROVIDER_APIS.find((known) => known === value)
  if (api === undefined) throw invalid('provider API')
  return api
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
    onlyKeys(provider, ['api', 'baseUrl', 'model'], 'provider settings')
    patch.provider = {
      api: checkProviderApi(provider.api),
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

/** Requests of a session's connection. Memory has its own entry, `checkMemoryRequest`. */
export type RendererMethod = Exclude<ClientMethod, 'initialize' | 'session/open' | MemoryMethod>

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
    case 'mcp/reconnect': {
      onlyKeys(raw, ['server'], 'parameters')
      const { server } = raw
      if (server === undefined) return { method, params: {} }
      if (typeof server !== 'string' || server === '' || server.length > MAX_SERVER_NAME_CHARS) {
        throw invalid('parameters')
      }
      return { method, params: { server } }
    }
    case 'lsp/restart': {
      onlyKeys(raw, ['server'], 'parameters')
      const { server } = raw
      if (server === undefined) return { method, params: {} }
      if (typeof server !== 'string' || server === '' || server.length > MAX_SERVER_NAME_CHARS) {
        throw invalid('parameters')
      }
      return { method, params: { server } }
    }
    case 'background/stop':
      onlyKeys(raw, ['id'], 'parameters')
      if (typeof raw.id !== 'string' || !BACKGROUND_ID.test(raw.id)) throw invalid('parameters')
      return { method, params: { id: raw.id } }
    case 'skill/expand': {
      onlyKeys(raw, ['name', 'arguments'], 'parameters')
      const { name } = raw
      const args = raw.arguments
      if (typeof name !== 'string' || !SKILL_NAME.test(name)) throw invalid('parameters')
      if (args !== undefined && (typeof args !== 'string' || args.length > MAX_SKILL_ARGS_CHARS)) {
        throw invalid('parameters')
      }
      return { method, params: { name, ...(args !== undefined ? { arguments: args } : {}) } }
    }
    case 'skill/list':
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

/**
 * A memory request of the renderer, rebuilt from checked fields: a scope and a
 * topic name, never a path. The kernel checks all of it again; this keeps a
 * page that was taken over from sending it anything else.
 */
export function checkMemoryRequest(
  method: unknown,
  params: unknown,
): { [M in MemoryMethod]: { method: M; params: ClientMethods[M]['params'] } }[MemoryMethod] {
  if (
    method !== 'memory/list' &&
    method !== 'memory/read' &&
    method !== 'memory/write' &&
    method !== 'memory/delete'
  ) {
    throw new DesktopError('invalid_argument', 'This is not a memory request.')
  }
  const raw = params === undefined ? {} : record(params, 'parameters')
  if (method === 'memory/list') {
    onlyKeys(raw, [], 'parameters')
    return { method, params: {} }
  }
  const allowed = {
    'memory/read': ['scope', 'topic'],
    'memory/write': ['scope', 'topic', 'content', 'ifRevision'],
    'memory/delete': ['scope', 'topic', 'ifRevision'],
  } as const
  onlyKeys(raw, allowed[method], 'parameters')
  const { scope, topic, content, ifRevision } = raw
  if (scope !== 'user' && scope !== 'project') throw invalid('memory scope')
  if (topic !== undefined && (typeof topic !== 'string' || !TOPIC_NAME.test(topic))) {
    throw new DesktopError(
      'invalid_argument',
      '主题名只能用小写字母、数字和连字符，以字母或数字开头，最长 64 个字符。',
    )
  }
  if (
    ifRevision !== undefined &&
    ifRevision !== null &&
    (typeof ifRevision !== 'string' || !/^[0-9a-f]{64}$/.test(ifRevision))
  ) {
    throw invalid('memory revision')
  }
  const target: { scope: 'user' | 'project'; topic?: string } = {
    scope,
    ...(topic !== undefined ? { topic } : {}),
  }
  const expected = ifRevision !== undefined ? { ifRevision } : {}
  if (method === 'memory/read') return { method, params: target }
  if (method === 'memory/delete') return { method, params: { ...target, ...expected } }
  if (typeof content !== 'string' || content.length > MAX_MEMORY_CHARS) {
    throw new DesktopError('invalid_argument', '记忆内容太长。')
  }
  return { method, params: { ...target, content, ...expected } }
}

export function checkRequestId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw invalid('request id')
  return value
}

/** As the kernel's `ask_user` tool: longer answers are cut there anyway. */
const MAX_QUESTION_ANSWER_CHARS = 10_000

export function checkQuestionAnswer(value: unknown): { answer: string } | { declined: true } {
  const raw = record(value, 'answer')
  if (raw.declined !== undefined) {
    onlyKeys(raw, ['declined'], 'answer')
    if (raw.declined !== true) throw invalid('answer')
    return { declined: true }
  }
  onlyKeys(raw, ['answer'], 'answer')
  if (
    typeof raw.answer !== 'string' ||
    raw.answer.trim() === '' ||
    raw.answer.length > MAX_QUESTION_ANSWER_CHARS
  ) {
    throw invalid('answer')
  }
  return { answer: raw.answer }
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const BACKGROUND_STATES = ['running', 'exited', 'stopped'] as const
const STOPPED_BY = ['model', 'user', 'abort', 'close'] as const

/**
 * The list of a `background/changed` notification, rebuilt from checked fields, or `undefined`
 * when it is not one. The command text is the model's; it is cut to what a list row can show.
 */
export function checkBackground(value: unknown): BackgroundCommandStatus[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_BACKGROUND_COMMANDS) return undefined
  const list: BackgroundCommandStatus[] = []
  for (const raw of value) {
    if (!isRecord(raw)) return undefined
    const { id, sessionId, command, state, startedAt, endedAt, exitCode, signal, stoppedBy } = raw
    if (typeof id !== 'string' || !BACKGROUND_ID.test(id)) return undefined
    if (typeof sessionId !== 'string' || typeof command !== 'string') return undefined
    if (typeof startedAt !== 'string') return undefined
    const known = BACKGROUND_STATES.find((name) => name === state)
    if (known === undefined) return undefined
    const by = STOPPED_BY.find((name) => name === stoppedBy)
    list.push({
      id,
      sessionId,
      command: command.slice(0, MAX_BACKGROUND_COMMAND_CHARS),
      state: known,
      startedAt,
      ...(typeof endedAt === 'string' ? { endedAt } : {}),
      ...(typeof exitCode === 'number' ? { exitCode } : {}),
      ...(typeof signal === 'string' ? { signal } : {}),
      ...(by !== undefined ? { stoppedBy: by } : {}),
    })
  }
  return list
}

const LSP_STATES = ['idle', 'starting', 'ready', 'failed', 'disabled'] as const

/** The list of an `lsp/changed` notification, rebuilt from checked fields, or `undefined` when it is not one. */
export function checkLsp(value: unknown): LspServerStatus[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_LSP_SERVERS) return undefined
  const list: LspServerStatus[] = []
  for (const raw of value) {
    if (!isRecord(raw)) return undefined
    const { name, state, extensions, error, sandbox } = raw
    if (typeof name !== 'string' || name === '' || name.length > MAX_SERVER_NAME_CHARS) {
      return undefined
    }
    const known = LSP_STATES.find((each) => each === state)
    if (known === undefined) return undefined
    if (!Array.isArray(extensions) || extensions.some((each) => typeof each !== 'string')) {
      return undefined
    }
    if (sandbox !== 'sandboxed' && sandbox !== 'unconfined') return undefined
    list.push({
      name,
      state: known,
      extensions: extensions.slice(0, MAX_LSP_EXTENSIONS).map((each) => String(each).slice(0, 32)),
      ...(typeof error === 'string' ? { error: error.slice(0, MAX_LSP_ERROR_CHARS) } : {}),
      sandbox,
    })
  }
  return list
}

/** Prices as the renderer sent them: only known fields, numbers in range, names without control characters. */
/** Where prices were read from, as the renderer hands it back: nothing but an engine and a distribution name. */
export function checkPricingHome(value: unknown): PricingHome {
  const raw = record(value, 'pricing home')
  const home: PricingHome = {}
  if (raw.engine !== undefined) {
    if (!isSandboxEngine(raw.engine)) throw invalid('pricing home')
    home.engine = raw.engine
  }
  if (raw.distro !== undefined) {
    if (typeof raw.distro !== 'string' || !isDistroName(raw.distro)) throw invalid('pricing home')
    home.distro = raw.distro
  }
  return home
}

export function checkPricingArg(value: unknown): PricingConfig {
  try {
    return checkPricing(value)
  } catch (error) {
    if (error instanceof PricingProblem) throw new DesktopError('invalid_argument', error.message)
    throw error
  }
}
