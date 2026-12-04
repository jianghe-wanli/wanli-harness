import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, parse, resolve } from 'node:path'
import { HarnessError } from './errors.ts'

/**
 * Path primitives shared by every module, so that the permission engine, the
 * file tools, checkpoints, sessions and context agree on what a path names.
 * On POSIX they are the identity; on Windows they fold the ways one file can
 * be spelled (case, `/` and `\`) and refuse spellings that cannot be folded.
 */

/** Which path rules apply: Windows (`win32`) or everything else. */
export type PathFlavour = 'posix' | 'win32'

/** The flavour of the platform this process runs on. */
export function hostPathFlavour(): PathFlavour {
  return process.platform === 'win32' ? 'win32' : 'posix'
}

/** What to do instead of naming a share; a mapped drive letter is treated like a local drive. */
const NETWORK_PATH_ADVICE =
  'copy the file into the project or map a drive letter (net use Z: \\\\host\\share) and use that'

/** A path that would be resolved over the network; `target` is where it leads, never opened. */
export class NetworkPathError extends HarnessError {
  readonly target: string

  constructor(path: string, target: string) {
    super(
      'network_path',
      path === target
        ? `${path} is a network path and is not resolved`
        : `${path} leads to the network path ${target} and is not resolved`,
    )
    this.name = 'NetworkPathError'
    this.target = target
  }
}

const RESERVED_DEVICE = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i

/** `\\?\C:\dir` names the same file as `C:\dir`; other paths are returned unchanged. */
export function stripLongPathPrefix(
  path: string,
  flavour: PathFlavour = hostPathFlavour(),
): string {
  if (flavour !== 'win32') return path
  return /^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(path) ? path.slice(4) : path
}

/**
 * True when resolving the path could make Windows contact another machine:
 * UNC in every spelling (`\\host\share`, `//host/share`, `\\?\UNC\…`,
 * `\\host@SSL\…`) and the device namespaces that can name one. Opening or
 * even stat-ing such a path sends the user's credentials to the host, so it
 * must never reach the file system before a person has agreed.
 */
export function isNetworkPath(path: string, flavour: PathFlavour = hostPathFlavour()): boolean {
  if (flavour !== 'win32') return false
  const local = stripLongPathPrefix(path, flavour)
  return /^[\\/]{2}/.test(local) || /^[\\/]\?\?[\\/]/.test(local)
}

/**
 * Why a path from outside (a tool argument, a rule, a remembered answer) must
 * be refused, or `undefined` when it may be resolved. On Windows one file has
 * many spellings that resolve to it only inside the Win32 API (`config.`,
 * `config::$DATA`, `NUL.txt`, `C:config`), so a check made on the text would
 * not hold for the file that is opened.
 */
export function pathProblem(
  input: string,
  flavour: PathFlavour = hostPathFlavour(),
): string | undefined {
  if (input.includes('\0')) return 'it contains a NUL byte'
  if (flavour !== 'win32') return undefined
  const path = stripLongPathPrefix(input, flavour)
  let rest = path
  if (/^[\\/]{2}[.?][\\/]/.test(path) || /^[\\/]\?\?[\\/]/.test(path)) {
    return 'it is a device namespace path (\\\\.\\ or \\\\?\\)'
  }
  if (/^[\\/]{2}/.test(path)) {
    return `it is a network (UNC) path; ${NETWORK_PATH_ADVICE}`
  }
  if (/^[A-Za-z]:/.test(path)) {
    if (!/^[A-Za-z]:[\\/]/.test(path)) {
      return 'it is drive-relative; write the drive root, like C:\\dir\\file'
    }
    rest = path.slice(2)
  } else if (/^[\\/]/.test(path)) {
    return 'it has no drive letter; write it like C:\\dir\\file'
  }
  for (const segment of rest.split(/[\\/]+/)) {
    if (segment === '' || segment === '.' || segment === '..') continue
    if (segment.includes(':')) return `"${segment}" contains ":" (an alternate data stream)`
    if (/[. ]$/.test(segment)) return `"${segment}" ends with a dot or a space`
    const stem = (segment.split('.', 1)[0] as string).trimEnd()
    if (RESERVED_DEVICE.test(stem)) return `"${segment}" is a reserved device name`
  }
  return undefined
}

/**
 * The form of a path to compare and to key maps with. Two paths that have
 * been resolved (see `realpathExisting`) name the same file exactly when
 * their keys are equal. Not a path: never open or show it.
 */
export function pathKey(path: string, flavour: PathFlavour = hostPathFlavour()): string {
  if (flavour !== 'win32') return path
  const key = path.replace(/\\/g, '/').toLowerCase()
  return /^[a-z]:\/+$/.test(key) ? key.slice(0, 3) : key.replace(/(?<=[^/])\/+$/, '')
}

/** True when both paths have the same key. */
export function samePath(a: string, b: string, flavour: PathFlavour = hostPathFlavour()): boolean {
  return pathKey(a, flavour) === pathKey(b, flavour)
}

/** True when `path` is `root` or lies below it, compared by key and without touching the file system. */
export function isPathUnder(
  path: string,
  root: string,
  flavour: PathFlavour = hostPathFlavour(),
): boolean {
  const p = pathKey(path, flavour)
  const r = pathKey(root, flavour)
  if (p === r) return true
  return p.startsWith(r.endsWith('/') ? r : `${r}/`)
}

