import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import picomatch from 'picomatch'
import type { PermissionMode, PermissionRule, PermissionsConfig } from '../core/config.ts'
import type {
  Decision,
  PermissionEngine,
  PermissionRequest,
  PermissionVerdict,
  RememberScope,
} from '../core/types.ts'
import {
  commandFloorHit,
  compilePathFloors,
  isBlockDevice,
  pathFloorHit,
  rawFloorHit,
  type FloorHit,
  type PathAccess,
} from './floors.ts'
import {
  hostPathFlavour,
  isNetworkPath,
  pathProblem,
  sameFile,
  stripLongPathPrefix,
  toGlobPath,
} from '../core/paths.ts'
import {
  allPathForms,
  escapeGlob,
  expandHome,
  isUnder,
  pathForms,
  resolveReal,
  withoutWindowsAliases,
} from './paths.ts'
import {
  hostPathText,
  isPowerShellCommand,
  looseCommandName,
  parsePowerShell,
  powerShellReadOnlyShape,
  ruleTexts,
} from './powershell.ts'
import { isHarmlessRedirect, readOnlyShape, type ReadOnlyShape } from './readonly.ts'
import {
  answerMatchesCommand,
  describeAnswer,
  generaliseCommand,
  shellKey,
  isFetchHost,
  isMcpSubject,
  loadAnswers,
  mcpToolName,
  saveAnswers,
  withFileLock,
  upsertAnswer,
  type RememberedAnswer,
} from './remembered.ts'
import {
  WRAPPERS,
  baseName,
  commandName,
  parseShell,
  type ParsedCommand,
  type ShellRedirect,
  type SimpleCommand,
} from './shell.ts'
import { MEMORY_TOOL, memoryPlace, type MemoryDirs } from './memory.ts'
import { windowsFloorHit } from './windows.ts'

export { HARD_FLOORS } from './floors.ts'
export { POWERSHELL_READ_ONLY } from './powershell.ts'
export { WINDOWS_HARD_FLOORS } from './windows.ts'
export { READ_ONLY_COMMANDS } from './readonly.ts'
export type { MemoryDirs } from './memory.ts'
export type { RememberedAnswer } from './remembered.ts'

export interface PermissionEngineOptions {
  config: PermissionsConfig
  /** Absolute project root. */
  projectRoot: string
  /** Harness state root (`~/.wanli`); always protected from writes. */
  home: string
  /** YAML file for `project`-scope remembered answers, outside the project tree. */
  rememberedRulesFile: string
  /** The user's home directory, for `~` in paths and rules. Defaults to the OS home. */
  userHome?: string
  /**
   * The directories of the `memory` tool, inside `home`. Its requests for the
   * Markdown files there are judged by mode and approval instead of being
   * refused by the `harness-home` floor. Without it nothing is.
   */
  memory?: MemoryDirs
  /**
   * `sandbox.writableRoots` of the user's configuration: absolute directories
   * outside the project where `yolo` lets a tool write without asking, as
   * sandboxed commands can. Entries that are not absolute are ignored.
   */
  writableRoots?: readonly string[]
}

export interface RuleBasedPermissionEngine extends PermissionEngine {
  /** Remembered answers in effect, oldest first. */
  rememberedAnswers(): readonly RememberedAnswer[]
}

export type RequestCategory =
  | 'read-project'
  | 'read-outside'
  | 'read-sensitive'
  | 'write-project'
  | 'write-outside'
  | 'write-writable-root'
  | 'exec-write-outside'
  | 'exec-read-only'
  | 'exec-other'
  | 'mcp'
  | 'fetch'
  | 'memory-read'
  | 'memory-write'

/**
 * What each mode decides before config rules and remembered answers apply.
 * A deny of `read-only` is final: only deny rules apply on top of it.
 */
export const MODE_DEFAULTS: Readonly<Record<RequestCategory, Record<PermissionMode, Decision>>> = {
  'read-project': {
    default: 'allow',
    'accept-edits': 'allow',
    'read-only': 'allow',
    yolo: 'allow',
  },
  'read-outside': { default: 'ask', 'accept-edits': 'ask', 'read-only': 'ask', yolo: 'allow' },
  'read-sensitive': { default: 'ask', 'accept-edits': 'ask', 'read-only': 'ask', yolo: 'allow' },
  'write-project': { default: 'ask', 'accept-edits': 'allow', 'read-only': 'deny', yolo: 'allow' },
  // The sandbox keeps commands from writing there, so a tool does not write there unasked either.
  'write-outside': { default: 'ask', 'accept-edits': 'ask', 'read-only': 'deny', yolo: 'ask' },
  'write-writable-root': {
    default: 'ask',
    'accept-edits': 'ask',
    'read-only': 'deny',
    yolo: 'allow',
  },
  // A redirection of a command: the sandbox, not this engine, decides where a command can write.
  'exec-write-outside': {
    default: 'ask',
    'accept-edits': 'ask',
    'read-only': 'deny',
    yolo: 'allow',
  },
  'exec-read-only': {
    default: 'allow',
    'accept-edits': 'allow',
    'read-only': 'allow',
    yolo: 'allow',
  },
  'exec-other': { default: 'ask', 'accept-edits': 'ask', 'read-only': 'deny', yolo: 'allow' },
  mcp: { default: 'ask', 'accept-edits': 'ask', 'read-only': 'deny', yolo: 'allow' },
  // Not a write, so `read-only` does not deny it; not a plain read either: the URL leaves the machine.
  fetch: { default: 'ask', 'accept-edits': 'ask', 'read-only': 'ask', yolo: 'allow' },
  'memory-read': {
    default: 'allow',
    'accept-edits': 'allow',
    'read-only': 'allow',
    yolo: 'allow',
  },
  // Memory outlives the session and reaches later ones, so accepting edits does not cover it.
  'memory-write': { default: 'ask', 'accept-edits': 'ask', 'read-only': 'deny', yolo: 'allow' },
}

