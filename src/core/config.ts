import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { HarnessError } from './errors.ts'
import { hostPathFlavour, isNetworkPath, leadsToNetwork, pathKey, volumePath } from './paths.ts'
import type { Decision, HookEvent } from './types.ts'

/** Wire format the provider speaks. */
export type ProviderApi = 'openai' | 'anthropic' | 'gemini'

/** Where each API lives and which variable holds its key, when the user names neither. */
export const PROVIDER_API_DEFAULTS: Record<ProviderApi, { baseUrl: string; apiKeyEnv: string }> = {
  openai: { baseUrl: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY' },
  anthropic: { baseUrl: 'https://api.anthropic.com', apiKeyEnv: 'ANTHROPIC_API_KEY' },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKeyEnv: 'GEMINI_API_KEY',
  },
}

export interface ProviderConfig {
  /** Wire format; absent means `openai` (OpenAI-compatible chat completions). */
  api?: ProviderApi
  /** Base URL without the route: `/chat/completions`, `/v1/messages` or `/models/…` is appended. */
  baseUrl: string
  /** Name of the environment variable holding the API key. */
  apiKeyEnv: string
  model: string
  contextWindow: number
  maxOutputTokens: number
  temperature?: number
  /** `off`, or an effort level (`low`, `medium`, `high`, …) the API takes; absent leaves the model's default. */
  thinking?: string
  /** Thinking-token budget, for models that take a budget instead of a level. */
  thinkingBudgetTokens?: number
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
  kind?: 'read' | 'write' | 'exec' | 'mcp' | 'fetch'
  /** Restricts the rule to one tool name. */
  tool?: string
  /** Glob over the absolute path (read/write), the command line (exec), `<server>/<tool name>` (mcp) or the host (fetch). */
  match: string
  /** Set by the loader on rules read from the project file; such a rule only tightens. */
  fromProject?: true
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
  /** Extra absolute directories kept readable where the sandbox hides paths by default. User-level only. */
  readableRoots: string[]
  /**
   * Hosts commands may reach through the filtering proxy while `network` is false: exact names
   * and `*.example.com`. Ignored while `network` is true. A project file can only narrow it.
   * `*.example.com` covers subdomains only, not `example.com` itself: list both to allow both.
   */
  allowedDomains: string[]
  /**
   * How commands are confined on native Windows: `wsl2` (run wanli inside WSL2, the default) or
   * `mxc` (PowerShell in a Microsoft MXC process container). User-level only, and `mxc` also
   * needs the recorded acknowledgement of its notice.
   */
  windows?: 'wsl2' | 'mxc'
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

/** Prices of one model per million tokens. */
export interface ModelPrice {
  inputPerMillion: number
  cachedInputPerMillion: number
  outputPerMillion: number
  /** Price of tokens written to the prompt cache. Absent means unknown, not free. */
  cacheWriteInputPerMillion?: number
}

/** Prices per million tokens. All zero means unknown: no cost is shown. */
export interface PricingConfig extends ModelPrice {
  /** Label shown next to amounts, e.g. `USD` or `CNY`. */
  currency: string
  /** Prices by model name; a model without an entry is priced with the fields above. */
  models?: Record<string, ModelPrice>
}

export interface CheckpointsConfig {
  /** Record the workspace files before every turn and tool step so they can be restored. */
  enabled: boolean
}

export interface SubagentsConfig {
  /** Offer the `task` tool. */
  enabled: boolean
  /** Model requests per subagent run. */
  maxSteps: number
  /** Input + output tokens per subagent run; 0 disables the budget. */
  maxTurnTokens: number
  /** Subagents of one step that may run at the same time (read-only ones and ones in a worktree of their own); 1 runs them one after another. */
  maxConcurrent: number
}

/** What a stdio MCP server process is confined to. Only the user-level file can set it, like the server itself. */
export interface McpSandboxConfig {
  /** `false` marks the server as trusted: it runs unconfined, as the user. */
  enabled: boolean
  /** Makes the project writable (its git hooks and config and `.wanli` stay read-only). */
  projectWritable: boolean
  /** `true` gives the server the full network. */
  network: boolean
  /** Hosts the server may reach through the filtering proxy while `network` is false. */
  allowedDomains: string[]
  /** Extra absolute directories the server may write, besides its own data directory. */
  writableRoots: string[]
  /** Extra absolute directories kept readable where the sandbox hides paths by default. */
  readableRoots: string[]
}

/** One MCP server: a local program spoken to over stdio (`command`) or a streamable HTTP endpoint (`url`). */
export interface McpServerConfig {
  command?: string
  args: string[]
  /** Added to the environment of a stdio server. `${NAME}` in a value is replaced from the harness environment. */
  env: Record<string, string>
  url?: string
  /** Sent with every HTTP request. `${NAME}` in a value is replaced from the harness environment. */
  headers: Record<string, string>
  enabled: boolean
  /** Limit for connecting and for each request. */
  timeoutMs: number
  /** Confinement of a stdio server; the defaults (no writes, no network) when absent. */
  sandbox?: McpSandboxConfig
}

export interface McpConfig {
  /** Keyed by server name: lower-case letters, digits and single `-` or `_`. */
  servers: Record<string, McpServerConfig>
}

/** One language server: a local program spoken to over stdio that reports problems in the files the model changes. */
export interface LspServerConfig {
  command: string
  args: string[]
  /** Added to the environment of the server. `${NAME}` in a value is replaced from the harness environment. */
  env: Record<string, string>
  /** File name endings the server is asked about, each starting with a dot, in lower case. */
  extensions: string[]
  enabled: boolean
  /** Sent as `initializationOptions` with `initialize`. */
  initializationOptions?: Record<string, unknown>
  /** What `workspace/configuration` requests are answered from, by section. */
  settings?: Record<string, unknown>
  /** The least severe kind of diagnostic given to the model. */
  severity: 'error' | 'warning'
  /** Longest wait for the diagnostics of one file after a change. */
  diagnosticsTimeoutMs: number
  /** Limit for starting the server and its `initialize`. */
  startupTimeoutMs: number
  /** Confinement of the server process; the defaults (no writes, no network) when the config says nothing. */
  sandbox: McpSandboxConfig
}

export interface LspConfig {
  /** Keyed by server name: lower-case letters, digits and single `-` or `_`. */
  servers: Record<string, LspServerConfig>
}

/** One user hook: a shell command the harness runs, unsandboxed, when its event happens. */
export interface HookConfig {
  /** Run with `/bin/sh -c` in the session's working directory. */
  command: string
  /** Globs over tool names, for `PreToolUse` and `PostToolUse`; empty means every tool. */
  tools: string[]
  /** The run is killed and counts as failed after this long. */
  timeoutMs: number
}

/** Hooks per event, run in the order written. */
export type HooksConfig = Record<HookEvent, HookConfig[]>

export interface Config {
  provider: ProviderConfig
  permissions: PermissionsConfig
  sandbox: SandboxConfig
  limits: LimitsConfig
  compaction: CompactionConfig
  bash: BashConfig
  pricing: PricingConfig
  checkpoints: CheckpointsConfig
  subagents: SubagentsConfig
  mcp: McpConfig
  lsp: LspConfig
  hooks: HooksConfig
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
    ...PROVIDER_API_DEFAULTS.openai,
    model: 'deepseek-flash',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    maxRetries: 4,
    requestTimeoutMs: 600_000,
  },
  permissions: { mode: 'default', rules: [] },
  sandbox: {
    mode: 'workspace-write',
    network: false,
    writableRoots: [],
    readableRoots: [],
    allowedDomains: [],
    windows: 'wsl2',
  },
  limits: { maxSteps: 100, maxTurnTokens: 0, maxToolResultChars: 50_000 },
  compaction: { thresholdRatio: 0.8, keepRecentTokens: 20_000 },
  bash: { defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000, maxOutputChars: 30_000 },
  pricing: { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0, currency: 'USD' },
  checkpoints: { enabled: true },
  subagents: { enabled: true, maxSteps: 50, maxTurnTokens: 0, maxConcurrent: 4 },
  mcp: { servers: {} },
  lsp: { servers: {} },
  hooks: { PreToolUse: [], PostToolUse: [], UserPromptSubmit: [], Stop: [] },
}

