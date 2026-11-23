import { execFile } from 'node:child_process'
import { accessSync, constants, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { SandboxConfig } from '../../core/config.ts'
import { errorMessage } from '../../core/errors.ts'
import { INTEROP_CHECK_SCRIPT, withoutInteropEnv, type WslHost } from './wsl.ts'

export interface SandboxLayout {
  sandbox: SandboxConfig
  projectRoot: string
  /** Harness home; never writable from inside the sandbox. */
  home: string
  /** Host directory with spilled outputs, exposed read-only. */
  spillDir?: string
}

export type BwrapArgs = { ok: true; args: string[] } | { ok: false; reason: string }

type Mount =
  | { path: string; rank: 0; kind: 'bind' }
  | { path: string; rank: 1; kind: 'dev' | 'proc' | 'tmpfs' }
  | { path: string; rank: 2; kind: 'ro-bind' | 'mask' }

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
]

/**
 * Builds the bubblewrap arguments (everything before `--`) for one command.
 *
 * The host filesystem is mounted read-only; writable roots, the private
 * `/tmp`, and the read-only carve-outs are layered on top, shallowest path
 * first, so a deeper mount always wins and a read-only carve-out beats a
 * writable root at the same path. On a WSL host the interop socket directory
 * is hidden as well, whatever the network setting.
 */
export function buildBwrapArgs(layout: SandboxLayout, cwd: string, wsl?: WslHost): BwrapArgs {
  const { sandbox } = layout
  const mounts: Mount[] = [
    { path: '/dev', rank: 1, kind: 'dev' },
    { path: '/proc', rank: 1, kind: 'proc' },
    { path: '/tmp', rank: 1, kind: 'tmpfs' },
  ]
  for (const path of KERNEL_SETTINGS) {
    if (entryKind(path) !== undefined) mounts.push({ path, rank: 2, kind: 'ro-bind' })
  }

  if (sandbox.mode === 'workspace-write') {
    const projectRoot = resolveExisting(layout.projectRoot)
    const writable = [projectRoot]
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

    const targets = [join(projectRoot, '.wanli'), resolve(layout.home), ...gitTargets(projectRoot)]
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

  // The empty mounts would otherwise hide a project or working directory that lives under them.
  const emptied = mounts.filter((mount) => mount.kind === 'tmpfs').map((mount) => mount.path)
  const visible = mounts.filter((mount) => mount.kind === 'bind').map((mount) => mount.path)
  const dirs = [resolveExisting(layout.projectRoot), resolveExisting(cwd)]
  if (emptied.includes('/run')) {
    // Re-exposing a runtime directory would bring its sockets back; only removable-media mount points are safe.
    const exposed = [...visible, ...dirs].find(
      (dir) => isInside(dir, '/run') && !RUN_MEDIA.some((ok) => dir !== ok && isInside(dir, ok)),
    )
    if (exposed !== undefined) {
      return {
        ok: false,
        reason: `${exposed} lies under /run, which holds host service sockets and is hidden while sandbox.network is false; work from a directory outside /run`,
      }
    }
  }
  for (const dir of dirs) {
    const hidden = emptied.some((root) => dir !== root && isInside(dir, root))
    if (hidden && !visible.some((root) => isInside(dir, root)) && isDirectory(dir)) {
      mounts.push({ path: dir, rank: 2, kind: 'ro-bind' })
      visible.push(dir)
    }
  }

  if (wsl !== undefined) {
    const interopDir = resolveExisting(wsl.interopDir)
    // A bind below the hidden directory would bring the sockets, or a place to proxy them, back.
    const exposed = [...visible, ...dirs].find((dir) => isInside(dir, interopDir))
    if (exposed !== undefined) {
      return {
        ok: false,
        reason: `${exposed} lies under ${interopDir}, which holds the WSL interop sockets and is hidden in the sandbox; work from a directory outside it`,
      }
    }
    const gone = emptied.some((root) => interopDir !== root && isInside(interopDir, root))
    if (!gone && isDirectory(interopDir)) mounts.push({ path: interopDir, rank: 2, kind: 'mask' })
  }

  if (layout.spillDir !== undefined && isDirectory(layout.spillDir)) {
    mounts.push({ path: resolveExisting(layout.spillDir), rank: 2, kind: 'ro-bind' })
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
  for (const mount of mounts) {
    switch (mount.kind) {
      case 'bind':
      case 'ro-bind':
        args.push(`--${mount.kind}`, mount.path, mount.path)
        break
      case 'mask':
        args.push('--tmpfs', mount.path, '--remount-ro', mount.path)
        break
      default:
        args.push(`--${mount.kind}`, mount.path)
    }
  }
  args.push('--chdir', cwd)
  return { ok: true, args }
}

/**
 * The parts of the project's git directory that make git run commands later,
 * outside the sandbox, and that no diff shows: hooks and the repository
 * config. Commits, branches and the index stay writable. A `.git` file
 * (worktree or submodule) is kept as it is so it cannot be pointed elsewhere.
 */
function gitTargets(projectRoot: string): string[] {
  const git = join(projectRoot, '.git')
  const kind = entryKind(git)
  if (kind === 'file') return [git]
  if (kind !== 'directory') return []
  return gitDirs(git).flatMap((dir) => {
    const config = join(dir, 'config')
    // A missing config is left alone: covering it would put a directory where git expects a file.
    return [join(dir, 'hooks'), ...(entryKind(config) === 'file' ? [config] : [])]
  })
}

const MAX_GIT_DIRS = 200
const MAX_VISITED = 2000

/** `git` and the git directories of its submodules, which live below `modules/` under their (possibly nested) names. */
function gitDirs(git: string): string[] {
  const found = [git]
  const pending = [join(git, 'modules')]
  let visited = 0
  while (pending.length > 0 && found.length < MAX_GIT_DIRS && visited < MAX_VISITED) {
    const dir = pending.pop() as string
    visited += 1
    if (entryKind(dir) !== 'directory') continue
    if (entryKind(join(dir, 'HEAD')) === 'file') {
      found.push(dir)
      pending.push(join(dir, 'modules'))
      continue
    }
    for (const name of listDir(dir)) pending.push(join(dir, name))
  }
  return found
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function entryKind(path: string): 'file' | 'directory' | undefined {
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
      reason: `${entry} is a symbolic link inside a writable directory, so it cannot be kept read-only; replace it with a real directory`,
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
    platform === 'win32' ? ' On Windows, run wanli from the desktop app or inside WSL2.' : ''
  return `the bubblewrap sandbox needs Linux and this host is ${platform}.${windows} ${OFF_HINT}`
}

function runBwrap(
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
  const checked = await runBwrap(
    bwrap,
    [...built.args, '--', 'bash', '-c', INTEROP_CHECK_SCRIPT, 'bash', interopDir].concat(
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
