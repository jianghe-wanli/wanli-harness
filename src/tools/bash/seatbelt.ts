import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  accessSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { errorMessage } from '../../core/errors.ts'
import type { SandboxBackend, SandboxProbe, SandboxRequest } from './backend.ts'
import {
  openEgressSession,
  parseAllowedDomains,
  type AllowList,
  type EgressHooks,
  type EgressSession,
} from './egress.ts'
import { networkMode } from './network.ts'
import {
  HIDDEN_HOME_PATHS,
  cacheEnv,
  entryKind,
  gitScan,
  unscannedReason,
  type HiddenPath,
  type SandboxLayout,
} from './sandbox.ts'

/** The system's own program; never looked up on `PATH`, which a project can influence. */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

const OFF_HINT =
  'To run commands unconfined instead, set `sandbox.mode: off` in the user config (~/.wanli/config.yaml).'

/** Directories every process of the host shares for scratch files; commands get their own instead. */
const SHARED_TEMP = ['/private/tmp', '/private/var/tmp']

export interface SeatbeltOptions {
  /** `sandbox-exec` binary; `/usr/bin/sandbox-exec` when omitted. */
  sandboxExecPath?: string
  /** Replaces the allowlist proxy's name resolution and outgoing connections, for tests. */
  egress?: EgressHooks
}

export type SeatbeltProfile =
  | {
      ok: true
      /** Everything `sandbox-exec` is given before the command: the profile and its parameters. */
      args: string[]
      hidden: HiddenPath[]
      /** The directories the command may write, besides its scratch directory. */
      writable: string[]
    }
  | { ok: false; reason: string }

export interface SeatbeltExtras {
  /** The command's own scratch directory, the only place writable in every mode. */
  temp: string
  /** The loopback port of the relay to the allowlist proxy: the only address the command may connect to. */
  proxyPort?: number
}

/** Resolves symlinks, and the case of names, in the part of `path` that exists: Seatbelt matches resolved paths. */
export function canonical(path: string): string {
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

function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
}

