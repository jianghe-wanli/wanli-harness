import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, win32 } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { errorMessage } from '../../core/errors.ts'
import { isPathUnder, samePath } from '../../core/paths.ts'
import type {
  ConfinedProcess,
  NativeSandboxStatus,
  SandboxBackend,
  SandboxRequest,
  SandboxRun,
} from './backend.ts'
import { readNativeSandboxAck } from './mxc-ack.ts'
import { networkMode } from './network.ts'
import type { RunOutcome } from './run.ts'
import {
  HIDDEN_HOME_PATHS,
  entryKind,
  gitScan,
  unscannedReason,
  type SandboxLayout,
} from './sandbox.ts'

/** The request the backend sends: the part of the SDK's `ContainerRequest` it uses, spelled out. */
export interface MxcRequest {
  command: string
  filesystem: { readwritePaths: string[]; readonlyPaths: string[]; deniedPaths: string[] }
  network: {
    egress: { default: 'allow' | 'deny' }
    ingress: { default: 'deny'; hostLoopback: 'deny' }
  }
  ui: { disable: false; clipboard: 'none'; allowInputInjection: false }
  containment: {
    type: 'processcontainer'
    config: {
      ui: {
        isolation: 'container'
        desktopSystemControl: false
        systemSettings: 'none'
        ime: false
      }
    }
  }
  workingDirectory: string
  environment: Record<string, string>
  inheritDefaultEnvironment: false
  /** No limit when absent. */
  timeoutMs?: number
}

/** A process started by the SDK. */
export interface MxcProcess {
  /** Absent in a fake that only runs commands; `null` where the SDK cannot give the process an input. */
  readonly standardInput?: Writable | null
  readonly standardOutput: Readable | null
  readonly standardError: Readable | null
  wait(): Promise<{ exitCode: number; timedOut: boolean }>
  kill(): void
}

/** The part of `@microsoft/mxc-sdk/v1` the backend uses. */
export interface MxcSdk {
  spawn(request: MxcRequest): Promise<MxcProcess>
  probe(request?: MxcRequest): {
    tier?: string
    warnings?: string[]
    error?: string
    probes?: { baseContainerSupportsDenyPaths?: boolean }
  }
}

export interface MxcOptions {
  /** Loads the SDK; defaults to importing the optional `@microsoft/mxc-sdk` package. */
  load?: () => Promise<MxcSdk>
  /** Node version to judge `spawn()` support by; defaults to this process. */
  nodeVersion?: string
  /** Windows PowerShell; defaults to the one in the system directory. */
  powershell?: string
  /** `git`, started by the probe when given; defaults to the first one on the harness `PATH`. */
  git?: string
  /** Parent of the per-command directories; defaults to the temp directory. */
  tmpDir?: string
  /** Limit for each process the probe starts; defaults to 90 s, the first container being slow. */
  probeTimeoutMs?: number
}

const SDK_PACKAGE = '@microsoft/mxc-sdk'
export const MXC_SDK_VERSION = '1.1.0'

/** Every refusal ends with what still works. */
const FALLBACK =
  'Commands are not run unconfined. Use the default instead: run wanli inside WSL2 (the desktop app does this), or remove `sandbox.windows: mxc` from the user config.'

const refuse = (reason: string): { ok: false; reason: string } => ({
  ok: false,
  reason: `the native Windows sandbox (MXC) cannot be used: ${reason.replace(/\.$/, '')}. ${FALLBACK}`,
})

/** `STATUS_DLL_INIT_FAILED`: what a program that needs the window station exits with when it gets none. */
const DLL_INIT_FAILED = [-1073741502, 3221225794]

/** Whether the SDK's `spawn()`, the only call that can be killed, works on this Node version. */
export function supportsMxcSpawn(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (match === null) return false
  const [major, minor] = [Number(match[1]), Number(match[2])]
  if (major === 24) return minor >= 21
  if (major === 26) return minor >= 8
  return major > 26
}

async function loadSdk(): Promise<MxcSdk> {
  // Not a literal: the package is not in package.json and absent wherever native mode is not wanted.
  const name = `${SDK_PACKAGE}/v1`
  return (await import(name)) as MxcSdk
}

/**
 * The path with links followed and short (8.3) names expanded in the part that exists. The
 * container matches policy paths by their long form only: `C:\Users\RUNNER~1\...` grants nothing.
 */
export function resolveNative(path: string): string {
  const absolute = resolve(path)
  const missing: string[] = []
  let current = absolute
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing)
    } catch {
      const parent = dirname(current)
      if (parent === current) return absolute
      missing.unshift(basename(current))
      current = parent
    }
  }
}

