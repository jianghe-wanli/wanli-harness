import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, win32 } from 'node:path'
import type { PermissionMode } from '../../../src/core/config.ts'
import type { Project, ProviderApiChoice, Settings } from '../shared/api.ts'
import { DesktopError } from './errors.ts'
import {
  checkApiKey,
  checkBaseUrl,
  checkProviderApi,
  checkModel,
  checkSettingsPatch,
  isPermissionMode,
  isTheme,
} from './validate.ts'
import { isDistroName } from './wsl.ts'
import { defaultWindowState, sanitizeWindowState } from './window-state.ts'
import type { WindowState } from './window-state.ts'

/** Encrypts for the current OS user; Electron's `safeStorage` behind an interface. */
export interface Cipher {
  /** False when no OS-backed encryption can be used; keys are then refused, not stored in the clear. */
  available(): boolean
  encrypt(text: string): Buffer
  decrypt(data: Buffer): string
}

interface Stored {
  theme: Settings['theme']
  provider: Settings['provider']
  permissionMode: PermissionMode
  wslDistro?: string
  /** Kept only when the user chose the native Windows sandbox; absent means WSL 2. */
  sandboxEngine?: 'native'
  projects: Project[]
  /** Base64 of the encrypted key of each choice of `provider.api`; `config` is the empty choice. */
  apiKeys?: Partial<Record<KeySlot, string>>
  window?: WindowState
}

const MAX_PROJECTS = 500

const KEY_SLOTS = ['config', 'openai', 'anthropic', 'gemini'] as const
type KeySlot = (typeof KEY_SLOTS)[number]

function slotOf(api: ProviderApiChoice): KeySlot {
  return api === '' ? 'config' : api
}

function isStoredKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9+/=]{1,20000}$/.test(value)
}

function defaults(): Stored {
  return {
    theme: 'system',
    provider: { api: '', baseUrl: '', model: '' },
    permissionMode: 'default',
    projects: [],
  }
}

/**
 * Settings, projects and the encrypted API keys, kept in one JSON file in the
 * user data directory. The file is read as untrusted: fields that do not
 * check out fall back to their defaults.
 */
export class SettingsStore {
  readonly #file: string
  readonly #cipher: Cipher
  readonly #platform: NodeJS.Platform
  #data: Stored

  constructor(options: { file: string; cipher: Cipher; platform?: NodeJS.Platform }) {
    this.#file = options.file
    this.#cipher = options.cipher
    this.#platform = options.platform ?? process.platform
    this.#data = this.#load()
  }

  settings(): Settings {
    const { theme, provider, permissionMode, wslDistro, sandboxEngine, apiKeys } = this.#data
    return {
      theme,
      provider: { ...provider },
      hasApiKey: apiKeys?.[slotOf(provider.api)] !== undefined,
      savedApiKeys: KEY_SLOTS.filter((slot) => apiKeys?.[slot] !== undefined).map((slot) =>
        slot === 'config' ? '' : slot,
      ),
      permissionMode,
      ...(wslDistro === undefined ? {} : { wslDistro }),
      // A settings file carried over from Windows does not turn anything on elsewhere.
      sandboxEngine: this.#platform === 'win32' && sandboxEngine === 'native' ? 'native' : 'wsl2',
    }
  }

