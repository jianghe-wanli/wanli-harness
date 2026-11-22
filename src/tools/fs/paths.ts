import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { ToolInputError } from '../../core/errors.ts'

const MAX_SYMLINK_HOPS = 40

/** Expands `~` and resolves against `cwd`, without touching the filesystem. */
export function expandPath(input: string, cwd: string, homeDir: string): string {
  if (input.trim() === '') throw new ToolInputError('"path" must not be empty.')
  if (input.includes('\0')) throw new ToolInputError('"path" must not contain NUL bytes.')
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
    const { existing, rest } = splitExisting(current)
    const first = rest[0]
    if (first === undefined) return existing
    const next = join(existing, first)
    const target = readLink(next)
    if (target === undefined) return join(existing, ...rest)
    current = resolve(existing, target, ...rest.slice(1))
  }
  throw new ToolInputError(`Too many levels of symbolic links: ${absPath}`)
}

function splitExisting(absPath: string): { existing: string; rest: string[] } {
  const rest: string[] = []
  let current = absPath
  const root = parse(absPath).root
  for (;;) {
    try {
      return { existing: realpathSync(current), rest }
    } catch {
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