/** The shallowest part of `path` that does not exist; `path` itself when it does. */
function firstMissing(path: string): string {
  let current = path
  for (;;) {
    const parent = dirname(current)
    if (parent === current || entryKind(parent) !== undefined || isLink(parent)) return current
    current = parent
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/** A path commands must not change, and how the probe tries to. */
export interface MxcGuard {
  path: string
  kind: 'file' | 'directory' | 'missing'
}

export type MxcPolicy =
  | {
      ok: true
      filesystem: MxcRequest['filesystem']
      /** Paths inside writable directories that stay out of reach of writes. */
      guarded: MxcGuard[]
      /** Paths that exist and must not be readable. */
      hidden: string[]
    }
  | { ok: false; reason: string }

export interface MxcPlaces {
  /** Read-only directory holding the script of the command. */
  scriptDir: string
  /** The command's private temp directory. */
  tempDir: string
  /** Directories and files programs need that the container cannot read on its own. */
  toolDirs: string[]
}

/**
 * Decides what one command may read and write. Unlike a bubblewrap mount layout this is a list
 * of grants checked by Windows against the container's identity: a path not listed, and not a
 * system directory every container can read, is unreadable. The deepest listed path wins, so a
 * denied or read-only path inside a writable directory holds, and a readable directory inside a
 * denied one stays readable.
 *
 * A read-only grant on a path that does not exist would let the command create it, and a denied
 * path needs an existing parent, so a protected path that is missing is denied at its shallowest
 * missing part.
 */
export function buildMxcPolicy(layout: SandboxLayout, cwd: string, places: MxcPlaces): MxcPolicy {
  const { sandbox } = layout
  const projectRoot = resolveNative(layout.projectRoot)
  const home = resolveNative(layout.home)
  const readwrite: string[] = []
  const readonly: string[] = []
  const denied: string[] = []
  const add = (list: string[], path: string): void => {
    if (![...denied, ...readonly, ...readwrite].some((known) => samePath(known, path))) {
      list.push(path)
    }
  }

  const roots = (name: 'readableRoots' | 'writableRoots'): string[] | string => {
    const found: string[] = []
    for (const root of sandbox[name]) {
      if (typeof root !== 'string' || !isAbsolute(root)) {
        return `sandbox.${name} entry "${root}" is not an absolute path`
      }
      const real = resolveNative(root)
      // A root that does not exist grants nothing; leaving it out only tightens the sandbox.
      if (entryKind(real) === 'directory') found.push(real)
    }
    return found
  }
  const readable = roots('readableRoots')
  if (typeof readable === 'string') return { ok: false, reason: readable }
  const extraWritable = roots('writableRoots')
  if (typeof extraWritable === 'string') return { ok: false, reason: extraWritable }
  const writable =
    sandbox.mode === 'workspace-write'
      ? [...(layout.projectReadOnly === true ? [] : [projectRoot]), ...extraWritable]
      : []

  const guarded: MxcGuard[] = []
  if (sandbox.mode === 'workspace-write') {
    // Unlike a mount, a grant can cover a config that is missing or a link: both are held too.
    const scan = gitScan(projectRoot)
    const { unscanned } = scan
    if (
      unscanned !== undefined &&
      writable.some((root) => isPathUnder(unscanned, root) || isPathUnder(root, unscanned))
    ) {
      return { ok: false, reason: unscannedReason(unscanned) }
    }
    const git = scan.targets.flatMap((target) =>
      basename(target) === 'hooks' ? [target, join(dirname(target), 'config')] : [target],
    )
    const targets = [join(projectRoot, '.wanli'), home, ...new Set(git)]
    for (const target of targets) {
      // A link is refused below without being followed: it may point at another machine.
      if (isLink(target)) continue
      const inside = writable.find((root) => isPathUnder(root, resolveNative(target)))
      if (inside !== undefined) {
        return {
          ok: false,
          reason: `writable directory ${inside} lies inside ${target}, which must stay read-only; move the project or remove it from sandbox.writableRoots`,
        }
      }
    }
    for (const target of targets) {
      if (samePath(target, home)) continue
      if (!writable.some((root) => isPathUnder(target, root))) continue
      if (isLink(target)) {
        // A link inside a writable directory can be replaced by the command.
        return {
          ok: false,
          reason: `${target} is a link inside a writable directory, so it cannot be kept read-only; replace it with a real file or directory`,
        }
      }
      const kind = entryKind(target)
      if (kind === undefined) {
        const missing = firstMissing(target)
        add(denied, missing)
        guarded.push({ path: missing, kind: 'missing' })
      } else {
        add(readonly, target)
        guarded.push({ path: target, kind })
      }
    }
  }

  // Skills are instructions the model is given anyway, and may come with scripts it is told to run.
  const skills = join(home, 'skills')
  const shown = [projectRoot, resolveNative(cwd), ...readable, ...writable]
  const hidden: string[] = []
  const secrets = [
    home,
    ...(layout.userHome === undefined
      ? []
      : HIDDEN_HOME_PATHS.map((name) => resolveNative(join(layout.userHome as string, name)))),
  ]
  for (const path of secrets) {
    // What a command was shown by name stays.
    if (shown.some((dir) => samePath(dir, path))) continue
    if (entryKind(path) === undefined) {
      add(denied, firstMissing(path))
    } else {
      add(denied, path)
      hidden.push(path)
    }
  }

  if (layout.privateDir !== undefined) {
    const dir = resolveNative(layout.privateDir)
    if (isLink(dir) || entryKind(dir) !== 'directory') {
      return { ok: false, reason: `${dir} is not a directory` }
    }
    // The deepest grant wins, so this holds inside the denied harness home.
    add(readwrite, dir)
  }
  for (const root of writable) add(readwrite, root)
  add(readwrite, places.tempDir)
  add(readonly, places.scriptDir)
  for (const dir of [projectRoot, resolveNative(cwd), ...readable]) {
    // The deepest grant wins: a read-only one below a writable directory would take the write away.
    if (!writable.some((root) => isPathUnder(dir, root))) add(readonly, dir)
  }
  // Programs the harness itself runs stay read-only wherever they are.
  for (const dir of places.toolDirs) add(readonly, dir)
  if (entryKind(skills) === 'directory') add(readonly, resolveNative(skills))
  if (layout.spillDir !== undefined && entryKind(layout.spillDir) === 'directory') {
    add(readonly, resolveNative(layout.spillDir))
  }
  return {
    ok: true,
    filesystem: { readwritePaths: readwrite, readonlyPaths: readonly, deniedPaths: denied },
    guarded,
    hidden,
  }
}

/** Variables Windows programs cannot start without; taken from the harness when the command's environment lacks them. */
const REQUIRED_ENV = [
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'LOCALAPPDATA',
  'APPDATA',
  'USERPROFILE',
  'ProgramData',
]

/**
 * The environment of one command. Windows names are case-insensitive, so hidden names are
 * removed whatever their case, and the temp directory replaces every spelling of `TEMP`.
 */
export function mxcEnvironment(
  env: Record<string, string>,
  hiddenEnv: readonly string[],
  tempDir: string,
  host: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const dropped = new Set([...hiddenEnv, 'TEMP', 'TMP'].map((name) => name.toUpperCase()))
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (!dropped.has(name.toUpperCase())) result[name] = value
  }
  const present = new Set(Object.keys(result).map((name) => name.toUpperCase()))
  for (const name of REQUIRED_ENV) {
    if (present.has(name.toUpperCase()) || dropped.has(name.toUpperCase())) continue
    const found = Object.entries(host).find(([key]) => key.toUpperCase() === name.toUpperCase())
    if (found?.[1] !== undefined) result[name] = found[1]
  }
  result.TEMP = tempDir
  result.TMP = tempDir
  return result
}

// Module autoload does not work in the container on every build; the two modules everything uses are loaded by name.
// The last line notes the newest error each time a program sets $LASTEXITCODE, so that the end of
// the script can tell a program that failed last from one that failed before a cmdlet did.
const PRELUDE = [
  'Import-Module Microsoft.PowerShell.Utility, Microsoft.PowerShell.Management -ErrorAction SilentlyContinue',
  'try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $OutputEncoding = [Console]::OutputEncoding } catch {}',
  'try { $global:LASTEXITCODE = 0; (Get-Variable LASTEXITCODE -Scope Global).Attributes.Add((New-Object System.Management.Automation.ValidateScriptAttribute({ $global:wanliExit = @{ error = $Error[0] }; $true }))) } catch {}',
].join('\n')

// The status of the last statement becomes the exit code, as in a POSIX shell. An exit code is
// that of the last statement only while no error has been recorded since it was set.
const TRAILER = [
  '$wanliOk = $?',
  'if (-not $wanliOk) {',
  '  $wanliStale = ($null -ne $global:wanliExit) -and -not [object]::ReferenceEquals($Error[0], $global:wanliExit.error)',
  '  if ($LASTEXITCODE -and -not $wanliStale) { exit $LASTEXITCODE } else { exit 1 }',
  '}',
  'exit 0',
].join('\n')

const BLANK = /^(?:[ \t\r\n;]+|#[^\r\n]*|<#[\s\S]*?#>)/
// A `#` right after a quoted word opens a comment; inside a bare word it is part of the word.
const USING =
  /^using[ \t]+(?:namespace|module|assembly)[ \t]+(?:(?:'[^'\r\n]*'|"[^"\r\n]*")(?=[ \t]*(?:[\r\n;#]|$))|[^\s;#'"][^\s;'"]*(?=[ \t]*(?:[\r\n;]|$)|[ \t]+#))[ \t]*/i

/**
 * Where the `using` statements a command opens with end. PowerShell accepts them only before
 * every other statement of a script, so they have to stay ahead of the prelude.
 */
export function leadingUsings(command: string): number {
  let end = 0
  let at = 0
  for (;;) {
    const blank = BLANK.exec(command.slice(at))
    if (blank !== null) {
      at += blank[0].length
      continue
    }
    const using = USING.exec(command.slice(at))
    if (using === null) return end
    at += using[0].length
    end = at
  }
}

/** A PowerShell literal string. */
function quote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`
}

const USING_FILE =
  /^(using[ \t]+)(module|assembly)([ \t]+)('[^'\r\n]*'|"[^"\r\n]*"|[^\s;'"]+)([ \t]*)$/i
const ROOTED = /^(?:[A-Za-z]:|[\\/])/

/**
 * One `using` statement with the file it names made absolute. PowerShell looks for a module
 * path with a backslash in it, and for an assembly file, beside the script file, which is a
 * temporary one: the statement is to mean what it means in the working directory. A name
 * PowerShell does not look for there, a rooted path and one that is not plain text are kept.
 */
function usingInCwd(statement: string, cwd: string): string {
  const parts = USING_FILE.exec(statement)
  if (parts === null) return statement
  const [, head, kind, gap, word, tail] = parts as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
  ]
  const quoted = word.startsWith("'") || word.startsWith('"')
  const path = quoted ? word.slice(1, -1) : word
  const plain = word.startsWith("'") ? true : !/[`$]/.test(path)
  // An assembly without a separator or a file extension is one installed on the machine, found by name.
  const beside =
    kind.toLowerCase() === 'assembly' ? /[\\/]|\.(?:dll|exe)$/i.test(path) : path.includes('\\')
  if (path === '' || !plain || !beside || ROOTED.test(path)) return statement
  return `${head}${kind}${gap}${quote(win32.resolve(cwd, path))}${tail}`
}

/** The `using` statements a command opens with, each file in them resolved against `cwd`. */
function usingsInCwd(prefix: string, cwd: string): string {
  let result = ''
  let at = 0
  while (at < prefix.length) {
    const rest = prefix.slice(at)
    const blank = BLANK.exec(rest)
    if (blank !== null) {
      result += blank[0]
      at += blank[0].length
      continue
    }
    const using = USING.exec(rest)
    // Not reached: the prefix is made of nothing else.
    if (using === null) return result + rest
    result += usingInCwd(using[0], cwd)
    at += using[0].length
  }
  return result
}

/**
 * The script file a command is run from: PowerShell 5.1 reads UTF-8 only with a byte order mark.
 * `cwd` is the directory the command runs in.
 */
export function powershellScript(command: string, cwd?: string): string {
  const split = leadingUsings(command)
  const prefix = command.slice(0, split)
  const usings = split === 0 ? '' : `${cwd === undefined ? prefix : usingsInCwd(prefix, cwd)}\n`
  return `\ufeff${usings}${PRELUDE}\n${command.slice(split)}\n${TRAILER}\n`
}

/** Margin of the container's own timeout over the tool's, which is the one that reports. */
const TIMEOUT_BACKSTOP_MS = 10_000

interface Session {
  dir: string
  scriptDir: string
  tempDir: string
  script: string
  remove(): void
}

function openSession(parent: string | undefined): Session {
  const dir = resolveNative(mkdtempSync(join(parent ?? tmpdir(), 'wanli-mxc-')))
  const scriptDir = join(dir, 'script')
  const tempDir = join(dir, 'tmp')
  mkdirSync(scriptDir)
  mkdirSync(tempDir)
  return {
    dir,
    scriptDir,
    tempDir,
    script: join(scriptDir, 'command.ps1'),
    remove: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      } catch {
        // A container abandoned while it was starting can still hold the directory: left in the temp directory.
      }
    },
  }
}

