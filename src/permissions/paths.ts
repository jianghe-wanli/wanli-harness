import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

const MAX_LINK_HOPS = 40

/** Expands a leading `~` or `~/`. `~user` is left alone: it cannot be resolved here. */
export function expandHome(path: string, userHome: string): string {
  if (path === '~') return userHome
  if (path.startsWith('~/')) return `${userHome}/${path.slice(2)}`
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
  try {
    return realpathSync(path)
  } catch {
    // Falls through: the path, or part of it, does not exist yet.
  }
  if (hops < MAX_LINK_HOPS) {
    try {
      if (lstatSync(path).isSymbolicLink()) {
        return resolveReal(resolve(dirname(path), readlinkSync(path)), hops + 1)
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
  let current = '/'
  for (const part of absolute.split('/')) {
    if (part === '' || part === '.') continue
    current = part === '..' ? dirname(current) : resolveReal(join(current, part))
  }
  return current
}

/** Every location a possibly relative, unnormalised path may denote; the lexical form comes first. */
export function allPathForms(path: string, userHome: string, base: string): string[] {
  const expanded = expandHome(path, userHome)
  const absolute = isAbsolute(expanded) ? expanded : `${base}/${expanded}`
  const lexical = resolve(absolute)
  return [...new Set([lexical, resolveReal(lexical), physicalPath(absolute)])]
}

/** The lexical path and, when different, where it really points. */
export function pathForms(path: string): string[] {
  const real = resolveReal(path)
  return real === path ? [path] : [path, real]
}

export function isUnder(path: string, root: string, ignoreCase = false): boolean {
  const p = ignoreCase ? path.toLowerCase() : path
  const r = ignoreCase ? root.toLowerCase() : root
  if (p === r) return true
  return p.startsWith(r.endsWith('/') ? r : `${r}/`)
}

/** Escapes glob metacharacters so a literal directory can prefix a pattern. */
export function escapeGlob(text: string): string {
  return text.replace(/[\\*?[\]{}()!+@|]/g, '\\$&')
}