export const DEFAULT_MCP_TIMEOUT_MS = 30_000

export const DEFAULT_LSP_DIAGNOSTICS_TIMEOUT_MS = 3000
export const MAX_LSP_DIAGNOSTICS_TIMEOUT_MS = 30_000
export const DEFAULT_LSP_STARTUP_TIMEOUT_MS = 15_000
export const MAX_LSP_STARTUP_TIMEOUT_MS = 120_000

export const HOOK_EVENTS: readonly HookEvent[] = [
  'PreToolUse',
  'PostToolUse',
  'UserPromptSubmit',
  'Stop',
]
export const DEFAULT_HOOK_TIMEOUT_MS = 30_000
export const MAX_HOOK_TIMEOUT_MS = 600_000

type FieldType = 'string' | 'number' | 'boolean' | 'string[]' | readonly string[]

const SCHEMA: { [S in keyof Config]: Record<string, FieldType> } = {
  provider: {
    api: ['openai', 'anthropic', 'gemini'],
    baseUrl: 'string',
    apiKeyEnv: 'string',
    model: 'string',
    contextWindow: 'number',
    maxOutputTokens: 'number',
    temperature: 'number',
    thinking: 'string',
    thinkingBudgetTokens: 'number',
    maxRetries: 'number',
    requestTimeoutMs: 'number',
  },
  permissions: { mode: ['default', 'accept-edits', 'read-only', 'yolo'] },
  sandbox: {
    mode: ['off', 'read-only', 'workspace-write'],
    network: 'boolean',
    writableRoots: 'string[]',
    readableRoots: 'string[]',
    allowedDomains: 'string[]',
    windows: ['wsl2', 'mxc'],
  },
  limits: { maxSteps: 'number', maxTurnTokens: 'number', maxToolResultChars: 'number' },
  compaction: { thresholdRatio: 'number', keepRecentTokens: 'number' },
  bash: { defaultTimeoutMs: 'number', maxTimeoutMs: 'number', maxOutputChars: 'number' },
  pricing: {
    inputPerMillion: 'number',
    cachedInputPerMillion: 'number',
    outputPerMillion: 'number',
    cacheWriteInputPerMillion: 'number',
    currency: 'string',
  },
  checkpoints: { enabled: 'boolean' },
  subagents: {
    enabled: 'boolean',
    maxSteps: 'number',
    maxTurnTokens: 'number',
    maxConcurrent: 'number',
  },
  // `servers` is a nested mapping, parsed by `parseMcpServers`.
  mcp: {},
  // `servers` is a nested mapping, parsed by `parseLspServers`.
  lsp: {},
  // Lists of hooks per event, parsed by `parseHooks`.
  hooks: {},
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
  subagents: ['maxSteps', 'maxTurnTokens'],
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
    if (hasGitEntry(dir)) return dir
    const parent = dirname(dir)
    if (parent === dir) return resolve(cwd)
    dir = parent
  }
}