/** The path with `/` as its only separator, as glob patterns expect. */
export function toGlobPath(path: string, flavour: PathFlavour = hostPathFlavour()): string {
  return flavour === 'win32' ? path.replace(/\\/g, '/') : path
}

/**
 * `realpathSync` for an existing path. On Windows it also restores the case
 * stored on disk and 8.3 short names (`GIT~1` → `.git`), which the portable
 * implementation leaves as typed.
 *
 * On Windows links are followed here, one at a time, and not by the system:
 * the system would open a symlink's target before anyone could see that it
 * is a share. A link, junction or mount point that leads to a network path
 * throws `NetworkPathError`, as does a path that is one. A mapped network
 * drive keeps its letter (`Z:\dir`, not `\\host\share\dir`): the person
 * mapped it, and the drive letter is what every other check accepts.
 */
export function realpathExisting(path: string): string {
  if (isNetworkPath(path)) throw new NetworkPathError(path, path)
  return hostPathFlavour() === 'win32' ? realpathGuarded(path) : realpathSync(path)
}

/**
 * True when opening the path would follow a link to a network path. For
 * files the harness reads on its own, before anyone was asked: a project
 * may carry a link named `AGENTS.md` or `.gitignore`. Always false on POSIX.
 */
export function leadsToNetwork(path: string): boolean {
  if (hostPathFlavour() !== 'win32') return false
  try {
    realpathExisting(path)
    return false
  } catch (error) {
    return error instanceof NetworkPathError
  }
}

const MAX_LINK_HOPS = 40

function realpathGuarded(path: string): string {
  const { real, root, share } = resolveOnVolume(path)
  if (share === undefined) return real
  const below = real.slice(share.replace(/[\\/]+$/, '').length).replace(/^[\\/]+/, '')
  return below === '' ? root : join(root, below)
}

/**
 * The path as the system names it once every link is followed: like
 * `realpathExisting`, except that a path on a mapped drive is named by its
 * share. For keys that must not move to another share when a drive letter is
 * reassigned; never open the result. The path itself on POSIX.
 */
export function volumePath(path: string): string {
  return hostPathFlavour() === 'win32' ? resolveOnVolume(path).real : realpathSync(path)
}

function resolveOnVolume(path: string): { real: string; root: string; share?: string } {
  const linkFree = followLinks(path)
  const real = realpathSync.native(linkFree)
  const root = parse(linkFree).root
  if (!isNetworkPath(real)) return { real, root }
  // The system names a mapped drive by its share; anything else it calls remote is refused.
  const share = root === '' ? '' : realpathSync.native(root)
  if (isNetworkPath(share) && isPathUnder(real, share, 'win32')) return { real, root, share }
  throw new NetworkPathError(path, real)
}

/** The same file as `path`, spelled without a link in any segment. Throws like `lstat` when a segment is missing. */
function followLinks(path: string): string {
  let pending = resolve(stripLongPathPrefix(path))
  for (let hop = 0; hop <= MAX_LINK_HOPS; hop += 1) {
    if (isNetworkPath(pending)) throw new NetworkPathError(path, pending)
    const root = parse(pending).root
    const parts = pending
      .slice(root.length)
      .split(/[\\/]/)
      .filter((part) => part !== '')
    let current = root
    let redirected: string | undefined
    for (const [index, part] of parts.entries()) {
      const next = join(current, part)
      // lstat looks at the link itself; nothing below `current` is a link.
      if (!lstatSync(next).isSymbolicLink()) {
        current = next
        continue
      }
      const rest = parts.slice(index + 1)
      const written = readlinkSync(next)
      const target = stripLongPathPrefix(written)
      if (isNetworkPath(target)) throw new NetworkPathError(path, joinAsWritten(target, rest))
      redirected = resolve(current, target, ...rest)
      break
    }
    if (redirected === undefined) return current
    pending = redirected
  }
  throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, realpath '${path}'`), {
    code: 'ELOOP',
  })
}

/** A share plus the segments below it, joined as text: `node:path` on another host would reinterpret it. */
function joinAsWritten(target: string, rest: readonly string[]): string {
  return [target.replace(/[\\/]+$/, ''), ...rest].join('\\')
}

/**
 * What identifies an existing file on Windows whatever its name is spelled
 * like: the volume and the file id. `undefined` on POSIX, for a path that
 * does not exist and for one that may not be resolved.
 */
export function fileIdentity(path: string): string | undefined {
  if (hostPathFlavour() !== 'win32') return undefined
  try {
    const stats = statSync(realpathExisting(path), { bigint: true })
    return `${stats.dev}:${stats.ino}`
  } catch {
    return undefined
  }
}

/**
 * A key for per-file state. Like `pathKey`, but two existing files whose
 * names differ only by case (a case-sensitive NTFS directory) get two keys.
 * The key of a file changes when the file is created or replaced: compute it
 * at each use, do not store it across a write.
 */
export function fileKey(path: string): string {
  const identity = fileIdentity(path)
  return identity === undefined ? `path:${pathKey(path)}` : `file:${identity}`
}

/**
 * True when both paths name one file. Paths with different keys never do;
 * paths with one key do unless both exist as different files, which happens
 * in a case-sensitive directory on Windows.
 */
export function sameFile(a: string, b: string): boolean {
  if (!samePath(a, b)) return false
  if (a === b || hostPathFlavour() !== 'win32') return true
  const first = fileIdentity(a)
  if (first === undefined) return true
  const second = fileIdentity(b)
  return second === undefined || first === second
}