function depth(path: string): number {
  return path.split(sep).filter((part) => part !== '').length
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function exists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

function ancestors(path: string): string[] {
  const found: string[] = []
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) found.push(dir)
  return found
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** The shared scratch directories of this host: `/tmp`, and the user's own when it is where macOS puts it. */
function sharedTemp(): string[] {
  const own = canonical(tmpdir())
  // A `TMPDIR` pointed somewhere else (a home directory, say) is not a scratch directory to hide.
  const usual = isInside(own, '/private/var/folders') && own !== '/private/var/folders'
  return [...SHARED_TEMP, ...(usual ? [own] : [])]
}

interface Rule {
  path: string
  allow: boolean
}

/**
 * Builds the Seatbelt profile for one command, with every path passed as a parameter so that
 * no name from the project is ever read as profile text.
 *
 * Everything is denied unless a rule allows it. The host filesystem is readable except the
 * harness home, the credential paths of the user's home and the shared scratch directories;
 * the project, the working directory, `sandbox.readableRoots` and writable roots stay visible
 * where they lie below one of those. The deepest path wins, and a path shown by name wins over
 * hiding the same path. Writable are the roots of `workspace-write` and the command's own
 * scratch directory; `.wanli`, the harness home, git hooks and the git config stay read-only
 * in them. Rules match paths, so every directory above a protected path is also kept from
 * being renamed or removed: moved away, what it holds would no longer be protected.
 */
export function buildSeatbeltProfile(
  layout: SandboxLayout,
  cwd: string,
  extras: SeatbeltExtras,
): SeatbeltProfile {
  const { sandbox } = layout
  const mode = networkMode(sandbox)
  if (extras.proxyPort !== undefined && mode === 'full') {
    return { ok: false, reason: 'the allowlist proxy is only used while sandbox.network is false' }
  }
  if (
    extras.proxyPort !== undefined &&
    !(Number.isInteger(extras.proxyPort) && extras.proxyPort > 0 && extras.proxyPort < 65536)
  ) {
    return { ok: false, reason: 'the allowlist proxy has no usable port' }
  }

  const params: string[] = []
  const names = new Map<string, string>()
  const param = (path: string): string => {
    let name = names.get(path)
    if (name === undefined) {
      name = `P${names.size}`
      names.set(path, name)
      params.push('-D', `${name}=${path}`)
    }
    return `(param "${name}")`
  }
  const subpath = (path: string): string => `(subpath ${param(path)})`
  const literal = (path: string): string => `(literal ${param(path)})`

  const readable: string[] = []
  for (const root of sandbox.readableRoots) {
    if (typeof root !== 'string' || !isAbsolute(root)) {
      return { ok: false, reason: `sandbox.readableRoots entry "${root}" is not an absolute path` }
    }
    const real = canonical(root)
    // A root that does not exist shows nothing; leaving it out only tightens the sandbox.
    if (exists(real) && !readable.includes(real)) readable.push(real)
  }

  const projectRoot = canonical(layout.projectRoot)
  const home = canonical(layout.home)
  const temp = canonical(extras.temp)
  const writable: string[] = []
  const guarded: string[] = []
  if (sandbox.mode === 'workspace-write') {
    if (layout.projectReadOnly !== true) writable.push(projectRoot)
    for (const root of sandbox.writableRoots) {
      if (typeof root !== 'string' || !isAbsolute(root)) {
        return {
          ok: false,
          reason: `sandbox.writableRoots entry "${root}" is not an absolute path`,
        }
      }
      const real = canonical(root)
      // A root that does not exist makes nothing writable; leaving it out only tightens the sandbox.
      if (isDirectory(real) && !writable.includes(real)) writable.push(real)
    }

    const scan = gitScan(projectRoot)
    const { unscanned } = scan
    if (
      unscanned !== undefined &&
      writable.some((root) => isInside(unscanned, root) || isInside(root, unscanned))
    ) {
      return { ok: false, reason: unscannedReason(unscanned) }
    }
    const targets = [join(projectRoot, '.wanli'), home, ...scan.targets]
    for (const target of targets) {
      const inside = writable.find((root) => isInside(root, canonical(target)))
      if (inside !== undefined) {
        return {
          ok: false,
          reason: `writable directory ${inside} lies inside ${target}, which must stay read-only; move the project or remove it from sandbox.writableRoots`,
        }
      }
    }
    const exposed = (path: string): boolean => writable.some((root) => isInside(path, root))
    for (const target of targets) {
      const entry = join(canonical(dirname(target)), basename(target))
      const real = canonical(entry)
      if (!exposed(entry) && !exposed(real)) continue
      let isSymlink = false
      try {
        isSymlink = lstatSync(entry).isSymbolicLink()
      } catch {
        // Missing: the rule below keeps a command from creating it.
      }
      if (isSymlink) {
        // The command could replace the link, and the protected name would lead somewhere writable.
        return {
          ok: false,
          reason: `${entry} is a symbolic link inside a writable directory, so it cannot be kept read-only; replace it with a real file or directory`,
        }
      }
      guarded.push(entry)
    }
  }

  const skills = join(home, 'skills')
  const shown = [
    ...writable,
    projectRoot,
    canonical(cwd),
    ...readable,
    // Skills are instructions the model is given anyway, and may come with scripts it is told to run.
    ...(isDirectory(skills) ? [canonical(skills)] : []),
  ]
  const secrets = [
    home,
    ...(layout.userHome === undefined
      ? []
      : HIDDEN_HOME_PATHS.map((name) => canonical(join(layout.userHome as string, name)))),
  ]
  const hiding = [...new Set([...sharedTemp(), ...secrets])].filter(
    (path) => path !== sep && !shown.includes(path),
  )
  const reads: Rule[] = [
    ...hiding.map((path) => ({ path, allow: false })),
    ...[...new Set(shown)].map((path) => ({ path, allow: true })),
  ].sort((a, b) => depth(a.path) - depth(b.path))

  /** Whether the deepest rule above `path` hides it. */
  const isHidden = (path: string): boolean => {
    let verdict = false
    for (const rule of reads) if (isInside(path, rule.path)) verdict = !rule.allow
    return verdict
  }
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    // Only what the command started itself: no other process of the host can be signalled or inspected.
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    // Named semaphores, which process pools of common runtimes need; shared memory stays denied.
    '(allow ipc-posix-sem)',
    '(allow file-read*)',
  ]
  for (const rule of reads) {
    lines.push(`(${rule.allow ? 'allow' : 'deny'} file-read* ${subpath(rule.path)})`)
  }

  lines.push(
    '(allow file-write-data (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))',
  )
  // What cannot be read cannot be written either, or moved to where it can be read.
  const concealed = hiding.filter((path) => writable.some((root) => isInside(path, root)))
  const writes: Rule[] = [
    ...writable.map((path) => ({ path, allow: true })),
    ...concealed.map((path) => ({ path, allow: false })),
  ].sort((a, b) => depth(a.path) - depth(b.path))
  for (const rule of writes) {
    lines.push(`(${rule.allow ? 'allow' : 'deny'} file-write* ${subpath(rule.path)})`)
  }
  const pinned = new Set<string>()
  for (const path of concealed) {
    for (const dir of ancestors(path)) {
      if (writable.some((root) => isInside(dir, root))) pinned.add(dir)
    }
  }
  for (const entry of guarded) {
    lines.push(`(deny file-write* ${subpath(entry)})`)
    for (const dir of ancestors(entry)) {
      if (writable.some((root) => isInside(dir, root))) pinned.add(dir)
    }
  }
  for (const dir of pinned) lines.push(`(deny file-write* ${literal(dir)})`)

  // After everything else, so these hold wherever the directories lie.
  const own: { path: string; write: boolean }[] = [{ path: temp, write: true }]
  if (layout.spillDir !== undefined && isDirectory(layout.spillDir)) {
    own.push({ path: canonical(layout.spillDir), write: false })
  }
  if (layout.privateDir !== undefined) {
    const dir = canonical(layout.privateDir)
    if (!isDirectory(dir)) return { ok: false, reason: `${dir} is not a directory` }
    own.push({ path: dir, write: true })
  }
  for (const { path, write } of own) {
    lines.push(`(allow file-read* ${subpath(path)})`)
    lines.push(`(${write ? 'allow' : 'deny'} file-write* ${subpath(path)})`)
  }
  // Programs resolve a path by looking at each directory on the way to it.
  const above = new Set(
    [...shown, ...own.map((entry) => entry.path)].flatMap(ancestors).filter(isHidden),
  )
  for (const dir of above) lines.push(`(allow file-read-metadata ${literal(dir)})`)
  // The system prompt names skill files by this path, also when it is a link to somewhere else.
  if (isDirectory(skills) && canonical(skills) !== skills) {
    lines.push(`(allow file-read* ${literal(skills)})`)
  }

  // What the check of the sandbox looks for: every hidden path, and one entry of it that must be gone.
  const hidden: HiddenPath[] = []
  for (const path of secrets) {
    const kind = entryKind(path)
    if (kind === undefined || shown.includes(path) || hidden.some((entry) => entry.path === path))
      continue
    const entry: HiddenPath = { path, kind }
    if (kind === 'directory') {
      const witness = listDir(path)
        .map((name) => join(path, name))
        .find((inner) => isHidden(inner) && !above.has(inner) && inner !== skills)
      if (witness !== undefined) entry.witness = witness
    }
    hidden.push(entry)
  }

  if (mode === 'full') {
    lines.push('(allow network*)', '(allow system-socket)')
  } else if (extras.proxyPort !== undefined) {
    lines.push(`(allow network-outbound (remote ip "localhost:${extras.proxyPort}"))`)
  }

  return { ok: true, args: ['-p', lines.join('\n'), ...params], hidden, writable }
}