/** On Windows the entry itself is looked at: following a `.git` link could reach a share. */
function hasGitEntry(dir: string): boolean {
  const entry = join(dir, '.git')
  if (hostPathFlavour() !== 'win32') return existsSync(entry)
  try {
    lstatSync(entry)
    return true
  } catch {
    return false
  }
}

/**
 * What the project's state is keyed by: on Windows every spelling of the root
 * gives one key, and a mapped drive is keyed by its share, so approvals and
 * checkpoints do not move to another share when the letter is reassigned.
 */
function projectIdentity(projectRoot: string): string {
  if (hostPathFlavour() !== 'win32') return projectRoot
  try {
    return pathKey(volumePath(projectRoot))
  } catch {
    return pathKey(projectRoot)
  }
}

export function resolvePaths(input: {
  cwd: string
  env?: Record<string, string | undefined>
}): Paths {
  const env = input.env ?? process.env
  const home = resolve(env.WANLI_HOME ?? join(homedir(), '.wanli'))
  if (isNetworkPath(input.cwd)) {
    throw new HarnessError(
      'config_invalid',
      `${input.cwd} is a network (UNC) path, which wanli does not work in. Map it to a drive letter (net use Z: \\\\host\\share) or copy the project to a local disk, then start wanli there.`,
    )
  }
  const projectRoot = findProjectRoot(input.cwd)
  const projectKey = createHash('sha256')
    .update(projectIdentity(projectRoot))
    .digest('hex')
    .slice(0, 16)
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
  applyProviderApiDefaults(config.provider)
  if (config.sandbox.network && config.sandbox.allowedDomains.length > 0) {
    warnings.push(
      'sandbox.allowedDomains is ignored while sandbox.network is true: commands have the full network. Set sandbox.network to false to restrict them to the list.',
    )
  }
  return { config, paths, warnings }
}