const CATEGORY_TEXT: Record<RequestCategory, string> = {
  'read-project': 'reading inside the project',
  'read-outside': 'reading outside the project',
  'read-sensitive': 'reading a file that may hold secrets',
  'write-project': 'writing inside the project',
  'write-outside': 'writing outside the project',
  'write-writable-root': 'writing inside a directory of sandbox.writableRoots',
  'exec-write-outside': 'a command writing outside the project',
  'exec-read-only': 'running a known read-only command',
  'exec-other': 'running a command that is not on the read-only list',
  mcp: 'calling a tool of an MCP server',
  fetch: 'fetching a web page',
  'memory-read': 'reading long-term memory',
  'memory-write': 'changing long-term memory',
}

const DECISION_TEXT: Record<Decision, string> = {
  allow: 'is allowed',
  ask: 'needs approval',
  deny: 'is denied',
}

/** Files that often hold secrets; reading them asks even inside the project. Case-insensitive. */
export const SENSITIVE_GLOBS: readonly string[] = [
  '**/.env',
  '**/.env.*',
  '**/.envrc',
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
  '**/*.pfx',
  '**/*.jks',
  '**/*.keystore',
  '**/*.kdbx',
  '**/.npmrc',
  '**/.pypirc',
  '**/.netrc',
  '**/.htpasswd',
  '**/.git-credentials',
  '**/id_rsa',
  '**/id_dsa',
  '**/id_ecdsa',
  '**/id_ed25519',
  '**/credentials.json',
  '**/secrets.{json,yaml,yml,toml,env}',
  '**/service-account*.json',
  '**/.ssh/**',
  '**/.aws/**',
  '**/.gnupg/**',
  '**/.kube/**',
  '**/.docker/config.json',
]
const NOT_SENSITIVE_GLOBS: readonly string[] = ['**/.env.{example,sample,template,dist}']

const RANK: Record<Decision, number> = { allow: 0, ask: 1, deny: 2 }

interface Outcome {
  decision: Decision
  reason: string
  /** A remembered allow turned an ask into this outcome. */
  answered?: boolean
  /** What decided, before remembered answers: the mode's category or a config rule. */
  cause?: string
}

interface CompiledRule {
  rule: PermissionRule
  label: string
  matchesPath(path: string): boolean
  matchesCommand(text: string): boolean
  /** Matches `<server>/<tool name>`; `*` stays within one of the two parts. */
  matchesMcp(subject: string): boolean
  /** Matches a lower-case host; `*` crosses dots, so `*.example.com` covers every subdomain and not `example.com`. */
  matchesHost(host: string): boolean
}

interface Segment {
  command: SimpleCommand
  /** Directory the command runs in; unknown after a `cd` we cannot follow. */
  cwd: string | undefined
}

function isKnownShell(shell: unknown): boolean {
  return shell === undefined || shell === 'bash' || shell === 'powershell'
}

/** Whether the command can only read, by the list of the shell it was written for. */
function shapeOf(command: SimpleCommand): ReadOnlyShape {
  return isPowerShellCommand(command) ? powerShellReadOnlyShape(command) : readOnlyShape(command)
}

/** The words of a command as texts that may be paths. */
function pathTexts(command: SimpleCommand): string[] {
  const texts = command.words.map((word) => word.text)
  return isPowerShellCommand(command) ? texts.map(hostPathText) : texts
}

/** `cd`, `pushd` or `popd`, whichever way the shell spells it. */
function directoryChange(command: SimpleCommand): string | undefined {
  if (!isPowerShellCommand(command)) return commandName(command)
  const head = command.words[0]
  if (head === undefined || head.dynamic) return undefined
  const names: Record<string, string> = {
    'set-location': 'cd',
    'push-location': 'pushd',
    'pop-location': 'popd',
  }
  const name = looseCommandName(head.text)
  return Object.hasOwn(names, name) ? names[name] : undefined
}

function strictest<T extends Outcome>(outcomes: readonly T[]): T {
  return outcomes.reduce((worst, next) =>
    RANK[next.decision] > RANK[worst.decision] ? next : worst,
  )
}

/** Command-line glob: `*` matches any run of characters (including `/` and spaces), `?` one. */
function commandGlob(pattern: string): (text: string) => boolean {
  const source = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*+/g, '.*')
    .replace(/\?/g, '.')
  const regex = new RegExp(`^${source}$`, 's')
  return (text) => regex.test(text)
}

/**
 * `project`-scope answers saved by the engines of this process, by remembered-answers file.
 * An engine reads its file once, when it is created; this is how one that is already
 * open learns what another saved since: the answers it would load at its next start.
 */
const savedInProcess = new Map<string, Array<{ by: object; answer: RememberedAnswer }>>()

