import { lstatSync, readlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { ToolInputError } from '../../core/errors.ts'
import {
  hostPathFlavour,
  isNetworkPath,
  NetworkPathError,
  pathProblem,
  realpathExisting,
  stripLongPathPrefix,
} from '../../core/paths.ts'

const MAX_SYMLINK_HOPS = 40

/** Expands `~` and resolves against `cwd`, without touching the filesystem. */
export function expandPath(given: string, cwd: string, homeDir: string): string {
  if (given.trim() === '') throw new ToolInputError('"path" must not be empty.')
  if (given.includes('\0')) throw new ToolInputError('"path" must not contain NUL bytes.')
  const input = stripLongPathPrefix(given)
  const problem = pathProblem(input)
  if (problem !== undefined) {
    throw new ToolInputError(`"path" cannot be used: ${problem}. Pass a plain path.`)
  }
  if (input === '~') return resolve(homeDir)
  if (input.startsWith('~/') || input.startsWith(`~${sep}`)) return resolve(homeDir, input.slice(2))
  return resolve(cwd, input)
}

/**
 * Resolves symlinks in the part of `absPath` that exists, including dangling
 * links, so the result names the file a read or write would really touch.
 */
export function resolveReal(absPath: string): string {
  let current = resolve(absPath)
  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop += 1) {
    // Looking at a network path would already contact the host.
    if (isNetworkPath(current)) throw leadsToNetwork(absPath)
    const { existing, rest } = splitExisting(current, absPath)
    const first = rest[0]
    if (first === undefined) return existing
    const next = join(existing, first)
    const target = readLink(next)
    if (target === undefined) return join(existing, ...rest)
    if (isNetworkPath(target)) throw leadsToNetwork(absPath)
    current = resolve(existing, target, ...rest.slice(1))
  }
  throw new ToolInputError(`Too many levels of symbolic links: ${absPath}`)
}

function leadsToNetwork(absPath: string): ToolInputError {
  return new ToolInputError(
    `${absPath} leads to a network (UNC) path, which is not followed. Copy the file into the project or map a drive letter and use that.`,
  )
}

function splitExisting(absPath: string, asked: string): { existing: string; rest: string[] } {
  const rest: string[] = []
  let current = absPath
  const root = parse(absPath).root
  for (;;) {
    try {
      return { existing: realpathExisting(current), rest }
    } catch (error) {
      if (error instanceof NetworkPathError) throw leadsToNetwork(asked)
      if (current === root) return { existing: root, rest }
      rest.unshift(basename(current))
      current = dirname(current)
    }
  }
}

function readLink(path: string): string | undefined {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined
  } catch {
    return undefined
  }
}

/** Expands, resolves and normalises a model-supplied path. */
export function resolveToolPath(input: string, cwd: string, homeDir: string): string {
  return resolveReal(expandPath(input, cwd, homeDir))
}

export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Path the model can pass back: relative to the session cwd when inside it. */
export function displayPath(absPath: string, cwd: string): string {
  const realCwd = resolveReal(cwd)
  if (!isInside(realCwd, absPath)) return absPath
  const rel = relative(realCwd, absPath)
  return rel === '' ? '.' : rel.split(sep).join('/')
}

/** A model on Windows may write a glob with `\\`; globs are matched against `/` paths. */
export function globPattern(pattern: string): string {
  return hostPathFlavour() === 'win32' ? pattern.replace(/\\/g, '/') : pattern
}

/** Options for globs over `/`-separated relative paths; names differ only by case on Windows. */
export function globOptions(): { nocase: boolean; windows: false } {
  return { nocase: hostPathFlavour() === 'win32', windows: false }
}
