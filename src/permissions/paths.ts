import { lstatSync, readlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path'
import {
  hostPathFlavour,
  isNetworkPath,
  NetworkPathError,
  pathKey,
  realpathExisting,
  type PathFlavour,
} from '../core/paths.ts'

const MAX_LINK_HOPS = 40

/** Expands a leading `~` or `~/`. `~user` is left alone: it cannot be resolved here. */
export function expandHome(path: string, userHome: string): string {
  if (path === '~') return userHome
  if (path.startsWith('~/')) return `${userHome}/${path.slice(2)}`
  if (hostPathFlavour() === 'win32' && path.startsWith('~\\')) return join(userHome, path.slice(2))
  return path
}

/** Lexical normalisation: `~`, `.`, `..` and duplicate slashes. Relative paths resolve against `base`. */
export function normalisePath(path: string, userHome: string, base: string): string {
  const expanded = expandHome(path, userHome)
  return isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded)
}

/**
 * Resolves symlinks in the part of the path that exists, following dangling
 * links to where a write would land. Read-only on the file system.
 */
export function resolveReal(path: string, hops = 0): string {
  // A network path is judged as written: looking at it would already contact the host.
  if (isNetworkPath(path)) return path
  try {
    return realpathExisting(path)
  } catch (error) {
    // A link that leads to a share: the share is the answer, and it is not looked at.
    if (error instanceof NetworkPathError) return error.target
    // Falls through: the path, or part of it, does not exist yet.
  }
  if (hops < MAX_LINK_HOPS) {
    try {
      if (lstatSync(path).isSymbolicLink()) {
        const target = readlinkSync(path)
        if (isNetworkPath(target)) return target
        return resolveReal(resolve(dirname(path), target), hops + 1)
      }
    } catch {
      // Not a link we can read; resolve the parent instead.
    }
  }
  const parent = dirname(path)
  if (parent === path) return path
  return join(resolveReal(parent, hops), basename(path))
}

/**
 * Resolves the path the way the kernel does: a symlink is followed before a
 * later `..` is applied, so `link/../x` lands next to the link's target.
 */
export function physicalPath(absolute: string): string {
  if (isNetworkPath(absolute)) return absolute
  const root = parse(absolute).root
  let current = root === '' ? '/' : root
  const separator = hostPathFlavour() === 'win32' ? /[\\/]/ : '/'
  for (const part of absolute.slice(root.length).split(separator)) {
    if (part === '' || part === '.') continue
    current = part === '..' ? dirname(current) : resolveReal(join(current, part))
  }
  return current
}

/** Every location a possibly relative, unnormalised path may denote; the lexical form comes first. */
export function allPathForms(path: string, userHome: string, base: string): string[] {
  const expanded = expandHome(path, userHome)
  const absolute = isAbsolute(expanded) ? expanded : `${base}/${expanded}`
  const resolved = resolve(absolute)
  if (isNetworkPath(resolved)) return [resolved]
  const lexical = longForm(resolved)
  return [...new Set([lexical, resolveReal(lexical), physicalPath(absolute)])]
}

/**
 * The path as the directory entries spell it, links not followed. On Windows a
 * typed path may use any case and 8.3 short names (`PROGRA~1`); without this
 * the lexical form of a path inside the project could look like one outside.
 */
export function longForm(path: string): string {
  if (hostPathFlavour() !== 'win32' || isNetworkPath(path)) return path
  const root = parse(path).root
  let current = root
  const parts = path
    .slice(root.length)
    .split(/[\\/]/)
    .filter((part) => part !== '')
  for (const [index, part] of parts.entries()) {
    const next = join(current, part)
    try {
      // Below a link the names belong to its target; they are left as typed.
      if (lstatSync(next).isSymbolicLink()) return join(next, ...parts.slice(index + 1))
      current = realpathExisting(next)
    } catch (error) {
      if (error instanceof NetworkPathError) return join(next, ...parts.slice(index + 1))
      return join(current, ...parts.slice(index))
    }
  }
  return current
}

/** The lexical path and, when different, where it really points. */
export function pathForms(path: string): string[] {
  const real = resolveReal(path)
  return real === path ? [path] : [path, real]
}

/** Windows compares by path key, which already ignores case and the separator. */
export function isUnder(path: string, root: string, ignoreCase = false): boolean {
  const p = ignoreCase ? pathKey(path).toLowerCase() : pathKey(path)
  const r = ignoreCase ? pathKey(root).toLowerCase() : pathKey(root)
  if (p === r) return true
  return p.startsWith(r.endsWith('/') ? r : `${r}/`)
}

/** Escapes glob metacharacters so a literal directory can prefix a pattern. */
export function escapeGlob(text: string): string {
  return text.replace(/[\\*?[\]{}()!+@|]/g, '\\$&')
}

/**
 * What the Win32 API would open for a path it accepts loosely: a stream
 * suffix (`config:evil`) and trailing dots and spaces (`config.`) are dropped
 * from every segment. Used to test words of a command line against the
 * floors; a path a tool is given in such a form is refused instead.
 */
export function withoutWindowsAliases(
  path: string,
  flavour: PathFlavour = hostPathFlavour(),
): string {
  if (flavour !== 'win32') return path
  const drive = /^[A-Za-z]:/.exec(path)?.[0] ?? ''
  return (
    drive +
    path
      .slice(drive.length)
      .split(/([\\/]+)/)
      .map((part) =>
        /^[\\/]*$/.test(part) || part === '.' || part === '..'
          ? part
          : (part.split(':', 1)[0] as string).replace(/[. ]+$/, ''),
      )
      .join('')
  )
}