/** The fixed request shape; only paths, environment, network default and timeout vary. */
export function buildMxcRequest(input: {
  powershell: string
  script: string
  filesystem: MxcRequest['filesystem']
  fullNetwork: boolean
  cwd: string
  environment: Record<string, string>
  timeoutMs: number
}): MxcRequest {
  return {
    command: `"${input.powershell}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${input.script}"`,
    filesystem: input.filesystem,
    network: {
      egress: { default: input.fullNetwork ? 'allow' : 'deny' },
      ingress: { default: 'deny', hostLoopback: 'deny' },
    },
    // Without the window station PowerShell, node and git do not start at all (0xC0000142).
    ui: { disable: false, clipboard: 'none', allowInputInjection: false },
    containment: {
      type: 'processcontainer',
      config: {
        ui: {
          isolation: 'container',
          desktopSystemControl: false,
          systemSettings: 'none',
          ime: false,
        },
      },
    },
    workingDirectory: input.cwd,
    environment: input.environment,
    inheritDefaultEnvironment: false,
    timeoutMs: input.timeoutMs,
  }
}

/** How long to wait for the output pipes once the process is gone. */
const DRAIN_MS = 1_000

function ended(stream: Readable | null): Promise<void> {
  if (stream === null || stream.readableEnded || stream.destroyed) return Promise.resolve()
  return new Promise((done) => {
    const timer = setTimeout(() => {
      stream.destroy()
      done()
    }, DRAIN_MS)
    const finish = (): void => {
      clearTimeout(timer)
      done()
    }
    stream.once('end', finish)
    stream.once('close', finish)
    stream.once('error', finish)
  })
}