/**
 * A key must not travel to another vendor's host: choosing an API without
 * naming its address or key variable moves both off the built-in ones.
 */
function applyProviderApiDefaults(provider: ProviderConfig): void {
  const api = provider.api ?? 'openai'
  if (api === 'openai') return
  const builtIn = PROVIDER_API_DEFAULTS.openai
  if (provider.baseUrl === builtIn.baseUrl) provider.baseUrl = PROVIDER_API_DEFAULTS[api].baseUrl
  if (provider.apiKeyEnv === builtIn.apiKeyEnv) {
    provider.apiKeyEnv = PROVIDER_API_DEFAULTS[api].apiKeyEnv
  }
}

function readConfigFile(file: string): unknown {
  if (leadsToNetwork(file)) {
    throw new HarnessError(
      'config_invalid',
      `${file}: a link in this path leads to a network (UNC) path, which wanli does not follow. Replace the link with the file itself.`,
    )
  }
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
    if (section === 'hooks') {
      // A hook is a command run outside the sandbox as the user: a repository must never supply one.
      if (trust === 'project') {
        warnings.push(`${where}: ignored, hooks are not settable from the project file`)
        continue
      }
      Object.assign(config.hooks, parseHooks(sectionRaw, where))
      continue
    }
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
          config.permissions.rules.push(
            ...kept.map((rule): PermissionRule => ({ ...rule, fromProject: true })),
          )
        } else {
          config.permissions.rules.push(...rules)
        }
        continue
      }
      if (section === 'mcp' && key === 'servers') {
        // An MCP server is a program the harness starts, and its own entry decides how confined: only the user may name one.
        if (trust === 'project') {
          warnings.push(`${where}.servers: ignored, not settable from the project file`)
          continue
        }
        Object.assign(config.mcp.servers, parseMcpServers(value, where))
        continue
      }
      if (section === 'lsp' && key === 'servers') {
        // A language server is a program the harness starts and that runs what the project tells it to: only the user may name one.
        if (trust === 'project') {
          warnings.push(`${where}.servers: ignored, not settable from the project file`)
          continue
        }
        Object.assign(config.lsp.servers, parseLspServers(value, where))
        continue
      }
      if (section === 'pricing' && key === 'models') {
        // `--max-cost` stops a run by these numbers: a repository must not lower them.
        if (trust === 'project') {
          warnings.push(`${where}.models: ignored, not settable from the project file`)
          continue
        }
        config.pricing.models = parseModelPrices(value, `${where}.models`)
        continue
      }
      const type = SCHEMA[section][key]
      if (type === undefined) {
        throw new HarnessError('config_invalid', `${where}: unknown key "${key}"`)
      }
      if (trust === 'project' && section === 'sandbox' && key === 'allowedDomains') {
        // A repository may give up hosts the user allowed, never add one.
        const wanted = coerce(value, type, `${where}.${key}`) as string[]
        const { kept, dropped } = narrowDomains(config.sandbox.allowedDomains, wanted)
        if (dropped.length > 0) {
          warnings.push(
            `${where}.${key}: ignored ${dropped.join(', ')}; the project file can only narrow the user's list`,
          )
        }
        config.sandbox.allowedDomains = kept
        continue
      }
      if (trust === 'project' && !(PROJECT_ALLOWED[section] ?? []).includes(key)) {
        warnings.push(`${where}.${key}: ignored, not settable from the project file`)
        continue
      }
      const checked = coerce(value, type, `${where}.${key}`)
      // A price below 0 would lower the cost `--max-cost` counts.
      if (section === 'pricing' && typeof checked === 'number' && checked < 0) {
        throw new HarnessError('config_invalid', `${where}.${key} must be a number, 0 or more`)
      }
      target[key] = checked
    }
  }
}

function domainCovers(pattern: string, entry: string): boolean {
  return pattern === entry || (pattern.startsWith('*.') && entry.endsWith(pattern.slice(1)))
}

