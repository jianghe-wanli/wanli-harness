import { randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { dirname, isAbsolute } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { HarnessError, errorMessage } from '../core/errors.ts'
import { isHarmlessRedirect } from './readonly.ts'
import type { SimpleCommand } from './shell.ts'

type Answer = 'allow' | 'deny'

/**
 * One remembered user answer.
 * - `path`: exactly this file, for one access kind.
 * - `exact`: exactly this command text (one simple command, or a whole command line for a deny).
 * - `prefix`: any simple command starting with these words and writing no files through redirection.
 * - `server` + `name`: exactly this tool of this MCP server, whatever the arguments.
 * - `host`: any page of exactly this host, for `fetch`.
 * - `shell`: an `exec` answer holds only for commands of the shell it was given for; absent means a POSIX shell.
 */
export type RememberedAnswer =
  | { action: Answer; kind: 'read' | 'write'; path: string }
  | { action: Answer; kind: 'exec'; exact: string; shell?: 'powershell' }
  | { action: Answer; kind: 'exec'; prefix: string[]; shell?: 'powershell' }
  | { action: Answer; kind: 'mcp'; server: string; name: string }
  | { action: Answer; kind: 'fetch'; host: string }

const FETCH_HOST = /^(?:[a-z0-9_.-]{1,253}|\[[0-9a-f:.]{2,45}\])$/

/** True when `host` is a host as a URL writes it: lower-case, a name or an IP literal. */
export function isFetchHost(host: unknown): host is string {
  return typeof host === 'string' && FETCH_HOST.test(host)
}

/** Server names as the configuration accepts them. */
const MCP_SERVER_NAME = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
const MCP_TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/

/** True when `server` and `name` can name a tool of a configured MCP server. */
export function isMcpSubject(server: unknown, name: unknown): boolean {
  return (
    typeof server === 'string' &&
    typeof name === 'string' &&
    server.length <= 128 &&
    MCP_SERVER_NAME.test(server) &&
    MCP_TOOL_NAME.test(name)
  )
}

/** The name the loop knows a server tool by. */
export function mcpToolName(server: string, name: string): string {
  return `mcp__${server}__${name}`
}

const FILE_VERSION = 1

/**
 * Tools whose first argument names a subcommand. An allow for one of their
 * commands is remembered as "tool subcommand …"; every other command is
 * remembered verbatim.
 */
export const SUBCOMMAND_TOOLS: ReadonlySet<string> = new Set([
  'git',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'cargo',
  'go',
  'make',
  'docker',
  'kubectl',
  'pip',
  'pip3',
  'uv',
  'poetry',
  'deno',
  'dotnet',
  'mvn',
  'gradle',
  'gh',
])

/** For these, `run <script>` is remembered per script. */
const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'bun'])

function plainWords(command: SimpleCommand, count: number): string[] | undefined {
  const words = command.words.slice(0, count)
  if (words.length < count) return undefined
  const plain = words.every((word) => !word.dynamic && /^[A-Za-z0-9][\w.:@/-]*$/.test(word.text))
  return plain ? words.map((word) => word.text) : undefined
}

function writesNoFiles(command: SimpleCommand): boolean {
  return command.assignments.length === 0 && command.redirects.every(isHarmlessRedirect)
}

/** How an approved simple command is remembered: by tool and subcommand, or verbatim. */
/** The `shell` field of an answer about a command of this shell. */
export function shellKey(powershell: boolean): { shell?: 'powershell' } {
  return powershell ? { shell: 'powershell' } : {}
}

function isPowerShell(command: SimpleCommand): boolean {
  return (command as { shell?: unknown }).shell === 'powershell'
}

export function generaliseCommand(command: SimpleCommand): RememberedAnswer {
  const shell = shellKey(isPowerShell(command))
  const exact: RememberedAnswer = {
    action: 'allow',
    kind: 'exec',
    exact: command.source,
    ...shell,
  }
  const tool = command.words[0]
  if (tool === undefined || tool.dynamic || !SUBCOMMAND_TOOLS.has(tool.text)) return exact
  if (!writesNoFiles(command)) return exact
  const depth = SCRIPT_RUNNERS.has(tool.text) && command.words[1]?.text === 'run' ? 3 : 2
  const prefix = plainWords(command, depth)
  return prefix === undefined ? exact : { action: 'allow', kind: 'exec', prefix, ...shell }
}

export function answerMatchesCommand(answer: RememberedAnswer, command: SimpleCommand): boolean {
  if (answer.kind !== 'exec') return false
  if ((answer.shell === 'powershell') !== isPowerShell(command)) return false
  if ('exact' in answer) return answer.exact === command.source
  if (!writesNoFiles(command)) return false
  return answer.prefix.every((token, index) => {
    const word = command.words[index]
    return word !== undefined && !word.dynamic && word.text === token
  })
}

export function describeAnswer(answer: RememberedAnswer): string {
  if (answer.kind === 'mcp') {
    return `${answer.action} tool "${answer.name}" of MCP server "${answer.server}"`
  }
  if (answer.kind === 'fetch') return `${answer.action} fetch from host "${answer.host}"`
  if (answer.kind !== 'exec') return `${answer.action} ${answer.kind} "${answer.path}"`
  const shell = answer.shell === 'powershell' ? ' in PowerShell' : ''
  if ('exact' in answer) return `${answer.action} exec "${answer.exact}"${shell}`
  return `${answer.action} exec starting with "${answer.prefix.join(' ')}"${shell}`
}

function keyOf(answer: RememberedAnswer): string {
  const { action: _action, ...subject } = answer
  return JSON.stringify(subject, Object.keys(subject).sort())
}