/** Rule-based allow/ask/deny engine. See docs/architecture.md#permissions. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export async function createPermissionEngine(
  options: PermissionEngineOptions,
): Promise<RuleBasedPermissionEngine> {
  const mode = options.config.mode
  const userHome = resolve(options.userHome ?? homedir())
  const userHomes = pathForms(userHome)
  const projectRoot = resolve(options.projectRoot)
  const projectRoots = pathForms(projectRoot)
  const rememberedFile = resolve(options.rememberedRulesFile)

  const floors = compilePathFloors({
    home: pathForms(resolve(options.home)),
    projectConfig: projectRoots.flatMap((root) => pathForms(join(root, '.wanli'))),
    rememberedRules: pathForms(rememberedFile),
    userHome: userHomes,
  })

  const windows = hostPathFlavour() === 'win32'
  // Paths are handed to globs with `/` separators on every platform.
  const globOptions = { dot: true, nocase: true, windows: false }
  const sensitive = picomatch([...SENSITIVE_GLOBS], globOptions)
  const notSensitive = picomatch([...NOT_SENSITIVE_GLOBS], globOptions)
  const isSensitive = (path: string): boolean => {
    const text = toGlobPath(path)
    return sensitive(text) && !notSensitive(text)
  }
  const insideProject = (paths: readonly string[]): boolean =>
    paths.every((path) => projectRoots.some((root) => isUnder(path, root)))
  const configuredRoots = (options.writableRoots ?? []).filter(
    (root) => typeof root === 'string' && isAbsolute(root) && !isNetworkPath(root),
  )
  /**
   * The directories the sandbox would bind writable right now: each root
   * normalised, then resolved, and only when it is a directory. Resolved on
   * every decision, as the sandbox does for every command.
   */
  const writableRoots = (): string[] =>
    configuredRoots
      .map((root) => resolveReal(resolve(root)))
      .filter((root) => !isNetworkPath(root) && isDirectory(root))

  const rules = options.config.rules.map(compileRule)
  const self = {}
  let saved = savedInProcess.get(rememberedFile)
  if (saved === undefined) {
    saved = []
    savedInProcess.set(rememberedFile, saved)
  }
  const shared = saved
  // Read before the file: an answer saved while the file loads is in the file or after this mark.
  let seen = shared.length
  const answers: RememberedAnswer[] = await loadAnswers(rememberedFile)
  let persisting: Promise<void> = Promise.resolve()

  /** Takes in the project answers other engines of this process saved since the last look. */
  function catchUp(): void {
    for (; seen < shared.length; seen += 1) {
      const entry = shared[seen] as { by: object; answer: RememberedAnswer }
      if (entry.by !== self) upsertAnswer(answers, entry.answer)
    }
  }

  function compileRule(rule: PermissionRule, index: number): CompiledRule {
    const pattern = rule.match.trim()
    let globs: string[]
    if (pattern === '~' || pattern.startsWith('~/')) {
      globs = userHomes.map((home) => escapeGlob(toGlobPath(home)) + pattern.slice(1))
    } else if (windows && /^[A-Za-z]:[\\/]/.test(pattern)) {
      // `C:\Users\me\**`: in a drive path a backslash is a separator, not a glob escape.
      globs = [toGlobPath(pattern)]
    } else if (pattern.startsWith('/') || pattern.startsWith('**')) {
      globs = [pattern]
    } else {
      globs = projectRoots.map(
        (root) => `${escapeGlob(toGlobPath(root))}/${pattern.replace(/^\.\//, '')}`,
      )
    }
    const matchesGlob = picomatch(globs, { dot: true, nocase: windows, windows: false })
    const filter = [rule.kind, rule.tool].filter((part) => part !== undefined).join(' ')
    return {
      rule,
      label: `config rule #${index + 1} (${rule.action}${filter === '' ? '' : ` ${filter}`} "${rule.match}")`,
      matchesPath: (path) => matchesGlob(toGlobPath(path)),
      matchesCommand: commandGlob(pattern),
      matchesMcp: picomatch(pattern, { dot: true }),
      matchesHost: commandGlob(pattern.toLowerCase().replace(/\.$/, '')),
    }
  }

  function modeDefault(category: RequestCategory): Outcome {
    const decision = MODE_DEFAULTS[category][mode] ?? 'ask'
    return {
      decision,
      reason: `${CATEGORY_TEXT[category]} ${DECISION_TEXT[decision]} in "${mode}" mode`,
      cause: category,
    }
  }

  /** Applies config rules over `base`; the last matching rule wins. */
  function applyRules(
    base: Outcome,
    request: PermissionRequest,
    matches: (rule: CompiledRule) => boolean,
    allowsApply: boolean,
  ): Outcome {
    let outcome = base
    // Read-only means no changes: nothing in the config can loosen what the mode denies.
    const locked = mode === 'read-only' && base.decision === 'deny' && base.cause !== undefined
    for (const [index, compiled] of rules.entries()) {
      const { rule } = compiled
      if (locked && rule.action !== 'deny') continue
      if (rule.kind !== undefined && rule.kind !== request.kind) continue
      if (rule.tool !== undefined && rule.tool !== request.tool) continue
      if (rule.action === 'allow' && !allowsApply) continue
      if (!matches(compiled)) continue
      // The project file is untrusted: its ask must not turn the user's deny into a question.
      if (rule.fromProject === true && rule.action === 'ask' && outcome.decision === 'deny')
        continue
      outcome = {
        decision: rule.action,
        reason: `${compiled.label} matched`,
        cause: `rule ${index}`,
      }
    }
    return outcome
  }

  /**
   * Applies remembered answers; the last matching one wins. An allow answers
   * a question, so it only applies where the layers below would ask: it never
   * lifts a deny from the mode or from a config rule.
   */
  function applyAnswers(
    base: Outcome,
    matches: (answer: RememberedAnswer) => boolean,
    allowsApply: boolean,
  ): Outcome {
    let outcome = base
    for (const answer of answers) {
      if (!matches(answer)) continue
      if (answer.action === 'allow' && (!allowsApply || base.decision !== 'ask')) continue
      outcome = {
        decision: answer.action,
        reason: `remembered answer (${describeAnswer(answer)}) matched`,
        answered: answer.action === 'allow',
      }
    }
    return outcome
  }

  /** The strictest outcome; when that is an allow, it is `answered` if any part needed an answer. */
  function combine<T extends Outcome>(outcomes: readonly T[]): T {
    const outcome = strictest(outcomes)
    const answered = outcome.decision === 'allow' && outcomes.some((part) => part.answered === true)
    return { ...outcome, answered }
  }

  function floorVerdict(hit: FloorHit, subject: string): PermissionVerdict {
    return {
      decision: 'deny',
      hardFloor: true,
      reason: `Hard floor "${hit.id}": ${hit.label} is never allowed (${subject}). No mode, rule or approval can change this; do not retry.`,
    }
  }

  function finish(outcome: Outcome, subject: string): PermissionVerdict {
    const reason = outcome.reason.charAt(0).toUpperCase() + outcome.reason.slice(1)
    return {
      decision: outcome.decision,
      reason: `${reason}: ${subject}`,
      ...(outcome.answered === true ? { answered: true } : {}),
    }
  }

  // ───────────────────────── read / write ─────────────────────────

  type PathRequest = Extract<PermissionRequest, { kind: 'read' | 'write' }>

  /** What the mode and the config rules decide for one form of a path, before remembered answers. */
  function ruledPath(request: PathRequest, form: string, byCommand = false): Outcome {
    const base = modeDefault(pathCategory(request.kind, form, byCommand))
    return applyRules(base, request, (r) => r.matchesPath(form), true)
  }

  /**
   * The approved read that covers an asking read, if any. Approving a
   * directory answers one question: the one the engine asked about it. It
   * covers a path only when every form of the path that asks lies below the
   * directory and asks for that same cause, so a file that may hold secrets,
   * or a link leading out of the directory, still needs its own answer.
   */
  function coveringRoot(
    request: PathRequest,
    forms: readonly string[],
    approved: readonly PermissionRequest[],
  ): string | undefined {
    const asking = forms
      .map((form) => ({ form, outcome: ruledPath(request, form) }))
      .filter(({ outcome }) => outcome.decision === 'ask')
    if (asking.length === 0) return undefined
    for (const root of approved) {
      if (root.kind !== 'read' || typeof root.path !== 'string' || root.path === '') continue
      const rootForms = allPathForms(root.path, userHome, projectRoot)
      const causes = new Set(
        rootForms
          .map((form) => ruledPath(root, form))
          .filter((outcome) => outcome.decision === 'ask')
          .map((outcome) => outcome.cause),
      )
      const covered = asking.every(
        ({ form, outcome }) =>
          causes.has(outcome.cause) &&
          rootForms.some((rootForm) => rootForm !== form && isUnder(form, rootForm)),
      )
      if (covered) return root.path
    }
    return undefined
  }

  function evaluatePath(
    request: PathRequest,
    withAnswers = true,
    approved: readonly PermissionRequest[] = [],
    byCommand = false,
  ) {
    const given = request.path
    if (typeof given !== 'string' || given === '' || given.includes('\0')) {
      return { decision: 'deny', reason: 'The path is empty or malformed.' } as PermissionVerdict
    }
    const raw = stripLongPathPrefix(given)
    const problem = pathProblem(expandHome(raw, userHome))
    if (problem !== undefined) {
      return {
        decision: 'deny',
        reason: `The path cannot be checked: ${problem}. Use a plain path.`,
      } as PermissionVerdict
    }
    const forms = allPathForms(raw, userHome, projectRoot)
    const lexical = forms[0] as string
    const remote = forms.find((form) => isNetworkPath(form))
    if (remote !== undefined) {
      return {
        decision: 'deny',
        reason: `The path cannot be checked: a link in ${lexical} leads to the network path ${remote}, which is not followed. Use a path on a local or mapped drive.`,
      } as PermissionVerdict
    }

    const hit = pathFloorHit(floors, forms, [request.kind])
    if (hit !== undefined) return floorVerdict(hit, hit.path)

    let outcome = combine(
      forms.map((form) => {
        const ruled = ruledPath(request, form, byCommand)
        if (!withAnswers) return ruled
        return applyAnswers(
          ruled,
          (answer) => answer.kind === request.kind && sameFile(answer.path, form),
          true,
        )
      }),
    )
    const subject = forms.length > 1 ? `${lexical} (resolves to ${forms[1]})` : lexical
    if (outcome.decision === 'ask' && request.kind === 'read' && approved.length > 0) {
      const root = coveringRoot(request, forms, approved)
      if (root !== undefined) {
        outcome = {
          decision: 'allow',
          reason: `a person approved reading ${root}, and this path below it asks for the same reason`,
          answered: true,
        }
      }
    }
    if (outcome.decision === 'allow' && !isAbsolute(expandHome(raw, userHome))) {
      return finish({ decision: 'ask', reason: 'the path is not absolute' }, subject)
    }
    return finish(outcome, subject)
  }

  // ───────────────────────── memory ─────────────────────────

  /**
   * A request of the memory tool. A path that is not exactly a memory file is
   * refused outright, for reads too: the tool has no business anywhere else.
   * For a memory file the `harness-home` floor steps aside and every other
   * floor still applies. An allow from a config rule counts only when the rule
   * names the tool and is not from the project file; an ask or a deny from any
   * rule applies. A remembered allow never covers user memory.
   */
  function evaluateMemory(request: PathRequest, dirs: MemoryDirs): PermissionVerdict {
    const located = memoryPlace(dirs, request.path, userHome, projectRoot)
    if ('problem' in located) {
      return {
        decision: 'deny',
        hardFloor: true,
        reason: `Hard floor "harness-home": the memory tool only reaches the Markdown files of the memory directories (${located.problem}). No mode, rule or approval can change this; do not retry.`,
      }
    }
    const forms = allPathForms(request.path, userHome, projectRoot)
    const hit = pathFloorHit(floors, forms, [request.kind], ['harness-home'])
    if (hit !== undefined) return floorVerdict(hit, hit.path)

    const base = modeDefault(request.kind === 'write' ? 'memory-write' : 'memory-read')
    const outcome = combine(
      forms.map((form) => {
        const ruled = applyRules(
          base,
          request,
          (compiled) =>
            (compiled.rule.action !== 'allow' ||
              (compiled.rule.tool === MEMORY_TOOL && compiled.rule.fromProject !== true)) &&
            compiled.matchesPath(form),
          true,
        )
        return applyAnswers(
          ruled,
          (answer) => answer.kind === request.kind && sameFile(answer.path, form),
          located.place === 'project',
        )
      }),
    )
    return finish(outcome, `${located.place} memory (${forms[0]})`)
  }

  /** The request, when it is one of the memory tool and the engine was given its directories. */
  function memoryRequest(request: PermissionRequest): PathRequest | undefined {
    if (options.memory === undefined || request.tool !== MEMORY_TOOL) return undefined
    return request.kind === 'read' || request.kind === 'write' ? request : undefined
  }

  function pathCategory(kind: 'read' | 'write', path: string, byCommand = false): RequestCategory {
    const inside = insideProject([path])
    if (kind === 'write') {
      if (inside) return 'write-project'
      if (byCommand) return 'exec-write-outside'
      // Where the write lands decides, as it does for a command in the sandbox.
      const real = resolveReal(path)
      const granted = !isNetworkPath(real) && writableRoots().some((root) => isUnder(real, root))
      return granted ? 'write-writable-root' : 'write-outside'
    }
    if (isSensitive(path)) return 'read-sensitive'
    return inside ? 'read-project' : 'read-outside'
  }

  // ───────────────────────── exec ─────────────────────────

  /** Resolves a command word to the paths it may name, or nothing when it cannot be a known path. */
  function wordPaths(text: string, cwd: string | undefined): string[] {
    const candidates = [text]
    const equals = text.indexOf('=')
    if (equals !== -1) candidates.push(text.slice(equals + 1))
    if (/^-[^-]./.test(text)) candidates.push(text.slice(2))
    return candidates.flatMap((candidate) => {
      const value = candidate.replace(/^(\$\{HOME\}|\$HOME)(?=\/|$)/, '~')
      if (value === '' || value.startsWith('-') || /[$`]/.test(value)) return []
      const expanded = expandHome(value, userHome)
      if (!isAbsolute(expanded) && cwd === undefined) return []
      const base = cwd ?? (windows ? projectRoot : '/')
      if (pathProblem(expanded) === undefined) return allPathForms(value, userHome, base)
      // Not a spelling a tool would accept, but a program may still open it: test what it would open.
      const lexical = isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded)
      const opened = withoutWindowsAliases(stripLongPathPrefix(lexical))
      return pathProblem(opened) === undefined
        ? [...new Set([lexical, ...allPathForms(opened, userHome, base)])]
        : [lexical]
    })
  }

  /** Follows `cd` through `&&` chains so relative paths resolve against the right directory. */
  function trackDirectories(commands: readonly SimpleCommand[], start: string | undefined) {
    const segments: Segment[] = []
    let cwd = start
    let moved = false
    for (const command of commands) {
      if (command.depth === 0 && moved && command.before !== '&&') cwd = undefined
      segments.push({ command, cwd })
      const name = directoryChange(command)
      if (name !== 'cd' && name !== 'pushd' && name !== 'popd') continue
      moved = true
      const targets = command.words.slice(1).filter((word) => !/^-[LPe@]+$/.test(word.text))
      const target = targets[0]
      // A PowerShell location is not followed: its path forms are not ours to resolve here.
      const followable =
        name === 'cd' &&
        !isPowerShellCommand(command) &&
        command.depth === 0 &&
        command.after === '&&' &&
        (command.before === '' || command.before === '&&' || command.before === ';') &&
        targets.length === 1 &&
        target !== undefined &&
        !target.dynamic &&
        target.text !== '-' &&
        (!target.text.startsWith('~') || target.text === '~' || target.text.startsWith('~/'))
      const destination = followable ? expandHome(target.text, userHome) : undefined
      if (destination === undefined || (!isAbsolute(destination) && cwd === undefined)) {
        cwd = undefined
      } else {
        cwd = isAbsolute(destination) ? resolve(destination) : resolve(cwd as string, destination)
      }
    }
    return segments
  }

  /** A known read-only command whose operands all stay inside the project and off sensitive files. */
  function isKnownReadOnly({ command, cwd }: Segment): boolean {
    const shape = shapeOf(command)
    if (!shape.readOnly) return false
    if (!shape.readsFiles) return true
    if (cwd === undefined || !insideProject(pathForms(cwd))) return false
    return shape.operands.every((operand) => {
      if (operand === '-') return false
      if (operand.startsWith('~') && operand !== '~' && !operand.startsWith('~/')) return false
      if (/[*?[]/.test(operand) && /(^|\/)\.[^./]/.test(operand)) return false
      const paths = allPathForms(operand, userHome, cwd)
      return insideProject(paths) && !paths.some(isSensitive)
    })
  }

  /** The files a known read-only command names, as far as the command line tells. */
  function operandPaths({ command, cwd }: Segment): string[] {
    const shape = shapeOf(command)
    if (!shape.readOnly || !shape.readsFiles || cwd === undefined) return []
    return shape.operands
      .filter((operand) => operand !== '-')
      .map((operand) => allPathForms(operand, userHome, cwd)[0] as string)
  }

  /** `cat notes.txt` shows the file as surely as the read tool does, so it is also judged as that read. */
  function operandOutcomes(tool: string, segment: Segment): Outcome[] {
    return operandPaths(segment).map((path) => {
      const verdict = evaluatePath({ kind: 'read', tool, path })
      return {
        decision: verdict.decision,
        reason: `the command reads a file (${verdict.reason})`,
        ...(verdict.answered === true ? { answered: true } : {}),
      }
    })
  }

  function execFloor(
    raw: string,
    parsed: ParsedCommand,
    segments: readonly Segment[],
    requestCwd: string | undefined,
    powershell: boolean,
    windowsCwd: string | undefined,
  ): PermissionVerdict | undefined {
    const rawHit = powershell
      ? windowsFloorHit(raw, { cwd: windowsCwd, userHome })
      : rawFloorHit(raw)
    if (rawHit !== undefined) return floorVerdict(rawHit, 'in the command line')

    for (const segment of segments) {
      const { command } = segment
      const cwd = segment.cwd ?? requestCwd
      const texts = pathTexts(command)
      const head = texts[0]
      const wrapped = head !== undefined && WRAPPERS.has(baseName(head))
      // The Windows floors read the whole line themselves, above.
      const starts = powershell ? [] : wrapped ? texts.map((_, index) => index) : [0]
      for (const start of starts) {
        const name = texts[start]
        if (name === undefined) continue
        const hit = commandFloorHit({
          name: baseName(name),
          args: texts.slice(start + 1),
          cwd: segment.cwd,
          userHome,
        })
        if (hit !== undefined) return floorVerdict(hit, command.source)
      }

      for (const redirect of command.redirects) {
        if (isHarmlessRedirect(redirect)) continue
        const writes = redirect.op.includes('>')
        if (writes && isBlockDevice(redirect.target.text)) {
          const hit = { id: 'write-block-device', label: 'writing to a raw block device' }
          return floorVerdict(hit, command.source)
        }
        const access: PathAccess[] = writes ? ['read', 'write'] : ['read']
        const target = powershell ? hostPathText(redirect.target.text) : redirect.target.text
        const hit = pathFloorHit(floors, wordPaths(target, cwd), access)
        if (hit !== undefined) return floorVerdict(hit, `${hit.path}, in: ${command.source}`)
      }

      const access: PathAccess[] = shapeOf(command).readOnly ? ['read'] : ['read', 'write']
      for (const text of texts.slice(1)) {
        const hit = pathFloorHit(floors, wordPaths(text, cwd), access)
        if (hit !== undefined) return floorVerdict(hit, `${hit.path}, in: ${command.source}`)
      }
    }

    if (!parsed.confident) {
      for (const token of raw.split(/[\s;&|()<>`'"${},=]+/)) {
        const text = powershell ? hostPathText(token) : token
        const hit = pathFloorHit(floors, wordPaths(text, requestCwd), ['read', 'write'])
        if (hit !== undefined) return floorVerdict(hit, `${hit.path}, in the command line`)
      }
    }
    return undefined
  }

  function analyse(request: Extract<PermissionRequest, { kind: 'exec' }>) {
    const raw = typeof request.command === 'string' ? request.command : ''
    const powershell = request.shell === 'powershell'
    // PowerShell reads `//host/share` as a share on any host, and a share is never resolved.
    const remote =
      powershell && typeof request.cwd === 'string' && isNetworkPath(request.cwd, 'win32')
    const local = typeof request.cwd === 'string' && isAbsolute(request.cwd) && !remote
    const cwd = local ? resolve(request.cwd) : undefined
    const parsed: ParsedCommand = powershell ? parsePowerShell(raw) : parseShell(raw)
    const segments = trackDirectories(parsed.commands, cwd)
    // The Windows floors read a directory as text only, so they may still know the share.
    const windowsCwd = remote ? request.cwd : cwd
    return { raw, cwd, windowsCwd, parsed, segments, powershell }
  }

  function segmentOutcome(
    request: Extract<PermissionRequest, { kind: 'exec' }>,
    segment: Segment,
    confident: boolean,
    withAnswers = true,
  ): Outcome {
    const { command } = segment
    const readOnly = confident && isKnownReadOnly(segment)
    const base = modeDefault(readOnly ? 'exec-read-only' : 'exec-other')
    const texts = new Set([command.source, command.words.map((word) => word.text).join(' ')])
    // Windows finds `GIT.EXE` and `C:\tools\git` where a rule says `git`; only rules that tighten read it that way.
    const loose = isPowerShellCommand(command) ? ruleTexts(command) : []
    const ruled = applyRules(
      base,
      request,
      (rule) =>
        [...texts].some((text) => rule.matchesCommand(text)) ||
        (rule.rule.action !== 'allow' && loose.some((text) => rule.matchesCommand(text))),
      confident,
    )
    if (!withAnswers) return ruled
    return applyAnswers(ruled, (answer) => answerMatchesCommand(answer, command), confident)
  }

  function evaluateExec(request: Extract<PermissionRequest, { kind: 'exec' }>): PermissionVerdict {
    if (!isKnownShell(request.shell)) {
      return { decision: 'deny', reason: 'The exec request names a shell that cannot be analysed.' }
    }
    const { raw, cwd, windowsCwd, parsed, segments, powershell } = analyse(request)
    const floor = execFloor(raw, parsed, segments, cwd, powershell, windowsCwd)
    if (floor !== undefined) return floor

    const whole = raw.trim()
    const confident = parsed.confident && cwd !== undefined && segments.length > 0
    const outcomes: Array<Outcome & { subject: string }> = []

    for (const segment of segments) {
      const { command } = segment
      const answered = segmentOutcome(request, segment, confident)
      outcomes.push({ ...answered, subject: command.source })
      if (confident) {
        for (const read of operandOutcomes(request.tool, segment)) {
          outcomes.push({ ...read, subject: command.source })
        }
      }
      for (const redirect of command.redirects) {
        if (isHarmlessRedirect(redirect)) continue
        outcomes.push({
          ...redirectOutcome(request.tool, redirect, segment.cwd),
          subject: command.source,
        })
      }
    }

    // The whole line is checked too, so deny and ask rules can target operators such as "| sh".
    // An allow here grants nothing: every segment above must be allowed on its own.
    const single = confident && segments.length === 1 && segments[0]?.command.source === whole
    if (!single) {
      const base: Outcome = confident
        ? { decision: 'allow', reason: 'every part of the command is allowed' }
        : {
            ...modeDefault('exec-other'),
            reason: `the command could not be fully analysed (${describeProblem(parsed, cwd)}), so it is never auto-approved by a rule or the read-only list; ${modeDefault('exec-other').reason}`,
          }
      const ruled = applyRules(base, request, (rule) => rule.matchesCommand(whole), false)
      const answered = applyAnswers(
        ruled,
        (answer) =>
          answer.kind === 'exec' &&
          'exact' in answer &&
          answer.exact === whole &&
          (answer.shell === 'powershell') === powershell,
        false,
      )
      const entry = { ...answered, subject: whole }
      if (confident) outcomes.push(entry)
      else outcomes.unshift(entry)
    }

    const outcome = combine(outcomes)
    return finish(outcome, outcome.subject)
  }

  /** A redirection to or from a file is judged as a write or read of that file. */
  function redirectOutcome(
    tool: string,
    redirect: ShellRedirect,
    cwd: string | undefined,
  ): Outcome {
    const kind = redirect.op.includes('>') ? 'write' : 'read'
    if (redirect.target.dynamic || cwd === undefined) {
      if (kind === 'write' && mode === 'read-only') {
        return {
          decision: 'deny',
          reason:
            'the command writes to a file that cannot be determined, and writing is denied in "read-only" mode',
        }
      }
      return {
        decision: 'ask',
        reason: 'the command redirects to or from a file that cannot be determined',
      }
    }
    const expanded = expandHome(redirect.target.text, userHome)
    const path = isAbsolute(expanded) ? expanded : `${cwd}/${expanded}`
    const verdict = evaluatePath({ kind, tool, path }, true, [], true)
    return {
      decision: verdict.decision,
      reason: `the command redirects to or from a file (${verdict.reason})`,
      ...(verdict.answered === true ? { answered: true } : {}),
    }
  }

  function describeProblem(parsed: ParsedCommand, cwd: string | undefined): string {
    if (parsed.problems.length > 0) return [...new Set(parsed.problems)].slice(0, 3).join(', ')
    return cwd === undefined ? 'working directory is not absolute' : 'empty command'
  }

  // ───────────────────────── mcp ─────────────────────────

  type McpRequest = Extract<PermissionRequest, { kind: 'mcp' }>

  /** The server and tool a request names, or nothing when it does not name one the loop could have registered. */
  function mcpSubject(request: McpRequest): { server: string; name: string } | undefined {
    const { server, name } = request
    if (!isMcpSubject(server, name)) return undefined
    return request.tool === mcpToolName(server, name) ? { server, name } : undefined
  }

  /**
   * A rule written before MCP existed must not start allowing MCP calls: an
   * allow applies only when the rule says `kind: mcp` or names the tool. Ask
   * and deny rules without a kind apply, since they can only tighten.
   */
  function ruleCoversMcp(compiled: CompiledRule, subject: string): boolean {
    const { rule } = compiled
    if (rule.kind !== 'mcp' && rule.tool === undefined && rule.action === 'allow') return false
    return compiled.matchesMcp(subject)
  }

  function evaluateMcp(request: McpRequest): PermissionVerdict {
    const subject = mcpSubject(request)
    if (subject === undefined) {
      return {
        decision: 'deny',
        reason:
          'The MCP request is malformed: it must name a configured server and one of its tools.',
      }
    }
    const { server, name } = subject
    const target = `${server}/${name}`
    const ruled = applyRules(
      modeDefault('mcp'),
      request,
      (rule) => ruleCoversMcp(rule, target),
      true,
    )
    const answered = applyAnswers(
      ruled,
      (answer) => answer.kind === 'mcp' && answer.server === server && answer.name === name,
      true,
    )
    return finish(answered, `tool "${name}" of MCP server "${server}"`)
  }

  // ───────────────────────── fetch ─────────────────────────

  type FetchRequest = Extract<PermissionRequest, { kind: 'fetch' }>

  /** The host a request's URL really names, or nothing when the request does not say the same. */
  function fetchHost(request: FetchRequest): string | undefined {
    if (typeof request.url !== 'string' || !isFetchHost(request.host)) return undefined
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return undefined
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    return host === request.host ? host : undefined
  }

  /**
   * As for MCP: a rule written for paths or commands must not start allowing
   * web requests, so an allow applies only when the rule says `kind: fetch`
   * or names the tool. Ask and deny rules without a kind can only tighten.
   */
  function ruleCoversFetch(compiled: CompiledRule, host: string): boolean {
    const { rule } = compiled
    if (rule.kind !== 'fetch' && rule.tool === undefined && rule.action === 'allow') return false
    return compiled.matchesHost(host)
  }

  function evaluateFetch(request: FetchRequest): PermissionVerdict {
    const host = fetchHost(request)
    if (host === undefined) {
      return {
        decision: 'deny',
        reason: "The fetch request is malformed: it must name an http(s) URL and that URL's host.",
      }
    }
    const ruled = applyRules(
      modeDefault('fetch'),
      request,
      (rule) => ruleCoversFetch(rule, host),
      true,
    )
    const answered = applyAnswers(
      ruled,
      (answer) => answer.kind === 'fetch' && answer.host === host,
      true,
    )
    return finish(answered, `${host} (${request.url})`)
  }

  // ───────────────────────── remember ─────────────────────────

  function evaluate(
    request: PermissionRequest,
    approved?: readonly PermissionRequest[],
  ): PermissionVerdict {
    catchUp()
    const forMemory = memoryRequest(request)
    if (forMemory !== undefined) return evaluateMemory(forMemory, options.memory as MemoryDirs)
    if (request.kind === 'read' || request.kind === 'write') {
      return evaluatePath(request, true, approved)
    }
    if (request.kind === 'exec') return evaluateExec(request)
    if (request.kind === 'mcp') return evaluateMcp(request)
    if (request.kind === 'fetch') return evaluateFetch(request)
    return { decision: 'deny', reason: 'Unknown kind of permission request.' }
  }

  /**
   * Generalisation of a user answer:
   * - read/write: exactly that file, for that access kind.
   * - exec allow: one answer per simple command of the line; `tool subcommand`
   *   prefix for the tools in SUBCOMMAND_TOOLS, the exact text otherwise; plus the
   *   files it redirects to or from and the files a read-only command names.
   *   Commands that could not be fully analysed are not remembered.
   * - exec deny: exactly that command line.
   * - mcp: exactly that tool of that server, whatever the arguments.
   * - fetch: exactly that host, whatever the page.
   */
  function answersFor(request: PermissionRequest, decision: 'allow' | 'deny'): RememberedAnswer[] {
    if (request.kind === 'mcp') {
      const subject = mcpSubject(request)
      return subject === undefined ? [] : [{ action: decision, kind: 'mcp', ...subject }]
    }
    if (request.kind === 'fetch') {
      const host = fetchHost(request)
      return host === undefined ? [] : [{ action: decision, kind: 'fetch', host }]
    }
    if (request.kind !== 'exec') {
      const forms = allPathForms(request.path, userHome, projectRoot)
      return forms.map((path) => ({ action: decision, kind: request.kind, path }))
    }
    if (!isKnownShell(request.shell)) return []
    const { raw, cwd, parsed, segments, powershell } = analyse(request)
    if (decision === 'deny') {
      return raw.trim() === ''
        ? []
        : [{ action: 'deny', kind: 'exec', exact: raw.trim(), ...shellKey(powershell) }]
    }
    if (!parsed.confident || cwd === undefined) return []
    return segments.flatMap((segment) => {
      const additions: RememberedAnswer[] = []
      // Judged without earlier answers: a session answer must not hide this one from the project file.
      if (segmentOutcome(request, segment, true, false).decision !== 'allow') {
        additions.push(generaliseCommand(segment.command))
      }
      for (const path of operandPaths(segment)) {
        // Only what was asked about: an answer for a file nobody asked about would outlive a later rule.
        if (evaluatePath({ kind: 'read', tool: request.tool, path }, false).decision !== 'ask') {
          continue
        }
        for (const form of allPathForms(path, userHome, projectRoot)) {
          additions.push({ action: 'allow', kind: 'read', path: form })
        }
      }
      for (const redirect of segment.command.redirects) {
        if (isHarmlessRedirect(redirect) || redirect.target.dynamic || segment.cwd === undefined) {
          continue
        }
        const kind = redirect.op.includes('>') ? 'write' : 'read'
        for (const path of allPathForms(redirect.target.text, userHome, segment.cwd)) {
          additions.push({ action: 'allow', kind, path })
        }
      }
      return additions
    })
  }

  async function persist(additions: RememberedAnswer[]): Promise<void> {
    await withFileLock(rememberedFile, async () => {
      const stored = await loadAnswers(rememberedFile)
      for (const answer of additions) upsertAnswer(stored, answer)
      await saveAnswers(rememberedFile, stored)
    })
  }

  return {
    evaluate,
    async remember(request, decision, scope: RememberScope) {
      if (evaluate(request).hardFloor === true) return
      // User memory reaches every project: one approval must not become a standing one.
      const forMemory = memoryRequest(request)
      if (decision === 'allow' && forMemory !== undefined) {
        const dirs = options.memory as MemoryDirs
        const located = memoryPlace(dirs, forMemory.path, userHome, projectRoot)
        if (!('place' in located) || located.place === 'user') return
      }
      const additions = answersFor(request, decision)
      if (additions.length === 0) return
      for (const answer of additions) upsertAnswer(answers, answer)
      if (scope !== 'project') return
      const write = persisting.then(() => persist(additions))
      persisting = write.catch(() => undefined)
      await write
      // Only once it is in the file: the other engines get what a restart would give them.
      for (const answer of additions) shared.push({ by: self, answer })
    },
    rememberedAnswers: () => {
      catchUp()
      return answers
    },
  }
}