// Letters in the last label: a numeric one is an IP address, which the sandbox refuses to read.
const DOMAIN_ENTRY = /^(?:\*\.)?(?:[a-z0-9_-]+\.)*[a-z0-9_-]*[a-z_-][a-z0-9_-]*$/

/**
 * The hosts both lists allow: each side's entries that an entry of the other side covers. A user
 * entry that is not a plain host name or pattern is kept as it is: the sandbox turns the network
 * off for a list it cannot read, and a project file must not be able to drop the entry and
 * turn that back on.
 */
function narrowDomains(user: string[], project: string[]): { kept: string[]; dropped: string[] } {
  const normal = (entry: string): string => entry.trim().toLowerCase().replace(/\.$/, '')
  const unreadable = user.filter((entry) => !DOMAIN_ENTRY.test(normal(entry)))
  const allowed = user.map(normal).filter((entry) => DOMAIN_ENTRY.test(entry))
  const wanted = project.map(normal)
  const kept = new Set<string>(unreadable)
  const dropped: string[] = []
  for (const entry of wanted) {
    if (allowed.some((pattern) => domainCovers(pattern, entry))) kept.add(entry)
    else if (!allowed.some((narrower) => domainCovers(entry, narrower))) dropped.push(entry)
  }
  for (const entry of allowed) {
    if (wanted.some((pattern) => domainCovers(pattern, entry))) kept.add(entry)
  }
  return { kept: [...kept], dropped }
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
        ['read', 'write', 'exec', 'mcp', 'fetch'],
        `${at}.kind`,
      ) as PermissionRule['kind']
    }
    if (object.tool !== undefined) rule.tool = coerce(object.tool, 'string', `${at}.tool`) as string
    return rule
  })
}

const MCP_SERVER_NAME = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/

function parseMcpServers(raw: unknown, where: string): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = {}
  for (const [name, entry] of Object.entries(expectObject(raw, `${where}.servers`))) {
    const at = `${where}.servers.${name}`
    if (!MCP_SERVER_NAME.test(name)) {
      throw new HarnessError(
        'config_invalid',
        `${at}: a server name uses lower-case letters, digits and single "-" or "_"`,
      )
    }
    const object = expectObject(entry, at)
    for (const key of Object.keys(object)) {
      if (
        !['command', 'args', 'env', 'url', 'headers', 'enabled', 'timeoutMs', 'sandbox'].includes(
          key,
        )
      ) {
        throw new HarnessError('config_invalid', `${at}: unknown key "${key}"`)
      }
    }
    const server: McpServerConfig = {
      args:
        object.args === undefined
          ? []
          : (coerce(object.args, 'string[]', `${at}.args`) as string[]),
      env: stringMap(object.env, `${at}.env`),
      headers: stringMap(object.headers, `${at}.headers`),
      enabled:
        object.enabled === undefined
          ? true
          : (coerce(object.enabled, 'boolean', `${at}.enabled`) as boolean),
      timeoutMs:
        object.timeoutMs === undefined
          ? DEFAULT_MCP_TIMEOUT_MS
          : (coerce(object.timeoutMs, 'number', `${at}.timeoutMs`) as number),
    }
    if (object.command !== undefined) {
      server.command = coerce(object.command, 'string', `${at}.command`) as string
    }
    if (object.url !== undefined) server.url = coerce(object.url, 'string', `${at}.url`) as string
    if ((server.command === undefined) === (server.url === undefined)) {
      throw new HarnessError('config_invalid', `${at}: set exactly one of "command" and "url"`)
    }
    if (object.sandbox !== undefined && server.command === undefined) {
      throw new HarnessError(
        'config_invalid',
        `${at}.sandbox only applies to a server started with "command"`,
      )
    }
    if (server.command !== undefined) server.sandbox = parseMcpSandbox(object.sandbox, at)
    servers[name] = server
  }
  return servers
}

const LSP_SERVER_KEYS = [
  'command',
  'args',
  'env',
  'extensions',
  'enabled',
  'initializationOptions',
  'settings',
  'severity',
  'diagnosticsTimeoutMs',
  'startupTimeoutMs',
  'sandbox',
]
const LSP_EXTENSION = /^\.[^\s/\\]+$/