  update(patchInput: unknown): Settings {
    const patch = checkSettingsPatch(patchInput)
    const next: Stored = { ...this.#data }
    if (patch.theme !== undefined) next.theme = patch.theme
    if (patch.provider !== undefined) next.provider = patch.provider
    if (patch.permissionMode !== undefined) next.permissionMode = patch.permissionMode
    if ('wslDistro' in patch) {
      if (patch.wslDistro === undefined) delete next.wslDistro
      else next.wslDistro = patch.wslDistro
    }
    if (patch.sandboxEngine === 'native') {
      if (this.#platform !== 'win32') {
        throw new DesktopError('invalid_argument', '原生 Windows 沙箱只能在 Windows 上使用。')
      }
      next.sandboxEngine = 'native'
    } else if (patch.sandboxEngine === 'wsl2') delete next.sandboxEngine
    this.#save(next)
    return this.settings()
  }

  windowState(): WindowState {
    return this.#data.window === undefined ? defaultWindowState() : { ...this.#data.window }
  }

  setWindowState(state: WindowState): void {
    this.#save({ ...this.#data, window: sanitizeWindowState(state) })
  }

  /** Sets or, with an empty string, removes the key of `api`; without `api`, of the one in the settings. */
  setApiKey(keyInput: unknown, apiInput?: unknown): void {
    const key = checkApiKey(keyInput)
    const slot = slotOf(
      apiInput === undefined ? this.#data.provider.api : checkProviderApi(apiInput),
    )
    const keys = { ...this.#data.apiKeys }
    if (key === '') {
      delete keys[slot]
    } else {
      if (!this.#cipher.available()) {
        throw new DesktopError(
          'no_encryption',
          '密钥没有保存：系统没有可用的安全存储来加密它（Linux 上需要正在运行的 GNOME Keyring 或 KWallet）。',
        )
      }
      keys[slot] = this.#cipher.encrypt(key).toString('base64')
    }
    const { apiKeys: _, ...rest } = this.#data
    this.#save(Object.keys(keys).length === 0 ? rest : { ...rest, apiKeys: keys })
  }

  /**
   * The key stored for the `provider.api` in the settings, in the clear, for the environment of
   * a harness process only. A key stored for another API is never the answer: it would be sent
   * to a service it was not given for.
   */
  apiKey(): string | undefined {
    const stored = this.#data.apiKeys?.[slotOf(this.#data.provider.api)]
    if (stored === undefined) return undefined
    if (!this.#cipher.available()) {
      throw new DesktopError(
        'no_encryption',
        '读不出已保存的密钥：系统的安全存储不可用。请在设置里重新填写密钥。',
      )
    }
    try {
      return this.#cipher.decrypt(Buffer.from(stored, 'base64'))
    } catch {
      throw new DesktopError('no_encryption', '已保存的密钥解密失败。请在设置里重新填写密钥。')
    }
  }

  projects(): Project[] {
    return this.#data.projects.map((project) => ({ ...project }))
  }

  project(id: string): Project {
    const project = this.#data.projects.find((candidate) => candidate.id === id)
    if (project === undefined) {
      throw new DesktopError('unknown_project', '这个项目已经不在列表里了。')
    }
    return { ...project }
  }

  /** Adds the folder, or returns the project that already has this path. */
  addProject(path: string): Project {
    const existing = this.#data.projects.find((project) => this.#samePath(project.path, path))
    if (existing !== undefined) return { ...existing }
    if (this.#data.projects.length >= MAX_PROJECTS) {
      throw new DesktopError('too_many_projects', '项目太多了，请先移除一些再添加。')
    }
    const project: Project = { id: randomUUID(), name: this.#nameOf(path), path }
    this.#save({ ...this.#data, projects: [...this.#data.projects, project] })
    return { ...project }
  }

  removeProject(id: string): void {
    const projects = this.#data.projects.filter((project) => project.id !== id)
    if (projects.length !== this.#data.projects.length) this.#save({ ...this.#data, projects })
  }

  #samePath(a: string, b: string): boolean {
    if (this.#platform !== 'win32') return a === b
    return this.#comparable(a) === this.#comparable(b)
  }

  // Drive paths ignore case. Inside a WSL distribution (a UNC path) only the host and the
  // distribution name do; the Linux part is case-sensitive.
  #comparable(path: string): string {
    const unc = /^\\\\([^\\]+)\\([^\\]+)(.*)$/s.exec(path)
    if (unc === null) return path.toLowerCase()
    return `\\\\${unc[1]!.toLowerCase()}\\${unc[2]!.toLowerCase()}${unc[3]!}`
  }

  #nameOf(path: string): string {
    const name = this.#platform === 'win32' ? win32.basename(path) : basename(path)
    return name === '' ? path : name
  }

  #load(): Stored {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.#file, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Keep what could not be read; the next save would otherwise destroy it.
        try {
          renameSync(this.#file, `${this.#file}.unreadable`)
        } catch {
          // Nothing to keep.
        }
      }
      return defaults()
    }
    return sanitize(raw)
  }

  #save(next: Stored): void {
    mkdirSync(dirname(this.#file), { recursive: true })
    const temp = `${this.#file}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, this.#file)
    this.#data = next
  }
}

function sanitize(raw: unknown): Stored {
  const data = defaults()
  if (typeof raw !== 'object' || raw === null) return data
  const source = raw as Record<string, unknown>
  if (isTheme(source.theme)) data.theme = source.theme
  if (isPermissionMode(source.permissionMode)) data.permissionMode = source.permissionMode
  if (isDistroName(source.wslDistro)) data.wslDistro = source.wslDistro
  if (source.sandboxEngine === 'native') data.sandboxEngine = 'native'
  if (typeof source.provider === 'object' && source.provider !== null) {
    const provider = source.provider as Record<string, unknown>
    data.provider = {
      // A file written before the choice existed has none: the harness configuration decides.
      api: orEmpty(() => checkProviderApi(provider.api)),
      baseUrl: orEmpty(() => checkBaseUrl(provider.baseUrl)),
      model: orEmpty(() => checkModel(provider.model)),
    }
  }
  const keys: Partial<Record<KeySlot, string>> = {}
  if (typeof source.apiKeys === 'object' && source.apiKeys !== null) {
    const stored = source.apiKeys as Record<string, unknown>
    for (const slot of KEY_SLOTS) {
      const key = Object.hasOwn(stored, slot) ? stored[slot] : undefined
      if (isStoredKey(key)) keys[slot] = key
    }
  } else if (isStoredKey(source.apiKey)) {
    // A file from when there was one key: it was in use with the API chosen in that file.
    keys[slotOf(data.provider.api)] = source.apiKey
  }
  if (Object.keys(keys).length > 0) data.apiKeys = keys
  if (Array.isArray(source.projects)) {
    for (const entry of source.projects.slice(0, MAX_PROJECTS)) {
      if (typeof entry !== 'object' || entry === null) continue
      const { id, name, path } = entry as Record<string, unknown>
      if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) continue
      if (typeof name !== 'string' || typeof path !== 'string' || path === '') continue
      if (path.length > 4096 || path.includes('\u0000')) continue
      if (data.projects.some((project) => project.id === id)) continue
      data.projects.push({ id, name: name.slice(0, 255), path })
    }
  }
  if (source.window !== undefined) {
    data.window = sanitizeWindowState(source.window)
  }
  return data
}

function orEmpty<T extends string>(check: () => T): T | '' {
  try {
    return check()
  } catch {
    return ''
  }
}