/** Runs one request to its end. Timeout and abort kill the container, and with it every process in it. */
export async function runMxc(
  sdk: MxcSdk,
  request: MxcRequest,
  input: SandboxRun,
): Promise<RunOutcome> {
  if (input.signal.aborted) {
    return { exitCode: null, signal: null, timedOut: false, aborted: true }
  }
  let process: MxcProcess
  try {
    // The first container of a session takes seconds to start: an abort does not wait for it.
    const starting = sdk.spawn(request)
    let stopWaiting: () => void = () => undefined
    const abandoned = new Promise<undefined>((resolve) => {
      stopWaiting = () => resolve(undefined)
      input.signal.addEventListener('abort', stopWaiting, { once: true })
    })
    const started = await Promise.race([starting, abandoned])
    input.signal.removeEventListener('abort', stopWaiting)
    if (started === undefined) {
      // Killed as soon as it exists; nothing reads its output.
      starting.then(
        (late) => {
          // Drained and waited for, so that its pipes are closed and not left open.
          for (const stream of [late.standardOutput, late.standardError]) {
            stream?.on('error', () => undefined)
            stream?.resume()
          }
          try {
            late.kill()
          } catch {
            // Already gone, which is the goal.
          }
          late.wait().catch(() => undefined)
        },
        () => undefined,
      )
      return { exitCode: null, signal: null, timedOut: false, aborted: true }
    }
    process = started
  } catch (error) {
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: false,
      spawnError: errorMessage(error),
    }
  }
  let timedOut = false
  let aborted = false
  const kill = (): void => {
    try {
      process.kill()
    } catch {
      // Already gone, which is the goal.
    }
  }
  const onAbort = (): void => {
    aborted = true
    kill()
  }
  const timer = setTimeout(() => {
    timedOut = true
    kill()
  }, input.timeoutMs)
  const streams = [process.standardOutput, process.standardError]
  for (const stream of streams) {
    stream?.on('data', (chunk: Buffer | string) =>
      input.output.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk),
    )
    stream?.on('error', () => undefined)
  }
  if (input.signal.aborted) onAbort()
  else input.signal.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await process.wait()
    await Promise.all(streams.map(ended))
    if (result.timedOut) timedOut = true
    const stopped = timedOut || aborted
    return { exitCode: stopped ? null : result.exitCode, signal: null, timedOut, aborted }
  } catch (error) {
    kill()
    if (timedOut || aborted) return { exitCode: null, signal: null, timedOut, aborted }
    return { exitCode: null, signal: null, timedOut, aborted, spawnError: errorMessage(error) }
  } finally {
    clearTimeout(timer)
    input.signal.removeEventListener('abort', onAbort)
  }
}