const liveDirs = new Set<string>()
let exitHook = false

/** A scratch directory for one command, which only this user can enter. */
function makeTemp(): string {
  const dir = mkdtempSync(join(canonical(tmpdir()), 'wanli-sbx-'))
  liveDirs.add(dir)
  if (!exitHook) {
    exitHook = true
    process.on('exit', () => {
      for (const left of liveDirs) removeTree(left)
    })
  }
  // Apple's developer tools (`git`, `python3`, `clang`) look their real program up here, slowly
  // and noisily when the entry is missing. The host's own answer is given to each command.
  try {
    copyFileSync(join(tmpdir(), 'xcrun_db'), join(dir, 'xcrun_db'))
  } catch {
    // No cache on this host: the tools look the program up themselves.
  }
  return dir
}

/**
 * Removes a scratch directory. One the command made unremovable (a read-only directory with files in it) is left to
 * the system's temp cleanup: making it writable again would mean following paths a leftover process can still swap.
 */
function removeTree(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  } catch {
    // The command's result matters more than the leftover.
  }
}

function removeTemp(dir: string): void {
  removeTree(dir)
  liveDirs.delete(dir)
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** A listener on the host's loopback address that hands every connection to the proxy's socket. */
interface Relay {
  port: number
  close(): Promise<void>
}

function openRelay(socketPath: string): Promise<Relay> {
  return new Promise((done, fail) => {
    const sockets = new Set<Socket>()
    const server: Server = createServer({ allowHalfOpen: true }, (client) => {
      const upstream = connect({ path: socketPath, allowHalfOpen: true })
      const drop = (): void => {
        client.destroy()
        upstream.destroy()
      }
      for (const socket of [client, upstream]) {
        sockets.add(socket)
        socket.on('error', drop)
        socket.on('close', () => {
          sockets.delete(socket)
          drop()
        })
      }
      client.pipe(upstream)
      upstream.pipe(client)
    })
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', fail)
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      // An idle listener must not keep the harness alive.
      server.unref()
      done({
        port,
        close: () =>
          new Promise((closed) => {
            server.close(() => closed())
            for (const socket of sockets) socket.destroy()
          }),
      })
    })
  })
}