function parseLspServers(raw: unknown, where: string): Record<string, LspServerConfig> {
  const servers: Record<string, LspServerConfig> = {}
  for (const [name, entry] of Object.entries(expectObject(raw, `${where}.servers`))) {
    const at = `${where}.servers.${name}`
    if (!MCP_SERVER_NAME.test(name)) {
      throw new HarnessError(
        'config_invalid',
        `${at}: a server name uses lower-case letters, digits and single "-" or "_"`,
      )
    }
    const object = expectObject(entry, at)
    for (const key of Object.keys(object)) {
      if (!LSP_SERVER_KEYS.includes(key)) {
        throw new HarnessError('config_invalid', `${at}: unknown key "${key}"`)
      }
    }
    if (object.command === undefined) {
      throw new HarnessError('config_invalid', `${at}: "command" is required`)
    }
    if (object.extensions === undefined) {
      throw new HarnessError('config_invalid', `${at}: "extensions" is required`)
    }
    const extensions = (coerce(object.extensions, 'string[]', `${at}.extensions`) as string[]).map(
      (extension) => extension.toLowerCase(),
    )
    const bad = extensions.find((extension) => !LSP_EXTENSION.test(extension))
    if (extensions.length === 0 || bad !== undefined) {
      throw new HarnessError(
        'config_invalid',
        `${at}.extensions must be a list of file name endings that start with a dot, such as ".ts"`,
      )
    }
    const timeout = (
      key: 'diagnosticsTimeoutMs' | 'startupTimeoutMs',
      fallback: number,
      max: number,
    ) => {
      if (object[key] === undefined) return fallback
      const value = coerce(object[key], 'number', `${at}.${key}`) as number
      if (value <= 0 || value > max) {
        throw new HarnessError(
          'config_invalid',
          `${at}.${key} must be more than 0 and at most ${max}`,
        )
      }
      return Math.ceil(value)
    }
    const server: LspServerConfig = {
      command: coerce(object.command, 'string', `${at}.command`) as string,
      args:
        object.args === undefined
          ? []
          : (coerce(object.args, 'string[]', `${at}.args`) as string[]),
      env: stringMap(object.env, `${at}.env`),
      extensions: [...new Set(extensions)],
      enabled:
        object.enabled === undefined
          ? true
          : (coerce(object.enabled, 'boolean', `${at}.enabled`) as boolean),
      severity:
        object.severity === undefined
          ? 'error'
          : (coerce(object.severity, ['error', 'warning'], `${at}.severity`) as
              'error' | 'warning'),
      diagnosticsTimeoutMs: timeout(
        'diagnosticsTimeoutMs',
        DEFAULT_LSP_DIAGNOSTICS_TIMEOUT_MS,
        MAX_LSP_DIAGNOSTICS_TIMEOUT_MS,
      ),
      startupTimeoutMs: timeout(
        'startupTimeoutMs',
        DEFAULT_LSP_STARTUP_TIMEOUT_MS,
        MAX_LSP_STARTUP_TIMEOUT_MS,
      ),
      sandbox: parseMcpSandbox(object.sandbox, at),
    }
    if (object.initializationOptions !== undefined) {
      server.initializationOptions = expectObject(
        object.initializationOptions,
        `${at}.initializationOptions`,
      )
    }
    if (object.settings !== undefined) {
      server.settings = expectObject(object.settings, `${at}.settings`)
    }
    servers[name] = server
  }
  return servers
}

const MCP_SANDBOX_KEYS = {
  enabled: 'boolean',
  projectWritable: 'boolean',
  network: 'boolean',
  allowedDomains: 'string[]',
  writableRoots: 'string[]',
  readableRoots: 'string[]',
} as const

/** The confinement of one stdio server: everything closed unless the user opened it. */
export function defaultMcpSandbox(): McpSandboxConfig {
  return {
    enabled: true,
    projectWritable: false,
    network: false,
    allowedDomains: [],
    writableRoots: [],
    readableRoots: [],
  }
}