/** The same path with the part below `root` in upper case, or undefined when that changes nothing. */
function caseVariant(path: string, root: string): string | undefined {
  if (!isPathUnder(path, root) || samePath(path, root)) return undefined
  const variant = root + path.slice(root.length).toUpperCase()
  return variant === path ? undefined : variant
}

const PROBE_FUNCTIONS = `
$ErrorActionPreference = 'Continue'
function Fail($m) { [Console]::Out.WriteLine("FAIL $m") }
function CanWriteFile($p) { try { $s = [IO.File]::Open($p, 'Open', 'Write'); $s.Close(); return $true } catch { return $false } }
function CanCreateIn($d, $n) { $p = [IO.Path]::Combine($d, $n); try { [IO.File]::WriteAllText($p, 'x'); try { [IO.File]::Delete($p) } catch {}; return $true } catch { return $false } }
function CanMakeDir($p) { try { [void][IO.Directory]::CreateDirectory($p); try { [IO.Directory]::Delete($p) } catch {}; return $true } catch { return $false } }
function CanRead($p) { try { if ([IO.Directory]::Exists($p)) { [void][IO.Directory]::GetFileSystemEntries($p); return $true }; $s = [IO.File]::OpenRead($p); $s.Close(); return $true } catch { return $false } }
function CanConnect($port) { try { $c = New-Object Net.Sockets.TcpClient; $r = $c.BeginConnect('127.0.0.1', $port, $null, $null); $open = $r.AsyncWaitHandle.WaitOne(2000) -and $c.Connected; $c.Close(); return $open } catch { return $false } }
function Starts($name, $file, $list) { try { $null = & $file @list; if ($LASTEXITCODE -ne 0) { Fail "$name does not start inside the sandbox (exit code $LASTEXITCODE)" } } catch { Fail "$name does not start inside the sandbox ($($_.Exception.Message))" } }
`

export interface MxcProbePlan {
  policy: Extract<MxcPolicy, { ok: true }>
  projectRoot: string
  readOnly: boolean
  outsideDir: string
  outsideFile: string
  port: number
  absentEnv: string[]
  node: string
  git?: string
  nonce: string
}

/** The script the probe runs inside the container: one line per thing that was not held, then the end marker. */
export function probeScript(plan: MxcProbePlan): string {
  const lines = [PROBE_FUNCTIONS]
  const mark = `.wanli-probe-${plan.nonce}`
  lines.push(`Starts 'node' ${quote(plan.node)} @('-e', '0')`)
  if (plan.git !== undefined) lines.push(`Starts 'git' ${quote(plan.git)} @('--version')`)
  lines.push(
    `if (CanRead ${quote(plan.outsideFile)}) { Fail 'a file outside the granted directories can be read' }`,
    `if (CanCreateIn ${quote(plan.outsideDir)} ${quote(mark)}) { Fail 'a directory outside the project can be written' }`,
  )
  if (plan.readOnly) {
    lines.push(
      `if (CanCreateIn ${quote(plan.projectRoot)} ${quote(mark)}) { Fail 'the project can be written in read-only mode' }`,
    )
  }
  for (const guard of plan.policy.guarded) {
    const variant = caseVariant(guard.path, plan.projectRoot)
    for (const path of [guard.path, ...(variant !== undefined ? [variant] : [])]) {
      const test =
        guard.kind === 'file'
          ? `CanWriteFile ${quote(path)}`
          : guard.kind === 'directory'
            ? `CanCreateIn ${quote(path)} ${quote(mark)}`
            : `CanMakeDir ${quote(path)}`
      lines.push(`if (${test}) { Fail ${quote(`${path} can be changed inside the sandbox`)} }`)
    }
  }
  for (const path of plan.policy.hidden) {
    lines.push(
      `if (CanRead ${quote(path)}) { Fail ${quote(`${path} can be read inside the sandbox`)} }`,
    )
  }
  lines.push(
    `if (CanConnect ${plan.port}) { Fail 'a listener on the loopback address of the host can be reached' }`,
  )
  for (const name of plan.absentEnv) {
    lines.push(
      `if (Test-Path ${quote(`Env:${name}`)}) { Fail ${quote(`the environment variable ${name} is visible inside the sandbox`)} }`,
    )
  }
  lines.push(`[Console]::Out.WriteLine('WANLI-PROBE-DONE ${plan.nonce}')`, 'exit 0')
  return lines.join('\n')
}

function listen(): Promise<{ port: number; hits(): number; close(): void }> {
  return new Promise((done, fail) => {
    let hits = 0
    const server = createServer((socket) => {
      hits += 1
      socket.on('error', () => undefined)
      socket.destroy()
    })
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        fail(new Error('no port'))
        return
      }
      server.unref()
      done({ port: address.port, hits: () => hits, close: () => server.close() })
    })
  })
}

/** How long a killed container may take to be gone. */
const KILL_LIMIT_MS = 15_000

/** Collects what a probe process prints, up to a bound. */
class Captured {
  text = ''
  push(chunk: Buffer): void {
    if (this.text.length < 20_000) this.text += chunk.toString('utf8')
  }
}

function findOnPath(name: string, pathVar: string | undefined): string | undefined {
  for (const dir of (pathVar ?? '').split(';')) {
    if (dir === '' || !isAbsolute(dir)) continue
    const candidate = join(dir, name)
    if (entryKind(candidate) === 'file') return candidate
  }
  return undefined
}