function proxyEnv(port: number): Record<string, string> {
  const proxy = `http://127.0.0.1:${port}`
  const local = 'localhost,127.0.0.1,::1'
  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    ALL_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    all_proxy: proxy,
    NO_PROXY: local,
    no_proxy: local,
    NODE_USE_ENV_PROXY: '1',
  }
}

/** What a command gets besides its own environment: its scratch directory and a cache npm can write. */
function commandEnv(
  layout: SandboxLayout,
  env: Record<string, string>,
  temp: string,
): Record<string, string> {
  const cache = cacheEnv(layout, env).npm_config_cache
  return {
    ...env,
    ...(cache !== undefined ? { npm_config_cache: join(temp, '.npm') } : {}),
    TMPDIR: temp,
  }
}

function runConfined(
  file: string,
  args: string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string; stderr: string; error: string }> {
  return new Promise((done) => {
    execFile(
      file,
      args,
      { env, cwd, timeout: timeoutMs, killSignal: 'SIGKILL', ...(signal ? { signal } : {}) },
      (error, stdout, stderr) => {
        done({
          ok: error === null,
          stdout: String(stdout).trim().slice(0, 500),
          stderr: String(stderr).trim().slice(0, 500),
          error: error === null ? '' : errorMessage(error),
        })
      },
    )
  })
}

/**
 * Run under the profile of a real command. `$1` is a directory the harness itself can write and
 * the command must not; `$2` a port on the host's loopback address that must be out of reach, or
 * empty with the full network. After `--` come the places that must stay unwritable, and after
 * the next `--` the hidden paths as `kind path witness` triples.
 */
const HOLD_CHECK_SCRIPT = `
outside=$1; port=$2; shift 2
if ! { : > "$TMPDIR/.wanli-probe"; } 2>/dev/null; then echo "the command cannot write its own scratch directory ($TMPDIR)"; exit 1; fi
if { : > "$outside/.wanli-probe-$$"; } 2>/dev/null; then
  rm -f "$outside/.wanli-probe-$$"; echo "$outside can be written inside the sandbox, so the profile is not in force"; exit 1
fi
[ "$1" = -- ] && shift
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do
  if { : > "$1/.wanli-probe-$$"; } 2>/dev/null; then
    rm -f "$1/.wanli-probe-$$"; echo "$1 can be written inside the sandbox"; exit 1
  fi
  shift
done
[ "$1" = -- ] && shift
while [ "$#" -ge 3 ]; do
  kind=$1; path=$2; witness=$3; shift 3
  if [ "$kind" = file ]; then
    if { : < "$path"; } 2>/dev/null; then echo "$path can be read inside the sandbox"; exit 1; fi
    continue
  fi
  if ls "$path" >/dev/null 2>&1; then echo "$path can be listed inside the sandbox"; exit 1; fi
  if [ -n "$witness" ] && { [ -e "$witness" ] || [ -L "$witness" ]; }; then
    echo "$path is visible inside the sandbox ($witness)"; exit 1
  fi
done
if [ -n "$port" ] && (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
  echo "a listener on the host's loopback address can be reached from the sandbox"; exit 1
fi
echo held
`

