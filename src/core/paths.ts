import { realpathSync } from 'node:fs'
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
    return 'it is a network (UNC) path; copy the file into the project or map a drive letter and use that'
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
 * stored on disk, the drive letter and 8.3 short names (`GIT~1` → `.git`),
 * which the portable implementation leaves as typed.
 */
export function realpathExisting(path: string): string {
  if (isNetworkPath(path)) {
    throw new HarnessError('network_path', `${path} is a network path and is not resolved`)
  }
  return hostPathFlavour() === 'win32' ? realpathSync.native(path) : realpathSync(path)
}
