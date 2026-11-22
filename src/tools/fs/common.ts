import { errorMessage } from '../../core/errors.ts'
import type { ToolContext, ToolResult } from '../../core/types.ts'
import { join } from 'node:path'
import { displayPath, resolveToolPath } from './paths.ts'
import type { ReadTracker } from './state.ts'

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
  if (ctx.granted.some((request) => request.kind === kind && request.path === path)) return true
  return ctx.decide?.({ kind, tool, path }) === 'allow'
}

export function movedTarget(shown: string): ToolResult {
  return fail(
    `${shown} now leads to a different file than the one that was authorised, so nothing was done. Call the tool again to request the new target.`,
  )
}

/**
 * A search is authorised by its root alone. A file found below it is shown
 * only if reading it is allowed outright, or needs no more approval than an
 * ordinary file there does, which approving the search covered. Anything
 * stricter (a deny rule, a sensitive file inside an allowed directory) is
 * left out.
 */
export function visibleUnder(
  ctx: ToolContext,
  tool: string,
  root: string,
): (path: string) => boolean {
  const decide = ctx.decide
  if (decide === undefined) return () => true
  // Judged on an ordinary file inside the root, not on the root itself: a
  // remembered approval of the root allows the root's own path only.
  const ordinary = decide({ kind: 'read', tool, path: join(root, ORDINARY_FILE) })
  return (path) => {
    const decision = decide({ kind: 'read', tool, path })
    return decision === 'allow' || (decision === 'ask' && ordinary === 'ask')
  }
}

const ORDINARY_FILE = 'wanli-ordinary-file'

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

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('Aborted.')
}