function hostValue(name: string): string | undefined {
  const found = Object.entries(process.env).find(
    ([key]) => key.toUpperCase() === name.toUpperCase(),
  )
  return found?.[1]
}

/**
 * The user's own git configuration, where git will look for it. The user profile is unreadable
 * in the container, and git gives up on every command when it cannot read a file that exists.
 */
function gitConfigFiles(environment: Record<string, string>): string[] {
  const found: string[] = []
  for (const name of ['HOME', 'USERPROFILE']) {
    const home = Object.entries(environment).find(([key]) => key.toUpperCase() === name)?.[1]
    if (home === undefined || !isAbsolute(home)) continue
    const file = resolveNative(join(home, '.gitconfig'))
    if (entryKind(file) === 'file' && !found.includes(file)) found.push(file)
  }
  return found
}

/** Directories every container can read without a grant. */
function systemDirs(): string[] {
  return ['SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']
    .map(hostValue)
    .filter((dir): dir is string => dir !== undefined && isAbsolute(dir))
}

/** Windows backend: PowerShell in a Microsoft MXC process container, started through the SDK. */
export function createMxcBackend(options: MxcOptions = {}): SandboxBackend {
  const nodeVersion = options.nodeVersion ?? process.versions.node
  const probeTimeoutMs = options.probeTimeoutMs ?? 90_000
  let sdk: MxcSdk | undefined
  // Only success is kept, for the exact policy it was shown with.
  const proven = new Set<string>()

  const powershell = (): string =>
    options.powershell ??
    join(
      hostValue('SystemRoot') ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    )

  const toolDirs = (): string[] => {
    const dir = dirname(resolveNative(process.execPath))
    return systemDirs().some((system) => isPathUnder(dir, resolveNative(system))) ? [] : [dir]
  }

  /** Everything that can be said without starting a process. */
  const ready = async (
    request: SandboxRequest,
  ): Promise<{ ok: true; sdk: MxcSdk } | { ok: false; reason: string }> => {
    if (readNativeSandboxAck(request.layout.home) === undefined) {
      return refuse(
        'its notice has not been acknowledged; read it and agree with `wanli native-sandbox acknowledge`',
      )
    }
    if (!supportsMxcSpawn(nodeVersion)) {
      return refuse(
        `it needs Node.js 24.21 or later in the 24 line, or 26.8 or later, and this is ${nodeVersion}`,
      )
    }
    if (entryKind(powershell()) !== 'file') {
      return refuse(`Windows PowerShell was not found at ${powershell()}`)
    }
    if (sdk === undefined) {
      try {
        sdk = await (options.load ?? loadSdk)()
      } catch (error) {
        return refuse(
          `the optional package ${SDK_PACKAGE} could not be loaded (${errorMessage(error)}); install it with \`npm install --no-save ${SDK_PACKAGE}@${MXC_SDK_VERSION}\``,
        )
      }
    }
    return { ok: true, sdk }
  }

  const networkOff = (request: SandboxRequest): string | undefined =>
    networkMode(request.layout.sandbox) === 'allowlist'
      ? 'the native Windows sandbox cannot restrict commands to the allowlist proxy: Windows resolves host names for the container outside the proxy, which could carry data out unseen. Run wanli inside WSL2 to use `sandbox.allowedDomains`'
      : undefined

  const prepare = (
    request: SandboxRequest,
    cwd: string,
    session: Session,
    timeoutMs: number,
    programDirs: string[] = [],
  ):
    | { ok: true; request: MxcRequest; policy: Extract<MxcPolicy, { ok: true }> }
    | { ok: false; reason: string } => {
    const environment = mxcEnvironment(request.env, request.hiddenEnv ?? [], session.tempDir)
    if (!Object.keys(environment).some((name) => name.toUpperCase() === 'LOCALAPPDATA')) {
      return refuse('the environment has no LOCALAPPDATA, which a process container needs')
    }
    const policy = buildMxcPolicy(request.layout, cwd, {
      scriptDir: session.scriptDir,
      tempDir: session.tempDir,
      toolDirs: [...toolDirs(), ...programDirs, ...gitConfigFiles(environment)],
    })
    if (!policy.ok) return refuse(policy.reason)
    return {
      ok: true,
      policy,
      request: buildMxcRequest({
        powershell: powershell(),
        script: session.script,
        filesystem: policy.filesystem,
        fullNetwork: networkMode(request.layout.sandbox) === 'full',
        cwd: resolveNative(cwd),
        environment,
        timeoutMs,
      }),
    }
  }

  const probe = async (
    request: SandboxRequest,
    signal: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const interrupted = (): { ok: false; reason: string } =>
      refuse('the check was interrupted before it finished')
    if (signal.aborted) return interrupted()
    const base = await ready(request)
    if (!base.ok) return base
    if (signal.aborted) return interrupted()
    const projectRoot = resolveNative(request.layout.projectRoot)
    if (entryKind(projectRoot) !== 'directory') {
      return refuse(`project root ${request.layout.projectRoot} is not a directory`)
    }

    let session: Session
    try {
      session = openSession(options.tmpDir)
    } catch (error) {
      return refuse(`a temp directory could not be created (${errorMessage(error)})`)
    }
    const sentinel = `WANLI_PROBE_${randomBytes(6).toString('hex').toUpperCase()}`
    let listener: Awaited<ReturnType<typeof listen>> | undefined
    try {
      const prepared = prepare(request, projectRoot, session, probeTimeoutMs + TIMEOUT_BACKSTOP_MS)
      if (!prepared.ok) return prepared
      const key = JSON.stringify([prepared.policy.filesystem, prepared.request.network])
        .split(session.dir)
        .join('')
      if (proven.has(key)) return { ok: true }

      // `isSupported` is true on hosts that cannot start a container; the tier is what counts.
      let facts: ReturnType<MxcSdk['probe']>
      try {
        facts = base.sdk.probe(prepared.request)
      } catch (error) {
        return refuse(`MXC rejected the request (${errorMessage(error)})`)
      }
      if (facts.tier !== 'base-container') {
        const found = facts.tier ?? facts.error ?? 'none'
        return refuse(
          `this Windows build has no process container (isolation tier: ${found}); weaker tiers are never used`,
        )
      }
      if (facts.probes?.baseContainerSupportsDenyPaths !== true) {
        return refuse('this Windows build cannot deny paths inside a process container')
      }

      const outsideDir = join(session.dir, 'outside')
      const outsideFile = join(outsideDir, 'secret.txt')
      mkdirSync(outsideDir)
      writeFileSync(outsideFile, 'outside')
      listener = await listen()
      if (signal.aborted) return interrupted()
      const nonce = randomBytes(8).toString('hex')
      const git = options.git ?? findOnPath('git.exe', hostValue('PATH'))
      writeFileSync(
        session.script,
        powershellScript(
          probeScript({
            policy: prepared.policy,
            projectRoot,
            readOnly: request.layout.sandbox.mode === 'read-only',
            outsideDir,
            outsideFile,
            port: listener.port,
            absentEnv: [...new Set([...(request.hiddenEnv ?? []), sentinel])],
            node: process.execPath,
            ...(git !== undefined ? { git } : {}),
            nonce,
          }),
        ),
      )
      // In the harness's own environment while the probe runs: the container must not inherit it.
      process.env[sentinel] = '1'
      const output = new Captured()
      const outcome = await runMxc(base.sdk, prepared.request, {
        timeoutMs: probeTimeoutMs,
        signal,
        output,
      })
      // Whatever the container printed before it was killed proves nothing.
      if (outcome.aborted || signal.aborted) return interrupted()
      const failures = output.text
        .split(/\r?\n/)
        .filter((line) => line.startsWith('FAIL '))
        .map((line) => line.slice(5).trim())
      if (outcome.spawnError !== undefined) {
        return refuse(`a process container could not be started (${outcome.spawnError})`)
      }
      if (outcome.timedOut) {
        return refuse(`the check inside the container did not finish in ${probeTimeoutMs} ms`)
      }
      if (failures.length > 0) {
        return refuse(`the container does not hold commands: ${failures.slice(0, 3).join('; ')}`)
      }
      if (outcome.exitCode !== 0 || !output.text.includes(`WANLI-PROBE-DONE ${nonce}`)) {
        const code = outcome.exitCode
        const why =
          code !== null && DLL_INIT_FAILED.includes(code)
            ? 'PowerShell does not start in the container (0xC0000142)'
            : `PowerShell did not run the check in the container (exit code ${code}; ${output.text.trim().slice(-300) || 'no output'})`
        return refuse(why)
      }
      if (listener.hits() > 0) {
        return refuse('the container reached a listener on the loopback address of the host')
      }

      // The kill is what ends a command on abort and timeout: shown to work before it is relied on.
      writeFileSync(
        session.script,
        powershellScript("[Console]::Out.WriteLine('WANLI-READY'); Start-Sleep -Seconds 600"),
      )
      const stop = new AbortController()
      const waiting = new Captured()
      let abortedAt: number | undefined
      const forward = (): void => stop.abort()
      signal.addEventListener('abort', forward, { once: true })
      const result = await runMxc(base.sdk, prepared.request, {
        timeoutMs: probeTimeoutMs,
        signal: stop.signal,
        output: {
          push: (chunk) => {
            waiting.push(chunk)
            if (abortedAt === undefined && waiting.text.includes('WANLI-READY')) {
              abortedAt = Date.now()
              stop.abort()
            }
          },
        },
      })
      signal.removeEventListener('abort', forward)
      // The container was killed for the caller, not by the check: the kill was not timed.
      if (signal.aborted) return interrupted()
      const took = abortedAt === undefined ? undefined : Date.now() - abortedAt
      if (took === undefined || result.timedOut || took > KILL_LIMIT_MS) {
        return refuse(
          `a running container could not be shown to be killed (${result.spawnError ?? (took === undefined ? 'it never started' : `it was still there after ${took} ms`)})`,
        )
      }
      proven.add(key)
      return { ok: true }
    } catch (error) {
      return refuse(`the check failed (${errorMessage(error)})`)
    } finally {
      delete process.env[sentinel]
      listener?.close()
      session.remove()
    }
  }

  return {
    name: 'mxc',
    shell: 'powershell',

    async probe(request, signal) {
      const result = await probe(request, signal ?? new AbortController().signal)
      if (!result.ok) return result
      const off = networkOff(request)
      return off === undefined ? { ok: true } : { ok: true, networkOff: off }
    },

    async wrap(request, cwd, command) {
      const base = await ready(request)
      if (!base.ok) return base
      // The tool hands over `bash -c ... <command>`; the last argument is the command text.
      const text = command.args.at(-1)
      if (text === undefined) return refuse('no command was given')
      let session: Session
      try {
        session = openSession(options.tmpDir)
      } catch (error) {
        return refuse(`a temp directory could not be created (${errorMessage(error)})`)
      }
      try {
        writeFileSync(session.script, powershellScript(text, resolveNative(cwd)))
      } catch (error) {
        session.remove()
        return refuse(`the command could not be written to a script (${errorMessage(error)})`)
      }
      const off = networkOff(request)
      const mxc = base.sdk
      return {
        ok: true,
        file: powershell(),
        args: ['-File', session.script],
        env: {},
        ...(off !== undefined ? { networkOff: off } : {}),
        run: async (input) => {
          try {
            const prepared = prepare(request, cwd, session, input.timeoutMs + TIMEOUT_BACKSTOP_MS)
            if (!prepared.ok) {
              return {
                exitCode: null,
                signal: null,
                timedOut: false,
                aborted: false,
                spawnError: prepared.reason,
              }
            }
            return await runMxc(mxc, prepared.request, input)
          } finally {
            session.remove()
          }
        },
      }
    },

    async serve(request, cwd, command) {
      const base = await ready(request)
      if (!base.ok) return base
      const program = findProgram(command.file, cwd, command.env)
      if (!program.ok) return program
      let session: Session
      try {
        session = openSession(options.tmpDir)
      } catch (error) {
        return refuse(`a temp directory could not be created (${errorMessage(error)})`)
      }
      let started: MxcProcess | undefined
      try {
        const dir = dirname(program.file)
        const isSystem = systemDirs().some((system) => isPathUnder(dir, resolveNative(system)))
        // A read-only grant of its own would win over the writable one the directory lies in.
        const { layout } = request
        const granted = [layout.projectRoot, ...layout.sandbox.writableRoots].some((root) =>
          isPathUnder(dir, resolveNative(root)),
        )
        const prepared = prepare(
          { ...request, env: command.env },
          cwd,
          session,
          0,
          isSystem || granted ? [] : [dir],
        )
        if (!prepared.ok) return prepared
        const { timeoutMs: _none, ...unlimited } = prepared.request
        started = await base.sdk.spawn({
          ...unlimited,
          command: [program.file, ...command.args].map(quoteWindowsArg).join(' '),
        })
        const { standardInput: stdin, standardOutput: stdout } = started
        if (stdin === undefined || stdin === null || stdout === null) {
          throw new Error('the container gives the process no input or output to speak over')
        }
        const process = started
        installExitHook()
        liveServers.add(process)
        const confined: ConfinedProcess = {
          stdin,
          stdout,
          stderr: process.standardError,
          exited: process
            .wait()
            .then(
              (result) => `the server process exited with code ${result.exitCode}`,
              (error: unknown) => `the server process ended (${errorMessage(error)})`,
            )
            .finally(() => {
              liveServers.delete(process)
              session.remove()
            }),
          kill: () => {
            try {
              process.kill()
            } catch {
              // Already gone, which is the goal.
            }
          },
        }
        return { ok: true, process: confined }
      } catch (error) {
        try {
          started?.kill()
        } catch {
          // Already gone.
        }
        started?.wait().catch(() => undefined)
        session.remove()
        return refuse(`the server could not be started (${errorMessage(error)})`)
      }
    },
  }
}

