import { execFile } from 'node:child_process'
import {
  accessSync,
  constants,
  type Dirent,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { SandboxConfig } from '../../core/config.ts'
import { errorMessage } from '../../core/errors.ts'
import { SANDBOX_NET_DIR, SANDBOX_NODE } from './egress.ts'
import { INTEROP_CHECK_SCRIPT, withoutInteropEnv, type WslHost } from './wsl.ts'

export interface SandboxLayout {
  sandbox: SandboxConfig
  projectRoot: string
  /** Harness home; never writable from inside the sandbox. */
  home: string
  /** Host directory with spilled outputs, exposed read-only. */
  spillDir?: string
  /** The user's home directory; the credential paths in it are hidden. Nothing is hidden there when omitted. */
  userHome?: string
  /** Keeps the project read-only in `workspace-write`: only `sandbox.writableRoots` are writable. */
  projectReadOnly?: boolean
  /** A directory the process may write wherever it lies, the harness home included. */
  privateDir?: string
}

/**
 * Variables added to a sandboxed command so that npm can work: its cache is in
 * the home directory, which commands cannot write, and `npm install` fails on
 * it with EROFS. The cache moves to the command's own `/tmp` unless the user
 * chose one or made the usual one writable.
 */
export function cacheEnv(
  layout: SandboxLayout,
  env: Record<string, string>,
): Record<string, string> {
  const chosen = Object.entries(env).some(
    ([name, value]) => name.toLowerCase() === 'npm_config_cache' && value !== '',
  )
  if (chosen || layout.userHome === undefined) return {}
  const cache = join(layout.userHome, '.npm')
  const writable = [
    ...(layout.projectReadOnly === true ? [] : [layout.projectRoot]),
    ...layout.sandbox.writableRoots,
  ]
  // A root that does not exist is not mounted, so it makes nothing writable.
  const usable =
    layout.sandbox.mode === 'workspace-write' &&
    writable.some((root) => isDirectory(root) && isInside(cache, root))
  return usable ? {} : { npm_config_cache: '/tmp/.npm' }
}

/** A path the sandbox hides, and an entry that was in it on the host, used to check that it is gone. */
export interface HiddenPath {
  path: string
  kind: 'directory' | 'file'
  witness?: string
}

/** The proxy socket directory and the runtime for the forwarder, on the host. */
export interface EgressMount {
  dir: string
  node: string
}

export type BwrapArgs =
  { ok: true; args: string[]; hidden: HiddenPath[] } | { ok: false; reason: string }

// `mask` puts an empty read-only directory over a directory, `blank` an unreadable empty file over a file.
type Mount =
  | { path: string; rank: 0; kind: 'bind' }
  | { path: string; rank: 1; kind: 'dev' | 'proc' | 'tmpfs' }
  | { path: string; rank: 2; kind: 'ro-bind' | 'mask' | 'blank' | 'bind' }
  | { path: string; rank: 2; kind: 'symlink'; target: string }

/** Resolves symlinks in the part of `path` that exists; the rest is kept as written. */
export function resolveExisting(path: string): string {
  const absolute = resolve(path)
  const missing: string[] = []
  let current = absolute
  for (;;) {
    try {
      return join(realpathSync(current), ...missing)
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

function exists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const RUN_MEDIA = ['/run/media', '/run/mount']

/**
 * Kernel interfaces under `/proc` that uid 0 may write with no capability at all, since their
 * permission bits name root as the owner. Bubblewrap covers `/proc/sys` only for callers that
 * fail a write check on it, and root passes.
 */
export const KERNEL_SETTINGS = [
  '/proc/sys',
  '/proc/sysrq-trigger',
  '/proc/bus',
  '/proc/irq',
  '/proc/fs',
  '/proc/acpi',
  '/proc/scsi',
  '/proc/dynamic_debug',
  '/proc/latency_stats',
  '/proc/mtrr',
  // World-writable: a write registers a PSI trigger in the host kernel, with no capability needed.
  '/proc/pressure',
]

/**
 * Places in the user's home directory that hold keys and tokens, hidden from commands. The home
 * directory itself stays readable: toolchains and `~/.gitconfig` live there.
 */
export const HIDDEN_HOME_PATHS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.config/gh',
  '.netrc',
  '.npmrc',
]

/**
 * Builds the bubblewrap arguments (everything before `--`) for one command.
 *
 * The host filesystem is mounted read-only; writable roots, the private
 * `/tmp`, and the read-only carve-outs are layered on top, shallowest path
 * first, so a deeper mount always wins and a read-only carve-out beats a
 * writable root at the same path. The harness home, the credential paths of
 * the user's home and, on a WSL host, the Windows drives are hidden; the
 * project, the working directory, `sandbox.readableRoots` and writable roots
 * stay visible when they are such a path or lie below one. On a WSL host the
 * interop socket directory is hidden as well, whatever the network setting.
 * With `egress`, the directory of the allowlist proxy's socket is added under
 * the private `/tmp`; the network namespace stays separate.
 */
export function buildBwrapArgs(
  layout: SandboxLayout,
  cwd: string,
  wsl?: WslHost,
  egress?: EgressMount,
): BwrapArgs {
  const { sandbox } = layout
  if (egress !== undefined && sandbox.network) {
    return { ok: false, reason: 'the allowlist proxy is only used while sandbox.network is false' }
  }
  const mounts: Mount[] = [
    { path: '/dev', rank: 1, kind: 'dev' },
    { path: '/proc', rank: 1, kind: 'proc' },
    { path: '/tmp', rank: 1, kind: 'tmpfs' },
  ]
  for (const path of KERNEL_SETTINGS) {
    if (entryKind(path) !== undefined) mounts.push({ path, rank: 2, kind: 'ro-bind' })
  }

  const readable: string[] = []
  for (const root of sandbox.readableRoots) {
    if (typeof root !== 'string' || !isAbsolute(root)) {
      return { ok: false, reason: `sandbox.readableRoots entry "${root}" is not an absolute path` }
    }
    const real = resolveExisting(root)
    // A root that does not exist shows nothing; leaving it out only tightens the sandbox.
    if (exists(real) && !readable.includes(real)) readable.push(real)
  }

  if (sandbox.mode === 'workspace-write') {
    const projectRoot = resolveExisting(layout.projectRoot)
    const writable = layout.projectReadOnly === true ? [] : [projectRoot]
    for (const root of sandbox.writableRoots) {
      if (typeof root !== 'string' || !isAbsolute(root)) {
        return {
          ok: false,
          reason: `sandbox.writableRoots entry "${root}" is not an absolute path`,
        }
      }
      const real = resolveExisting(root)
      // A root that does not exist cannot be bound; leaving it out only tightens the sandbox.
      if (isDirectory(real) && !writable.includes(real)) writable.push(real)
    }
    for (const root of writable) mounts.push({ path: root, rank: 0, kind: 'bind' })

    const scan = gitScan(projectRoot)
    const { unscanned } = scan
    if (
      unscanned !== undefined &&
      writable.some((root) => isInside(unscanned, root) || isInside(root, unscanned))
    ) {
      return { ok: false, reason: unscannedReason(unscanned) }
    }
    const targets = [join(projectRoot, '.wanli'), resolve(layout.home), ...scan.targets]
    for (const target of targets) {
      // A deeper writable mount would win over the read-only carve-out above it.
      const inside = writable.find((root) => isInside(root, resolveExisting(target)))
      if (inside !== undefined) {
        return {
          ok: false,
          reason: `writable directory ${inside} lies inside ${target}, which must stay read-only; move the project or remove it from sandbox.writableRoots`,
        }
      }
    }
    for (const target of targets) {
      const guarded = guard(target, writable)
      if (!guarded.ok) return guarded
      if (guarded.mount !== undefined) mounts.push(guarded.mount)
    }
  }

  // Sockets of host daemons (Docker, D-Bus, ...) live under /run and would reach around --unshare-net.
  if (!sandbox.network && isDirectory('/run')) mounts.push({ path: '/run', rank: 1, kind: 'tmpfs' })

  const visible = mounts.filter((mount) => mount.kind === 'bind').map((mount) => mount.path)
  const home = resolveExisting(layout.home)
  // Skills are instructions the model is given anyway, and may come with scripts it is told to run.
  const skills = join(home, 'skills')
  const dirs = [
    resolveExisting(layout.projectRoot),
    resolveExisting(cwd),
    ...readable,
    ...(isDirectory(skills) ? [resolveExisting(skills)] : []),
  ]
  const shown = [...visible, ...dirs]
  const emptied = mounts.filter((mount) => mount.kind === 'tmpfs').map((mount) => mount.path)
  /** Whether the deepest of the emptied and shown directories above `path` is an emptied one. */
  const isHidden = (path: string): boolean => {
    const above = (roots: string[]): number =>
      Math.max(-1, ...roots.filter((root) => root !== path && isInside(path, root)).map(depth))
    return above(emptied) > above(shown)
  }

  if (emptied.includes('/run')) {
    // Re-exposing a runtime directory would bring its sockets back; only removable-media mount points are safe.
    const exposed = shown.find(
      (dir) => isInside(dir, '/run') && !RUN_MEDIA.some((ok) => dir !== ok && isInside(dir, ok)),
    )
    if (exposed !== undefined) {
      return {
        ok: false,
        reason: `${exposed} lies under /run, which holds host service sockets and is hidden while sandbox.network is false; work from a directory outside /run`,
      }
    }
  }
  const interopDir = wsl === undefined ? undefined : resolveExisting(wsl.interopDir)
  if (interopDir !== undefined) {
    // A bind below the hidden directory would bring the sockets, or a place to proxy them, back.
    const exposed = shown.find((dir) => isInside(dir, interopDir))
    if (exposed !== undefined) {
      return {
        ok: false,
        reason: `${exposed} lies under ${interopDir}, which holds the WSL interop sockets and is hidden in the sandbox; work from a directory outside it`,
      }
    }
  }
  if (wsl?.drivesUnknown !== undefined) {
    return {
      ok: false,
      reason: `this host is WSL and its Windows drives could not be listed, so they cannot be hidden (${wsl.drivesUnknown})`,
    }
  }

  const secrets = [
    home,
    ...(layout.userHome === undefined
      ? []
      : HIDDEN_HOME_PATHS.map((name) => resolveExisting(join(layout.userHome as string, name)))),
    ...(wsl?.drives ?? []).map(resolveExisting),
  ]
  const hidden: HiddenPath[] = []
  for (const path of [...new Set(secrets)].sort((a, b) => depth(a) - depth(b))) {
    const kind = entryKind(path)
    // What a command was shown by name stays; what an emptied directory covers is gone already.
    if (kind === undefined || path === sep || shown.includes(path) || isHidden(path)) continue
    const at = mounts.findIndex((mount) => mount.rank === 2 && mount.path === path)
    if (at !== -1) mounts.splice(at, 1)
    mounts.push({ path, rank: 2, kind: kind === 'directory' ? 'mask' : 'blank' })
    hidden.push({ path, kind })
    if (kind === 'directory') emptied.push(path)
  }

  // The empty mounts would otherwise hide a project or working directory that lives under them.
  for (const dir of dirs) {
    if (isHidden(dir) && !visible.includes(dir) && exists(dir)) {
      mounts.push({ path: dir, rank: 2, kind: 'ro-bind' })
      visible.push(dir)
    }
  }

  // The system prompt names skill files by this path, also when it is a link to somewhere else.
  if (isDirectory(skills) && resolveExisting(skills) !== skills && isHidden(skills)) {
    mounts.push({ path: skills, rank: 2, kind: 'symlink', target: resolveExisting(skills) })
  }

  if (interopDir !== undefined && !isHidden(interopDir) && isDirectory(interopDir)) {
    mounts.push({ path: interopDir, rank: 2, kind: 'mask' })
  }

  if (layout.spillDir !== undefined && isDirectory(layout.spillDir)) {
    mounts.push({ path: resolveExisting(layout.spillDir), rank: 2, kind: 'ro-bind' })
  }

  if (layout.privateDir !== undefined) {
    const dir = resolveExisting(layout.privateDir)
    if (!isDirectory(dir)) return { ok: false, reason: `${dir} is not a directory` }
    // Deeper than whatever hides or protects the directory it lies in, so it wins.
    mounts.push({ path: dir, rank: 2, kind: 'bind' })
  }

  mounts.sort((a, b) => depth(a.path) - depth(b.path) || a.rank - b.rank)

  // Started by root, bubblewrap makes no user namespace and would leave the command every
  // capability: enough to unmount or remount whatever this layout hides or makes read-only.
  const args = [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--cap-drop',
    'ALL',
  ]
  if (!sandbox.network) args.push('--unshare-net')
  args.push('--ro-bind', '/', '/')
  const masks: string[] = []
  for (const mount of mounts) {
    switch (mount.kind) {
      case 'bind':
      case 'ro-bind':
        args.push(`--${mount.kind}`, mount.path, mount.path)
        break
      case 'mask':
        args.push('--tmpfs', mount.path)
        masks.push(mount.path)
        break
      case 'blank':
        // Bound without device access, the null device cannot even be opened.
        args.push('--ro-bind', '/dev/null', mount.path)
        break
      case 'symlink':
        args.push('--symlink', mount.target, mount.path)
        break
      default:
        args.push(`--${mount.kind}`, mount.path)
    }
  }
  // Only once everything is in place: a directory shown below a mask needs its mount point created in it.
  for (const path of masks) args.push('--remount-ro', path)
  // The only way out of the network namespace: the proxy's socket, and the runtime that relays to it.
  if (egress !== undefined) {
    args.push('--ro-bind', egress.dir, SANDBOX_NET_DIR, '--ro-bind', egress.node, SANDBOX_NODE)
  }
  // A working directory reached through a link that is now hidden is entered where the link led.
  args.push('--chdir', isHidden(cwd) ? resolveExisting(cwd) : cwd)

  for (const entry of hidden) {
    if (entry.kind !== 'directory') continue
    // Not a name bubblewrap recreates as the way down to something shown below.
    const witness = listDir(entry.path)
      .map((inner) => join(entry.path, inner.name))
      .find((inner) => !mounts.some((mount) => isInside(mount.path, inner)))
    if (witness !== undefined) entry.witness = witness
  }
  return { ok: true, args, hidden }
}

/** What the sandbox keeps read-only in the project's git directory. */
export interface GitScan {
  /** The paths to hold. A symbolic link among them cannot be held, so the backends refuse it where commands can write. */
  targets: string[]
  /** Set when the search stopped at its limits or at a directory it could not read: the directory whose git directories are not all known. */
  unscanned?: string
}

/** Why a sandbox is refused when `scan.unscanned` lies where commands can write. */
export function unscannedReason(unscanned: string): string {
  return `${unscanned} holds a directory that cannot be read, more directories than the sandbox looks through (${MAX_VISITED}) or more git directories than it holds (${MAX_GIT_DIRS}), so the git hooks and configs of the submodules cannot all be kept read-only. Tell the user: the sandbox cannot run commands in this project while it is writable.`
}

/**
 * The parts of the project's git directory that make git run commands later,
 * outside the sandbox, and that no diff shows: hooks and the repository
 * config. Commits, branches and the index stay writable. A `.git` file
 * (worktree or submodule) is kept as it is so it cannot be pointed elsewhere.
 * A symbolic link on the way to them is listed itself: what it leads to cannot
 * be held.
 */
export function gitScan(projectRoot: string): GitScan {
  const git = join(projectRoot, '.git')
  const kind = entryKind(git)
  if (kind === 'file' || isLink(git)) return { targets: [git] }
  if (kind !== 'directory') return { targets: [] }
  const { dirs, links, complete } = gitDirs(git)
  const targets = [
    ...dirs.flatMap((dir) => {
      const config = join(dir, 'config')
      // A missing config is left alone: covering it would put a directory where git expects a file.
      const held = entryKind(config) === 'file' || isLink(config)
      return [join(dir, 'hooks'), ...(held ? [config] : [])]
    }),
    ...links,
  ]
  return complete ? { targets } : { targets, unscanned: join(git, 'modules') }
}

const MAX_GIT_DIRS = 200
const MAX_VISITED = 2000

/** As many directories as git's object store has at most: 256 for loose objects, `pack` and `info`. */
const MAX_OBJECT_DIRS = 258
const OBJECT_DIR = /^([0-9a-f]{2}|pack|info)$/

/**
 * `git` and the git directories of its submodules, which live below `modules/` under their (possibly nested) names,
 * and the links found where those are looked for.
 *
 * Every directory below `modules/` is looked at, also below a git directory: what marks one (`HEAD`, `config`) is a
 * file a command can put into the directory above real submodules, and must not end the search there. A command can
 * take the `HEAD` of a git directory away but not its `config`, which is held, so either marks one.
 * `complete` is false when the limits or a directory that cannot be read ended the search.
 */
const OWN_HEADS = ['refs', 'logs', 'worktrees']

function gitDirs(git: string): { dirs: string[]; links: string[]; complete: boolean } {
  const dirs = [git]
  const links: string[] = []
  // `own`: below a directory where a git directory keeps a `HEAD` of its own for each remote or worktree.
  // `lfs`: the `lfs` directory of a git directory, where git-lfs keeps its objects.
  const pending = [{ path: join(git, 'modules'), own: false, lfs: false }]
  let visited = 0
  while (pending.length > 0) {
    if (dirs.length >= MAX_GIT_DIRS || visited >= MAX_VISITED)
      return { dirs, links, complete: false }
    const { path: dir, own, lfs } = pending.pop() as { path: string; own: boolean; lfs: boolean }
    visited += 1
    if (isLink(dir)) {
      // Not followed, not even to see what it leads to: it may point at another machine.
      links.push(dir)
      continue
    }
    const names = readDir(dir)
    if (names === undefined) {
      // Only `modules` itself is looked for without knowing that it is there; anything else was listed as a directory.
      if (visited === 1 && isNoDirectory(dir)) continue
      return { dirs, links, complete: false }
    }
    const marks = (name: string): boolean =>
      names.some((entry) => entry.name === name && (entry.isFile() || entry.isSymbolicLink()))
    // Git also takes a HEAD that is a link to the branch (core.preferSymlinkRefs).
    const isGitDir = marks('config') || (!own && marks('HEAD'))
    if (isGitDir) dirs.push(dir)
    for (const entry of names) {
      const path = join(dir, entry.name)
      if (entry.name === 'HEAD' || entry.name === 'config') {
        if (entry.isDirectory()) pending.push({ path, own, lfs: false })
        continue
      }
      // A link there is a ref that names another (core.preferSymlinkRefs), which git does not look through for a submodule.
      if (!entry.isDirectory() && (own || !entry.isSymbolicLink())) continue
      if (isGitDir && entry.name === 'hooks') continue
      if (isGitDir && entry.name === 'objects' && isObjectStore(path)) continue
      if (lfs && entry.name === 'objects' && isLfsStore(path)) continue
      pending.push({
        path,
        own: own || (isGitDir && OWN_HEADS.includes(entry.name)),
        lfs: isGitDir && entry.name === 'lfs',
      })
    }
  }
  return { dirs, links, complete: true }
}

/** Whether `dir` has the shape of git's object store all the way down, so that no git directory can lie in it. */
function isObjectStore(dir: string): boolean {
  if (isLink(dir)) return false
  const fans = fanDirs(dir)
  if (fans === undefined || fans.length > MAX_OBJECT_DIRS) return false
  return fans.every((fan) => OBJECT_DIR.test(fan) && fanDirs(join(dir, fan))?.length === 0)
}

/**
 * The directories in `dir`, when it holds nothing but those and files that mark no git directory. A file named
 * `HEAD` or `config` is no object, and would make `dir` a git directory to the search.
 */
function fanDirs(dir: string): string[] | undefined {
  const entries = readDir(dir)
  if (entries === undefined) return undefined
  const fans: string[] = []
  for (const entry of entries) {
    if (entry.name === 'HEAD' || entry.name === 'config') return undefined
    if (entry.isDirectory()) fans.push(entry.name)
    else if (!entry.isFile()) return undefined
  }
  return fans
}

const LFS_FAN = /^[0-9a-f]{2}$/

/**
 * Whether `dir` has the shape of the object store of git-lfs all the way down (`ab/cd/<object>`), so that no git
 * directory can lie in it. The shape bounds what is read: 256 directories of at most 256 each.
 */
function isLfsStore(dir: string): boolean {
  if (isLink(dir)) return false
  const fansOf = (path: string): string[] | undefined => {
    const fans = fanDirs(path)
    return fans?.every((fan) => LFS_FAN.test(fan)) === true
      ? fans.map((fan) => join(path, fan))
      : undefined
  }
  return (
    fansOf(dir)?.every(
      (outer) => fansOf(outer)?.every((inner) => fanDirs(inner)?.length === 0) === true,
    ) === true
  )
}

/** Whether `path` is known to be something else than a directory, or missing. */
function isNoDirectory(path: string): boolean {
  try {
    return !lstatSync(path).isDirectory()
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

function readDir(dir: string): Dirent[] | undefined {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
}

function listDir(dir: string): Dirent[] {
  return readDir(dir) ?? []
}

export function entryKind(path: string): 'file' | 'directory' | undefined {
  try {
    const stat = lstatSync(path)
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : undefined
  } catch {
    return undefined
  }
}

/**
 * Decides how to keep `target` read-only. Nothing is needed outside the
 * writable roots. Inside them an existing path is re-bound read-only and a
 * missing one is covered by an empty read-only mount, so a command cannot
 * create it either.
 */
function guard(
  target: string,
  writable: string[],
): { ok: true; mount?: Mount } | { ok: false; reason: string } {
  const parent = resolveExisting(dirname(target))
  const entry = parent === target ? target : join(parent, basename(target))
  const real = resolveExisting(entry)
  const exposed = (path: string): boolean => writable.some((root) => isInside(path, root))
  if (!exposed(entry) && !exposed(real)) return { ok: true }

  let isSymlink = false
  let exists = true
  try {
    isSymlink = lstatSync(entry).isSymbolicLink()
  } catch {
    exists = false
  }
  if (isSymlink) {
    // A symlink inside a writable directory can be replaced by the command,
    // which would make the protected name point somewhere writable.
    return {
      ok: false,
      reason: `${entry} is a symbolic link inside a writable directory, so it cannot be kept read-only; replace it with a real file or directory`,
    }
  }
  return { ok: true, mount: { path: entry, rank: 2, kind: exists ? 'ro-bind' : 'mask' } }
}

/** Finds an executable by name on `pathVar`, falling back to the usual system directories. */
export function findExecutable(name: string, pathVar: string | undefined): string | undefined {
  const dirs = [...(pathVar ?? '').split(delimiter), '/usr/bin', '/bin', '/usr/local/bin']
  for (const dir of dirs) {
    if (dir === '' || !isAbsolute(dir)) continue
    const candidate = join(dir, name)
    if (isExecutable(candidate)) return candidate
  }
  return undefined
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export type Probe = { ok: true; bwrap: string } | { ok: false; reason: string }

export interface ProbeInput {
  layout: SandboxLayout
  env: Record<string, string>
  /** Set on a WSL host: the probe then also proves Windows interop is out of reach. */
  wsl?: WslHost
  /** Explicit bubblewrap binary; looked up on the harness `PATH` when omitted. */
  bwrapPath?: string
  timeoutMs?: number
}

const USERNS_HINT =
  'Unprivileged user namespaces may be disabled: on Ubuntu 24.04+ run ' +
  '`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, on other kernels ' +
  '`sudo sysctl -w kernel.unprivileged_userns_clone=1`; inside a container, allow user namespaces.'

const OFF_HINT =
  'To run commands unconfined instead, set `sandbox.mode: off` in the user config (~/.wanli/config.yaml).'

/** Why bubblewrap cannot be used on a platform other than Linux. */
export function unsupportedPlatform(platform: string): string {
  const windows =
    platform === 'win32'
      ? ' On Windows, run wanli from the desktop app or inside WSL2; a native sandbox is opt-in (`wanli native-sandbox notice`).'
      : ''
  return `the bubblewrap sandbox needs Linux and this host is ${platform}.${windows} ${OFF_HINT}`
}

export function runBwrap(
  bwrap: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string; stderr: string; error: string }> {
  return new Promise((done) => {
    execFile(
      bwrap,
      args,
      { env, timeout: timeoutMs, killSignal: 'SIGKILL' },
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
 * Fails when the process holds a capability, or when a kernel setting passed as an argument is
 * not on a read-only mount; with either, a command could reach past the sandbox from inside.
 */
const HOLD_CHECK_SCRIPT = `
seen=0
while read -r key value; do
  case $key in
    CapPrm:|CapEff:)
      case $value in ''|*[!0]*) echo "capabilities are kept inside the sandbox ($key $value)"; exit 1 ;; esac
      seen=$((seen + 1)) ;;
  esac
done < /proc/self/status
# Nothing read is nothing shown: both sets have to be there and empty.
if [ "$seen" -ne 2 ]; then echo "capabilities are kept inside the sandbox, as far as can be told (/proc/self/status did not list them)"; exit 1; fi
for path in "$@"; do
  [ -e "$path" ] || continue
  state=
  # The last mount listed for a path is the one on top.
  while read -r _ _ _ _ point options _; do
    if [ "$point" = "$path" ]; then case ",$options," in *,ro,*) state=ro ;; *) state=rw ;; esac; fi
  done < /proc/self/mountinfo
  if [ "$state" != ro ]; then echo "kernel settings can be changed from inside the sandbox ($path is not mounted read-only)"; exit 1; fi
done
exit 0
`

/**
 * Takes `kind path witness` triples and fails unless every path is hidden: a file cannot be
 * opened, a directory is a read-only mount of its own and no longer holds its host entry.
 */
const HIDDEN_CHECK_SCRIPT = `
while [ "$#" -ge 3 ]; do
  kind=$1; path=$2; witness=$3; shift 3
  if [ "$kind" = file ]; then
    if { : < "$path"; } 2>/dev/null; then echo "$path can be read inside the sandbox"; exit 1; fi
    continue
  fi
  if [ -n "$witness" ] && { [ -e "$witness" ] || [ -L "$witness" ]; }; then
    echo "$path is visible inside the sandbox ($witness)"; exit 1
  fi
  if { : > "$path/.wanli-probe"; } 2>/dev/null; then
    rm -f "$path/.wanli-probe"; echo "$path can be written inside the sandbox"; exit 1
  fi
done
exit 0
`

/** Starts a real command under the exact mounts a call would get and checks what it is left with. */
export async function probeSandbox(input: ProbeInput): Promise<Probe> {
  const bwrap =
    input.bwrapPath === undefined
      ? findExecutable('bwrap', process.env.PATH)
      : isExecutable(input.bwrapPath)
        ? input.bwrapPath
        : undefined
  if (bwrap === undefined) {
    return {
      ok: false,
      reason: `bubblewrap (bwrap) is not installed. Install it (e.g. \`sudo apt-get install bubblewrap\`). ${OFF_HINT}`,
    }
  }
  if (!isDirectory(input.layout.projectRoot)) {
    return { ok: false, reason: `project root ${input.layout.projectRoot} is not a directory` }
  }
  const built = buildBwrapArgs(input.layout, resolveExisting(input.layout.projectRoot), input.wsl)
  if (!built.ok) return built

  const env = input.wsl === undefined ? input.env : withoutInteropEnv(input.env)
  const timeoutMs = input.timeoutMs ?? 10_000
  const started = await runBwrap(
    bwrap,
    [...built.args, '--', 'bash', '-c', HOLD_CHECK_SCRIPT, 'bash', ...KERNEL_SETTINGS],
    env,
    timeoutMs,
  )
  if (
    !started.ok &&
    /^(capabilities are kept|kernel settings can be changed)/.test(started.stdout)
  ) {
    return {
      ok: false,
      reason: `the sandbox could not be shown to hold commands: ${started.stdout}. ${OFF_HINT}`,
    }
  }
  if (!started.ok) {
    const failure = started.stderr !== '' ? started.stderr : started.error
    const hint = /can't chdir/i.test(failure)
      ? 'The command holds no capabilities, also when wanli runs as root, so the directory has to be reachable through its permission bits. '
      : /namespace|uid map|not permitted|permission denied/i.test(failure)
        ? `${USERNS_HINT} `
        : ''
    return {
      ok: false,
      reason: `bubblewrap could not start a sandbox (${failure}). ${hint}${OFF_HINT}`,
    }
  }
  if (built.hidden.length > 0) {
    const shown = await runBwrap(
      bwrap,
      [...built.args, '--', 'bash', '-c', HIDDEN_CHECK_SCRIPT, 'bash'].concat(
        built.hidden.flatMap((entry) => [entry.kind, entry.path, entry.witness ?? '']),
      ),
      env,
      timeoutMs,
    )
    if (!shown.ok) {
      const detail = [shown.stdout, shown.stderr].find((text) => text !== '') ?? shown.error
      return {
        ok: false,
        reason: `the sandbox could not be shown to hide what it has to hide: ${detail}. ${OFF_HINT}`,
      }
    }
  }
  if (input.wsl === undefined) return { ok: true, bwrap }

  const { interopDir } = input.wsl
  const uninspected = input.wsl.uninspected ?? []
  if (input.wsl.windowsExecutables.length === 0 && uninspected.length > 0) {
    return {
      ok: false,
      reason: `this host is WSL and the sandbox could not be shown to keep commands from starting Windows programs (${uninspected[0]} could not be read). ${OFF_HINT}`,
    }
  }
  // The check starts these before any approval, so nothing a command could have written qualifies.
  const writable = [input.layout.projectRoot, ...input.layout.sandbox.writableRoots]
    .filter((root) => typeof root === 'string')
    .map(resolveExisting)
  const windowsExecutables = input.wsl.windowsExecutables.filter((exe) => {
    const real = resolveExisting(exe)
    return !writable.some((root) => isInside(exe, root) || isInside(real, root))
  })
  // Tried with the drives in view: a program hidden along with its drive would not start for that reason alone.
  const { drives: _drives, ...withDrives } = input.wsl
  const unhidden = buildBwrapArgs(
    input.layout,
    resolveExisting(input.layout.projectRoot),
    withDrives,
  )
  if (!unhidden.ok) return unhidden
  const checked = await runBwrap(
    bwrap,
    [...unhidden.args, '--', 'bash', '-c', INTEROP_CHECK_SCRIPT, 'bash', interopDir].concat(
      windowsExecutables,
    ),
    env,
    timeoutMs,
  )
  if (checked.ok) {
    // With the channel present and no Windows program to try, an empty directory is all that was seen.
    if (windowsExecutables.length > 0 || !isDirectory(interopDir)) return { ok: true, bwrap }
    return {
      ok: false,
      reason: `this host is WSL and the sandbox could not be shown to keep commands from starting Windows programs (no Windows program outside the project was found to try; a mounted Windows drive such as /mnt/c is needed). ${OFF_HINT}`,
    }
  }
  const detail = [checked.stdout, checked.stderr].find((text) => text !== '') ?? checked.error
  return {
    ok: false,
    reason: `this host is WSL and the sandbox could not be shown to keep commands from starting Windows programs (${detail}). ${OFF_HINT}`,
  }
}