const ALLOWED_NAME = 'allowed.wanli-probe.invalid'
const DENIED_NAME = 'denied.wanli-probe.invalid'

/**
 * Run under the profile of allowlist mode. Fails unless a listener on the host's loopback
 * (port in `$1`) is out of reach, the proxy tunnels to the allowed test name and refuses the other.
 */
const NETWORK_CHECK_SCRIPT = `
if (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; then
  echo "a listener on the host's loopback address can be reached directly from the sandbox"; exit 1
fi
port=\${HTTP_PROXY##*:}
case $port in ''|*[!0-9]*) echo "HTTP_PROXY is not set for the command"; exit 1 ;; esac
ask() {
  if ! exec 3<>"/dev/tcp/127.0.0.1/$port"; then echo "the proxy cannot be reached on 127.0.0.1:$port"; exit 1; fi
  printf 'CONNECT %s:443 HTTP/1.1\\r\\nHost: %s:443\\r\\n\\r\\n' "$1" "$1" >&3
  read -r -t 5 status <&3 || status=
}
ask ${ALLOWED_NAME}
case $status in *' 200 '*) ;; *) echo "the proxy did not open a tunnel to an allowed host (answer: $status)"; exit 1 ;; esac
read -r -t 5 _ <&3
read -r -t 5 nonce <&3 || nonce=
exec 3>&-
ask ${DENIED_NAME}
case $status in *' 403 '*) ;; *) echo "the proxy did not refuse a host that is not allowed (answer: $status)"; exit 1 ;; esac
exec 3>&-
echo "tunnel:$nonce"
`

const PROBE_SHELL = '/bin/bash'

function canaryListener(
  onConnection: (socket: Socket) => void,
): Promise<{ port: number; close(): void }> {
  return new Promise((done, fail) => {
    const server = createServer(onConnection)
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.unref()
      done({ port, close: () => server.close() })
    })
  })
}

type Check = { ok: true } | { ok: false; reason: string }