/** Adds an answer as the newest one, replacing any earlier answer about the same subject. */
export function upsertAnswer(answers: RememberedAnswer[], answer: RememberedAnswer): void {
  const key = keyOf(answer)
  const existing = answers.findIndex((candidate) => keyOf(candidate) === key)
  if (existing !== -1) answers.splice(existing, 1)
  answers.push(answer)
}

function invalid(file: string, detail: string): HarnessError {
  return new HarnessError(
    'permissions_invalid',
    `${file}: ${detail}. Fix the file or delete it to forget the remembered answers.`,
  )
}

function parseAnswer(raw: unknown, file: string, index: number): RememberedAnswer {
  const at = `answers[${index}]`
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw invalid(file, `${at} must be a mapping`)
  }
  const { action, kind, path, exact, prefix, server, name, host, shell, ...rest } = raw as Record<
    string,
    unknown
  >
  const unknown = Object.keys(rest)
  if (unknown.length > 0) throw invalid(file, `${at} has unknown key "${unknown[0]}"`)
  if (action !== 'allow' && action !== 'deny') {
    throw invalid(file, `${at}.action must be allow or deny`)
  }
  const given = [path, exact, prefix].filter((value) => value !== undefined).length
  if (shell !== undefined && (kind !== 'exec' || shell !== 'powershell')) {
    throw invalid(file, `${at}.shell can only be "powershell", on kind exec`)
  }
  const forShell = shellKey(shell === 'powershell')
  if (kind === 'fetch') {
    if (given !== 0 || server !== undefined || name !== undefined || !isFetchHost(host)) {
      throw invalid(file, `${at} must have exactly a lower-case "host"`)
    }
    return { action, kind, host }
  }
  if (host !== undefined) throw invalid(file, `${at} has "host", which only kind fetch takes`)
  if (kind === 'mcp') {
    if (given !== 0 || !isMcpSubject(server, name)) {
      throw invalid(file, `${at} must have exactly a valid "server" and "name"`)
    }
    return { action, kind, server: server as string, name: name as string }
  }
  if (server !== undefined || name !== undefined) {
    throw invalid(file, `${at} has "server" or "name", which only kind mcp takes`)
  }
  if (kind === 'read' || kind === 'write') {
    // On POSIX `isAbsolute` is exactly "starts with /"; on Windows it also takes `C:\dir`.
    if (typeof path !== 'string' || !isAbsolute(path) || given !== 1) {
      throw invalid(file, `${at} must have exactly an absolute "path"`)
    }
    return { action, kind, path }
  }
  if (kind !== 'exec') throw invalid(file, `${at}.kind must be read, write, exec, mcp or fetch`)
  if (given !== 1) throw invalid(file, `${at} must have exactly one of "exact" or "prefix"`)
  if (typeof exact === 'string' && exact !== '') return { action, kind, exact, ...forShell }
  const tokens = Array.isArray(prefix) ? prefix : []
  if (tokens.length === 0 || !tokens.every((token) => typeof token === 'string' && token !== '')) {
    throw invalid(file, `${at} needs a non-empty "exact" string or "prefix" list of strings`)
  }
  return { action, kind, prefix: tokens as string[], ...forShell }
}

/** Reads remembered answers. A missing file is empty; a malformed one is an error, never ignored. */
export async function loadAnswers(file: string): Promise<RememberedAnswer[]> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new HarnessError(
      'permissions_unreadable',
      `Cannot read remembered permissions ${file}: ${errorMessage(error)}`,
      { cause: error },
    )
  }
  let raw: unknown
  try {
    raw = parseYaml(text)
  } catch (error) {
    throw invalid(file, `cannot parse YAML (${errorMessage(error)})`)
  }
  if (raw === null || raw === undefined) return []
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid(file, 'must be a mapping')
  const { version, answers, ...rest } = raw as Record<string, unknown>
  const unknown = Object.keys(rest)
  if (unknown.length > 0) throw invalid(file, `unknown key "${unknown[0]}"`)
  if (version !== FILE_VERSION) throw invalid(file, `unsupported version ${String(version)}`)
  if (answers === undefined || answers === null) return []
  if (!Array.isArray(answers)) throw invalid(file, '"answers" must be a list')
  return answers.map((entry, index) => parseAnswer(entry, file, index))
}

/** Writes the file atomically (temp file + rename) with mode 0600. */
export async function saveAnswers(file: string, answers: RememberedAnswer[]): Promise<void> {
  const directory = dirname(file)
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const handle = await open(temp, 'wx', 0o600)
    try {
      await handle.writeFile(stringifyYaml({ version: FILE_VERSION, answers }), 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await chmod(temp, 0o600)
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw new HarnessError(
      'permissions_persist_failed',
      `Cannot save remembered permissions to ${file}: ${errorMessage(error)}`,
      { cause: error },
    )
  }
}

const LOCK_WAIT_MS = 5000
const LOCK_STALE_MS = 10_000

/** Runs `task` while holding `<file>.lock`, so engines in other processes do not lose each other's answers. */
export async function withFileLock<T>(file: string, task: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      const handle = await open(lock, 'wx', 0o600)
      await handle.close()
      break
    } catch (error) {
      const busy = (error as NodeJS.ErrnoException).code === 'EEXIST'
      if (busy) {
        const age = await stat(lock).then(
          (info) => Date.now() - info.mtimeMs,
          () => 0,
        )
        if (age > LOCK_STALE_MS) {
          await rm(lock, { force: true })
          continue
        }
      }
      if (!busy || Date.now() > deadline) {
        throw new HarnessError(
          'permissions_persist_failed',
          `Cannot lock remembered permissions ${file}: ${errorMessage(error)}`,
          { cause: error },
        )
      }
      await sleep(20)
    }
  }
  try {
    return await task()
  } finally {
    await rm(lock, { force: true })
  }
}