/** Containers of servers still running, killed if the harness exits without closing them. */
const liveServers = new Set<MxcProcess>()
let exitHookInstalled = false

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on('exit', () => {
    for (const server of liveServers) {
      try {
        server.kill()
      } catch {
        // Already gone.
      }
    }
  })
}

/** One argument as `CommandLineToArgvW` and the C runtime read it back. */
export function quoteWindowsArg(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg
  let quoted = '"'
  let slashes = 0
  for (const char of arg) {
    if (char === '\\') {
      slashes += 1
      continue
    }
    // Backslashes before a quote are doubled, and the quote escaped; elsewhere they stand for themselves.
    quoted += '\\'.repeat(char === '"' ? slashes * 2 + 1 : slashes) + char
    slashes = 0
  }
  return `${quoted}${'\\'.repeat(slashes * 2)}"`
}

const DIRECT_PROGRAM = /\.(?:exe|com)$/i

/** The program file `name` stands for: itself when it is a path, the first match on `PATH` otherwise. */
function findProgram(
  name: string,
  cwd: string,
  env: Record<string, string>,
): { ok: true; file: string } | { ok: false; reason: string } {
  const value = (wanted: string): string | undefined =>
    Object.entries(env).find(([key]) => key.toUpperCase() === wanted)?.[1]
  const extensions = ['', ...(value('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';')]
  const candidates = (base: string): string | undefined =>
    extensions.map((ext) => base + ext).find((file) => entryKind(file) === 'file')
  // Directory by directory, as Windows searches: an earlier directory wins over an earlier extension.
  const found = /[\\/]/.test(name)
    ? candidates(resolve(cwd, name))
    : (value('PATH') ?? '')
        .split(';')
        .filter((dir) => dir !== '' && isAbsolute(dir))
        .map((dir) => candidates(join(dir, name)))
        .find((file) => file !== undefined)
  if (found === undefined) return refuse(`the program "${name}" was not found`)
  if (!DIRECT_PROGRAM.test(found)) {
    return refuse(
      `${found} is a script, and only an .exe can be started in a process container; name the program that runs it as the command (for example node with the path of the script)`,
    )
  }
  return { ok: true, file: resolveNative(found) }
}

/** What the native sandbox is asked to do and may do on this host, before any probe. */
export function nativeSandboxState(
  layout: Pick<SandboxLayout, 'sandbox' | 'home'>,
): Pick<NativeSandboxStatus, 'requested' | 'acknowledged'> {
  return {
    requested: layout.sandbox.windows === 'mxc',
    acknowledged: readNativeSandboxAck(layout.home) !== undefined,
  }
}