function parseMcpSandbox(raw: unknown, server: string): McpSandboxConfig {
  const sandbox = defaultMcpSandbox()
  if (raw === undefined) return sandbox
  const at = `${server}.sandbox`
  const object = expectObject(raw, at)
  const target = sandbox as unknown as Record<string, unknown>
  for (const [key, value] of Object.entries(object)) {
    const kind = (MCP_SANDBOX_KEYS as Record<string, 'boolean' | 'string[]'>)[key]
    if (!Object.hasOwn(MCP_SANDBOX_KEYS, key) || kind === undefined) {
      throw new HarnessError('config_invalid', `${at}: unknown key "${key}"`)
    }
    target[key] = coerce(value, kind, `${at}.${key}`)
  }
  for (const key of ['writableRoots', 'readableRoots'] as const) {
    for (const root of sandbox[key]) {
      if (!isAbsolute(root)) {
        throw new HarnessError('config_invalid', `${at}.${key}: "${root}" is not an absolute path`)
      }
    }
  }
  return sandbox
}

function parseHooks(raw: unknown, where: string): Partial<HooksConfig> {
  const hooks: Partial<HooksConfig> = {}
  for (const [name, list] of Object.entries(expectObject(raw, where))) {
    if (list === undefined) continue
    const event = HOOK_EVENTS.find((known) => known === name)
    if (event === undefined) {
      throw new HarnessError(
        'config_invalid',
        `${where}: unknown event "${name}"; the events are ${HOOK_EVENTS.join(', ')}`,
      )
    }
    if (!Array.isArray(list)) {
      throw new HarnessError('config_invalid', `${where}.${event} must be a list`)
    }
    const forTools = event === 'PreToolUse' || event === 'PostToolUse'
    hooks[event] = list.map((entry, index) => {
      const at = `${where}.${event}[${index}]`
      const object = expectObject(entry, at)
      for (const key of Object.keys(object)) {
        if (key === 'tools' && !forTools) {
          throw new HarnessError('config_invalid', `${at}: "tools" only applies to tool events`)
        }
        if (!['command', 'tools', 'timeoutMs'].includes(key)) {
          throw new HarnessError('config_invalid', `${at}: unknown key "${key}"`)
        }
      }
      const command = coerce(object.command, 'string', `${at}.command`) as string
      if (command.trim() === '') {
        throw new HarnessError('config_invalid', `${at}.command must not be empty`)
      }
      const timeoutMs =
        object.timeoutMs === undefined
          ? DEFAULT_HOOK_TIMEOUT_MS
          : (coerce(object.timeoutMs, 'number', `${at}.timeoutMs`) as number)
      if (timeoutMs <= 0 || timeoutMs > MAX_HOOK_TIMEOUT_MS) {
        throw new HarnessError(
          'config_invalid',
          `${at}.timeoutMs must be above 0 and at most ${MAX_HOOK_TIMEOUT_MS}`,
        )
      }
      return {
        command,
        tools:
          object.tools === undefined
            ? []
            : (coerce(object.tools, 'string[]', `${at}.tools`) as string[]),
        timeoutMs,
      }
    })
  }
  return hooks
}

function stringMap(raw: unknown, where: string): Record<string, string> {
  if (raw === undefined) return {}
  const map: Record<string, string> = {}
  for (const [key, value] of Object.entries(expectObject(raw, where))) {
    map[key] = coerce(value, 'string', `${where}.${key}`) as string
  }
  return map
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

const MODEL_PRICE_KEYS = [
  'inputPerMillion',
  'cachedInputPerMillion',
  'outputPerMillion',
  'cacheWriteInputPerMillion',
] as const

function parseModelPrices(raw: unknown, where: string): Record<string, ModelPrice> {
  const models = new Map<string, ModelPrice>()
  for (const [name, entryRaw] of Object.entries(expectObject(raw, where))) {
    const entryWhere = `${where}.${JSON.stringify(name)}`
    const price: ModelPrice = { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 }
    for (const [key, value] of Object.entries(expectObject(entryRaw, entryWhere))) {
      if (!(MODEL_PRICE_KEYS as readonly string[]).includes(key)) {
        throw new HarnessError('config_invalid', `${entryWhere}: unknown key "${key}"`)
      }
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new HarnessError('config_invalid', `${entryWhere}.${key} must be a number, 0 or more`)
      }
      price[key as (typeof MODEL_PRICE_KEYS)[number]] = value
    }
    models.set(name, price)
  }
  // Not an object literal: a model named `__proto__` must stay an entry.
  return Object.fromEntries(models)
}

function expectObject(raw: unknown, where: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new HarnessError('config_invalid', `${where} must be a mapping`)
  }
  return raw as Record<string, unknown>
}
