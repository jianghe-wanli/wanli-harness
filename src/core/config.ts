import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { HarnessError } from './errors.ts'
import type { Decision } from './types.ts'

export interface ProviderConfig {
  /** OpenAI-compatible base URL, without the `/chat/completions` suffix. */
  baseUrl: string
  /** Name of the environment variable holding the API key. */
  apiKeyEnv: string
  model: string
  contextWindow: number
  maxOutputTokens: number
  temperature?: number
  maxRetries: number
  requestTimeoutMs: number
}

/**
 * - `default`: reads allowed, writes and commands ask.
 * - `accept-edits`: writes inside the project are also allowed.
 * - `read-only`: writes and commands are denied.
 * - `yolo`: everything allowed except hard floors.
 */
export type PermissionMode = 'default' | 'accept-edits' | 'read-only' | 'yolo'

export interface PermissionRule {
  action: Decision
  /** Restricts the rule to one request kind. */
  kind?: 'read' | 'write' | 'exec'
  /** Restricts the rule to one tool name. */
  tool?: string
  /** Glob over the absolute path (read/write) or the command line (exec). */
  match: string
}

export interface PermissionsConfig {
  mode: PermissionMode
  /** Evaluated in order; the last matching rule wins. */
  rules: PermissionRule[]
}

export interface SandboxConfig {
  /** `off` runs commands unconfined. */
  mode: 'off' | 'read-only' | 'workspace-write'
  network: boolean
  /** Extra absolute directories writable in `workspace-write`. */
  writableRoots: string[]
}

export interface LimitsConfig {
  /** Model requests per turn. */
  maxSteps: number
  /** Input + output tokens per turn; 0 disables the budget. */
  maxTurnTokens: number
  /** Hard cap the loop applies to any tool result. */
  maxToolResultChars: number
}

export interface CompactionConfig {
  /** Compact when the prompt exceeds this fraction of the context window. */
  thresholdRatio: number
  /** Approximate tokens of recent history kept verbatim. */
  keepRecentTokens: number
}

export interface BashConfig {
  defaultTimeoutMs: number
  maxTimeoutMs: number
  maxOutputChars: number
}

export interface Config {
  provider: ProviderConfig
  permissions: PermissionsConfig
  sandbox: SandboxConfig
  limits: LimitsConfig
  compaction: CompactionConfig
  bash: BashConfig
}

export interface Paths {
  /** User state root: `$WANLI_HOME` or `~/.wanli`. */
  home: string
  /** Nearest ancestor of cwd containing `.git`, else cwd. */
  projectRoot: string
  /** Per-project user state, outside the project tree. */
  projectStateDir: string
  sessionsDir: string
  userConfigFile: string
  projectConfigFile: string
}

export const DEFAULT_CONFIG: Config = {
  provider: {
    baseUrl: 'https://api.deepseek.com',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    model: 'deepseek-flash',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    maxRetries: 4,
    requestTimeoutMs: 600_000,
  },
  permissions: { mode: 'default', rules: [] },
  sandbox: { mode: 'workspace-write', network: false, writableRoots: [] },
  limits: { maxSteps: 100, maxTurnTokens: 0, maxToolResultChars: 50_000 },
  compaction: { thresholdRatio: 0.8, keepRecentTokens: 20_000 },
  bash: { defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000, maxOutputChars: 30_000 },
}

type FieldType = 'string' | 'number' | 'boolean' | 'string[]' | readonly string[]

const SCHEMA: { [S in keyof Config]: Record<string, FieldType> } = {
  provider: {
    baseUrl: 'string',
    apiKeyEnv: 'string',
    model: 'string',
    contextWindow: 'number',
    maxOutputTokens: 'number',
    temperature: 'number',
    maxRetries: 'number',
    requestTimeoutMs: 'number',
  },
  permissions: { mode: ['default', 'accept-edits', 'read-only', 'yolo'] },
  sandbox: {
    mode: ['off', 'read-only', 'workspace-write'],
    network: 'boolean',
    writableRoots: 'string[]',
  },
  limits: { maxSteps: 'number', maxTurnTokens: 'number', maxToolResultChars: 'number' },
  compaction: { thresholdRatio: 'number', keepRecentTokens: 'number' },
  bash: { defaultTimeoutMs: 'number', maxTimeoutMs: 'number', maxOutputChars: 'number' },
}

/**
 * Keys a project-level file may set. A cloned repository is untrusted input:
 * it must not redirect API traffic, loosen the sandbox, or grant itself
 * permissions, so everything else is ignored with a warning.
 */
const PROJECT_ALLOWED: { [S in keyof Config]?: readonly string[] } = {
  provider: ['model', 'contextWindow', 'maxOutputTokens', 'temperature'],
  limits: ['maxSteps', 'maxTurnTokens', 'maxToolResultChars'],
  compaction: ['thresholdRatio', 'keepRecentTokens'],
  bash: ['defaultTimeoutMs', 'maxTimeoutMs', 'maxOutputChars'],
}

export type ConfigOverrides = { [S in keyof Config]?: Partial<Config[S]> }

export interface LoadedConfig {
  config: Config
  paths: Paths
  /** Non-fatal notes, e.g. ignored project-level keys. */
  warnings: string[]
}

export function findProjectRoot(cwd: string): string {
  let dir = resolve(cwd)
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return resolve(cwd)
    dir = parent
  }
}