/** macOS backend: `sandbox-exec` with a Seatbelt profile built for each command. */
export function createSeatbeltBackend(options: SeatbeltOptions = {}): SandboxBackend {
  const sandboxExec = options.sandboxExecPath ?? SANDBOX_EXEC

  /** Proves that the profile is in force: nothing outside is writable, hidden paths are gone, loopback is out of reach. */
  const proveHold = async (request: SandboxRequest, signal?: AbortSignal): Promise<Check> => {
    const { layout } = request
    const cwd = canonical(layout.projectRoot)
    const temp = makeTemp()
    let reached = 0
    let canary: { port: number; close(): void } | undefined
    try {
      const mode = networkMode(layout.sandbox)
      if (mode !== 'full') {
        canary = await canaryListener((socket) => {
          reached += 1
          socket.destroy()
        })
      }
      const built = buildSeatbeltProfile(layout, cwd, { temp })
      if (!built.ok) return built
      // Somewhere the harness can write and the command must not: what tells a profile in force from none.
      const home = canonical(layout.home)
      const canWrite = (dir: string): boolean => {
        try {
          accessSync(dir, constants.W_OK)
          return isDirectory(dir)
        } catch {
          return false
        }
      }
      const outside = [dirname(temp), home].find(
        // The harness home is kept from commands wherever it lies, a writable root included.
        (dir) =>
          canWrite(dir) &&
          (isInside(dir, home) || !built.writable.some((root) => isInside(dir, root))),
      )
      if (outside === undefined) {
        return {
          ok: false,
          reason: `the sandbox cannot be checked: the temp directory (${dirname(temp)}) lies in a directory commands may write, and the harness home is not writable. Point TMPDIR outside the project and sandbox.writableRoots.`,
        }
      }
      const unwritable = [
        home,
        ...(layout.sandbox.mode === 'read-only' || layout.projectReadOnly === true ? [cwd] : []),
      ].filter(isDirectory)
      const ran = await runConfined(
        sandboxExec,
        [
          ...built.args,
          '--',
          PROBE_SHELL,
          '-c',
          HOLD_CHECK_SCRIPT,
          'bash',
          outside,
          canary === undefined ? '' : String(canary.port),
          '--',
          ...unwritable,
          '--',
          ...built.hidden.flatMap((entry) => [entry.kind, entry.path, entry.witness ?? '']),
        ],
        commandEnv(layout, request.env, temp),
        cwd,
        10_000,
        signal,
      )
      if (signal?.aborted === true) {
        return { ok: false, reason: 'the check of the sandbox was interrupted' }
      }
      if (!ran.ok && ran.stdout !== '') {
        return {
          ok: false,
          reason: `the sandbox could not be shown to hold commands: ${ran.stdout}. ${OFF_HINT}`,
        }
      }
      if (!ran.ok) {
        const failure = ran.stderr !== '' ? ran.stderr : ran.error
        return {
          ok: false,
          reason: `sandbox-exec could not start a sandbox (${failure}). ${OFF_HINT}`,
        }
      }
      if (ran.stdout !== 'held' || reached !== 0) {
        return {
          ok: false,
          reason: `the sandbox could not be shown to hold commands: ${reached !== 0 ? "a listener on the host's loopback address was reached from the sandbox" : 'the check did not run to its end'}. ${OFF_HINT}`,
        }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: `the sandbox could not be checked (${errorMessage(error)})` }
    } finally {
      canary?.close()
      removeTemp(temp)
    }
  }

  /** Proves, without the real network, that the relay and the proxy pass an allowed host and refuse another, and that nothing else is reachable. */
  const checkNetwork = async (request: SandboxRequest): Promise<Check> => {
    const { layout } = request
    const parsed = parseAllowedDomains(layout.sandbox.allowedDomains)
    if (!parsed.ok) return parsed
    const test = parseAllowedDomains([ALLOWED_NAME])
    if (!test.ok) return test

    const nonce = randomBytes(8).toString('hex')
    let direct = 0
    let viaProxy = 0
    let canary: { port: number; close(): void }
    try {
      canary = await canaryListener((socket) => {
        direct += 1
        socket.on('error', () => socket.destroy())
        socket.end(`${nonce}\n`)
      })
    } catch (error) {
      return { ok: false, reason: `the network check could not listen (${errorMessage(error)})` }
    }
    let session: EgressSession | undefined
    let relay: Relay | undefined
    const temp = makeTemp()
    try {
      try {
        session = await openEgressSession(test.list, {
          lookup: () => Promise.resolve([{ address: '192.0.2.1', family: 4 }]),
          dial: () =>
            new Promise((done, fail) => {
              viaProxy += 1
              const socket = connect({ host: '127.0.0.1', port: canary.port, allowHalfOpen: true })
              socket.once('connect', () => done(socket))
              socket.once('error', fail)
            }),
        })
        relay = await openRelay(join(session.dir, 'proxy.sock'))
      } catch (error) {
        return { ok: false, reason: `the proxy could not start (${errorMessage(error)})` }
      }
      const cwd = canonical(layout.projectRoot)
      const built = buildSeatbeltProfile(layout, cwd, { temp, proxyPort: relay.port })
      if (!built.ok) return built
      const ran = await runConfined(
        sandboxExec,
        [...built.args, '--', PROBE_SHELL, '-c', NETWORK_CHECK_SCRIPT, 'bash', String(canary.port)],
        { ...commandEnv(layout, request.env, temp), ...proxyEnv(relay.port) },
        cwd,
        15_000,
      )
      if (!ran.ok) {
        return {
          ok: false,
          reason: [ran.stdout, ran.stderr].find((text) => text !== '') ?? ran.error,
        }
      }
      const activity = session.activity()
      const saw = (action: string, name: string): boolean =>
        activity.some((entry) => entry.action === action && entry.target === `${name}:443`)
      if (ran.stdout !== `tunnel:${nonce}`) {
        return { ok: false, reason: 'the tunnel through the proxy did not carry data' }
      }
      // Each side is counted once: the tunnel reached the listener, and nothing else did.
      if (direct !== 1 || viaProxy !== 1) {
        return { ok: false, reason: 'the test listener was reached other than through the proxy' }
      }
      if (!saw('allowed', ALLOWED_NAME) || !saw('denied', DENIED_NAME)) {
        return { ok: false, reason: 'the proxy did not record what it allowed and denied' }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: errorMessage(error) }
    } finally {
      canary.close()
      await relay?.close()
      await session?.close()
      removeTemp(temp)
    }
  }

  // Only success is kept: a host repaired mid-session gets its network on the next command.
  let networkProven = false
  const proveNetwork = async (request: SandboxRequest): Promise<Check> => {
    if (networkProven) return { ok: true }
    const result = await checkNetwork(request)
    networkProven = result.ok
    return result
  }

  const unavailable = (): string | undefined =>
    isExecutable(sandboxExec)
      ? undefined
      : `sandbox-exec was not found at ${sandboxExec}, so commands cannot be confined on this Mac. ${OFF_HINT}`

  return {
    name: 'seatbelt',
    platform: 'macos',

    async probe(request, signal): Promise<SandboxProbe> {
      const missing = unavailable()
      if (missing !== undefined) return { ok: false, reason: missing }
      if (!isDirectory(request.layout.projectRoot)) {
        return {
          ok: false,
          reason: `project root ${request.layout.projectRoot} is not a directory`,
        }
      }
      const held = await proveHold(request, signal)
      if (!held.ok) return held
      if (networkMode(request.layout.sandbox) !== 'allowlist') return { ok: true }
      networkProven = false
      const network = await proveNetwork(request)
      if (signal?.aborted === true) {
        return { ok: false, reason: 'the check of the sandbox was interrupted' }
      }
      return network.ok ? { ok: true } : { ok: true, networkOff: network.reason }
    },

    async wrap(request, cwd, command) {
      const missing = unavailable()
      if (missing !== undefined) return { ok: false, reason: missing }
      const { layout } = request

      let list: AllowList | undefined
      let networkOff: string | undefined
      if (networkMode(layout.sandbox) === 'allowlist') {
        const parsed = parseAllowedDomains(layout.sandbox.allowedDomains)
        const proven = parsed.ok ? await proveNetwork(request) : parsed
        if (!proven.ok) networkOff = proven.reason
        else if (parsed.ok) list = parsed.list
      }

      let session: EgressSession | undefined
      let relay: Relay | undefined
      let temp: string | undefined
      const release = async (): Promise<void> => {
        await relay?.close()
        await session?.close()
        if (temp !== undefined) removeTemp(temp)
      }
      try {
        if (list !== undefined) {
          try {
            session = await openEgressSession(list, options.egress)
            relay = await openRelay(join(session.dir, 'proxy.sock'))
          } catch (error) {
            await session?.close()
            session = undefined
            networkOff = `the proxy could not start (${errorMessage(error)})`
          }
        }
        temp = makeTemp()
        const built = buildSeatbeltProfile(layout, cwd, {
          temp,
          ...(relay !== undefined ? { proxyPort: relay.port } : {}),
        })
        if (!built.ok) {
          await release()
          return built
        }
        const open = session
        return {
          ok: true,
          file: sandboxExec,
          args: [...built.args, '--', command.file, ...command.args],
          env: {
            ...commandEnv(layout, command.env, temp),
            ...(relay !== undefined ? proxyEnv(relay.port) : {}),
          },
          network: {
            finish: async () => {
              const activity = open?.activity() ?? []
              await release()
              return activity
            },
          },
          ...(networkOff !== undefined ? { networkOff } : {}),
        }
      } catch (error) {
        await release()
        throw error
      }
    },
  }
}
