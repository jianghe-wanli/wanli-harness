import { readFileSync, statSync } from 'node:fs'
import { errorMessage } from '../../core/errors.ts'
import { sameFile } from '../../core/paths.ts'
import type { ToolContext, ToolResult } from '../../core/types.ts'
import { MisplacedWriteError, MovedError } from './handle.ts'
import { displayPath, resolveToolPath } from './paths.ts'
import { freshnessError, type ReadTracker } from './state.ts'
import { isBinary } from './text.ts'

/** Shared by the five tools of one `createFsTools` call. */
export interface FsEnv {
  projectRoot: string
  homeDir: string
  /** `undefined` means ripgrep is not used. */
  rgPath: string | undefined
  tracker: ReadTracker
}

/** Largest file the tools load into memory. */
export const MAX_FILE_BYTES = 32 * 1024 * 1024

export interface Target {
  /** Absolute path with symlinks resolved. */
  path: string
  /** Path as shown to the model. */
  shown: string
}

export function target(env: FsEnv, input: string, ctx: ToolContext): Target {
  const path = resolveToolPath(input, ctx.cwd, env.homeDir)
  return { path, shown: displayPath(path, ctx.cwd) }
}

/**
 * `permissions` and `execute` each resolve the path. When a symlink changed
 * in between, `execute` holds a path nobody authorised; it may go on only if
 * the engine allows that path without asking.
 */
export function stillAuthorised(
  ctx: ToolContext,
  kind: 'read' | 'write',
  tool: string,
  path: string,
): boolean {
  if (ctx.granted === undefined) return true
  if (ctx.granted.some((request) => request.kind === kind && sameFile(request.path, path)))
    return true
  return ctx.decide?.({ kind, tool, path }) === 'allow'
}

/**
 * The refusal `execute` is bound to give because the session has not read the
 * current content of the file at `path`; `undefined` when that is not known.
 * `permissions` uses it to spare a person a question whose answer cannot matter.
 */
export function unreadRefusal(
  env: FsEnv,
  ctx: ToolContext,
  target: Target,
  options: { verb: 'edit' | 'write'; maxBytes: number },
): string | undefined {
  try {
    const stats = statSync(target.path, { throwIfNoEntry: false })
    if (stats === undefined || !stats.isFile() || stats.size > options.maxBytes) return undefined
    const bytes = readFileSync(target.path)
    if (options.verb === 'edit' && isBinary(bytes)) return undefined
    const freshness = env.tracker.check(ctx.sessionId, target.path, bytes)
    return freshness === 'fresh' ? undefined : freshnessError(freshness, target.shown, options.verb)
  } catch {
    return undefined
  }
}

/**
 * True when a write that is bound to be refused for unread content would
 * otherwise wait for a person. A denial, such as a hard floor, is still reported first.
 */
export function wouldOnlyAsk(ctx: ToolContext, tool: 'edit' | 'write', path: string): boolean {
  // Saying that a file is unread tells that it exists, which is for files the session may read.
  return (
    ctx.decide?.({ kind: 'write', tool, path }) === 'ask' &&
    ctx.decide({ kind: 'read', tool: 'read', path }) === 'allow'
  )
}

/**
 * The refusal for unread content that a write is bound to get, unless the
 * permission engine has something to say first. Saying that a file is unread
 * tells that it exists, so it is said only of a file the session may read:
 * for any other, the denial, the question or a PreToolUse hook comes first.
 */
export function boundRefusal(
  env: FsEnv,
  ctx: ToolContext,
  target: Target,
  options: { verb: 'edit' | 'write'; maxBytes: number },
): string | undefined {
  if (ctx.decide === undefined) return undefined
  if (ctx.decide({ kind: 'write', tool: options.verb, path: target.path }) === 'deny') {
    return undefined
  }
  if (ctx.decide({ kind: 'read', tool: 'read', path: target.path }) !== 'allow') return undefined
  return unreadRefusal(env, ctx, target, options)
}

export function movedTarget(shown: string): ToolResult {
  return fail(
    `${shown} now leads to a different file than the one that was authorised, so nothing was done. Call the tool again to request the new target.`,
  )
}

/**
 * A search is authorised by its root alone. A file found below it is shown
 * only if the engine allows reading it without asking; the engine knows which
 * roots a person approved for this call and what that approval covers.
 */
export function visibleUnder(ctx: ToolContext, tool: string): (path: string) => boolean {
  const decide = ctx.decide
  if (decide === undefined) return () => true
  return (path) => decide({ kind: 'read', tool, path }) === 'allow'
}

export function hiddenNote(count: number): string {
  const left =
    count === 1 ? '1 file was left out: it needs' : `${count} files were left out: they need`
  return `[${left} separate approval to be read. Use read on a specific file to request it.]`
}

export function ok(content: string): ToolResult {
  return { content }
}

export function fail(content: string): ToolResult {
  return { content, isError: true }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

export function isNotFound(error: unknown): boolean {
  return errorCode(error) === 'ENOENT'
}

/** Turns a filesystem error into a message that says what to try next. */
export function describeFsError(error: unknown, shown: string): string {
  switch (errorCode(error)) {
    case 'ENOENT':
      return `${shown} does not exist. Use glob to find the right path.`
    case 'EISDIR':
      return `${shown} is a directory, not a file. Use glob to list its files.`
    case 'ENOTDIR':
      return `A parent of ${shown} is a file, not a directory. Check the path.`
    case 'EACCES':
    case 'EPERM':
      return `No permission to access ${shown}. Choose another path or ask the user to fix its permissions.`
    default:
      return `Cannot access ${shown}: ${errorMessage(error)}`
  }
}

/** The result for an error thrown while a file was read or written. */
export function fsFailure(error: unknown, shown: string): ToolResult {
  if (error instanceof MovedError) return movedTarget(shown)
  if (error instanceof MisplacedWriteError) {
    return fail(
      `${shown} was replaced by a link while it was being written, so the new content may be in another location. Stop and tell the user.`,
    )
  }
  return fail(describeFsError(error, shown))
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('Aborted.')
}