export function resolvePaths(input: {
  cwd: string
  env?: Record<string, string | undefined>
}): Paths {
  const env = input.env ?? process.env
  const home = resolve(env.WANLI_HOME ?? join(homedir(), '.wanli'))
  const projectRoot = findProjectRoot(input.cwd)
  const projectKey = createHash('sha256').update(projectRoot).digest('hex').slice(0, 16)
  return {
    home,
    projectRoot,
    projectStateDir: join(home, 'projects', projectKey),
    sessionsDir: join(home, 'sessions'),
    userConfigFile: join(home, 'config.yaml'),
    projectConfigFile: join(projectRoot, '.wanli', 'config.yaml'),
  }
}

export function loadConfig(input: {
  cwd: string
  env?: Record<string, string | undefined>
  overrides?: ConfigOverrides
}): LoadedConfig {
  const paths = resolvePaths(input)
  const config = structuredClone(DEFAULT_CONFIG)
  const warnings: string[] = []

  const userRaw = readConfigFile(paths.userConfigFile)
  if (userRaw !== undefined) applyRaw(config, userRaw, paths.userConfigFile, 'user', warnings)

  const projectRaw = readConfigFile(paths.projectConfigFile)
  if (projectRaw !== undefined) {
    applyRaw(config, projectRaw, paths.projectConfigFile, 'project', warnings)
  }

  if (input.overrides !== undefined) {
    applyRaw(config, input.overrides, 'overrides', 'user', warnings)
  }
  return { config, paths, warnings }
}

function readConfigFile(file: string): unknown {
  if (!existsSync(file)) return undefined
  try {
    return parseYaml(readFileSync(file, 'utf8')) ?? {}
  } catch (error) {
    throw new HarnessError('config_invalid', `${file}: cannot parse YAML`, { cause: error })
  }
}

function applyRaw(
  config: Config,
  raw: unknown,
  source: string,
  trust: 'user' | 'project',
  warnings: string[],
): void {
  const root = expectObject(raw, source)
  for (const [sectionName, sectionRaw] of Object.entries(root)) {
    if (!(sectionName in SCHEMA)) {
      throw new HarnessError('config_invalid', `${source}: unknown section "${sectionName}"`)
    }
    const section = sectionName as keyof Config
    const where = `${source}: ${section}`
    const values = expectObject(sectionRaw, where)
    const target = config[section] as unknown as Record<string, unknown>

    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) continue
      if (section === 'permissions' && key === 'rules') {
        const rules = parseRules(value, where)
        if (trust === 'project') {
          const kept = rules.filter((rule) => rule.action !== 'allow')
          if (kept.length !== rules.length) {
            warnings.push(`${where}.rules: ignored allow rules from the project file`)
          }
          config.permissions.rules.push(...kept)
        } else {
          config.permissions.rules.push(...rules)
        }
        continue
      }
      const type = SCHEMA[section][key]
      if (type === undefined) {
        throw new HarnessError('config_invalid', `${where}: unknown key "${key}"`)
      }
      if (trust === 'project' && !(PROJECT_ALLOWED[section] ?? []).includes(key)) {
        warnings.push(`${where}.${key}: ignored, not settable from the project file`)
        continue
      }
      target[key] = coerce(value, type, `${where}.${key}`)
    }
  }
}

function parseRules(raw: unknown, where: string): PermissionRule[] {
  if (!Array.isArray(raw)) {
    throw new HarnessError('config_invalid', `${where}.rules must be a list`)
  }
  return raw.map((entry, index) => {
    const at = `${where}.rules[${index}]`
    const object = expectObject(entry, at)
    for (const key of Object.keys(object)) {
      if (!['action', 'kind', 'tool', 'match'].includes(key)) {
        throw new HarnessError('config_invalid', `${at}: unknown key "${key}"`)
      }
    }
    const rule: PermissionRule = {
      action: coerce(object.action, ['allow', 'ask', 'deny'], `${at}.action`) as Decision,
      match: coerce(object.match, 'string', `${at}.match`) as string,
    }
    if (object.kind !== undefined) {
      rule.kind = coerce(
        object.kind,
        ['read', 'write', 'exec'],
        `${at}.kind`,
      ) as PermissionRule['kind']
    }
    if (object.tool !== undefined) rule.tool = coerce(object.tool, 'string', `${at}.tool`) as string
    return rule
  })
}

function coerce(value: unknown, type: FieldType, where: string): unknown {
  const fail = (expected: string): never => {
    throw new HarnessError('config_invalid', `${where} must be ${expected}`)
  }
  if (type === 'string') return typeof value === 'string' ? value : fail('a string')
  if (type === 'boolean') return typeof value === 'boolean' ? value : fail('a boolean')
  if (type === 'number') {
    return typeof value === 'number' && Number.isFinite(value) ? value : fail('a number')
  }
  if (type === 'string[]') {
    return Array.isArray(value) && value.every((item) => typeof item === 'string')
      ? value
      : fail('a list of strings')
  }
  return typeof value === 'string' && type.includes(value)
    ? value
    : fail(`one of ${type.join(', ')}`)
}

function expectObject(raw: unknown, where: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new HarnessError('config_invalid', `${where} must be a mapping`)
  }
  return raw as Record<string, unknown>
}
