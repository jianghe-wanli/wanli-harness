import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { errorMessage } from '../core/errors.ts'
import { hostPathFlavour, realpathExisting, samePath } from '../core/paths.ts'

export const CONTEXT_FILE_NAME = 'AGENTS.md'

export interface ContextFile {
  /** Absolute path as shown to the model. */
  path: string
  content: string
  /** Size on disk; larger than the content when truncated. */
  totalBytes: number
  truncated: boolean
}

export type ReadOutcome =
  | { kind: 'file'; file: ContextFile; realPath: string }
  | { kind: 'absent' }
  | { kind: 'skipped'; warning: string }

/** True when `child` is `parent` or lies below it (lexically). */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Directories from `from` down to `to`, inclusive; just `from` when `to` is not below it. */
export function directoryChain(from: string, to: string): string[] {
  const root = resolve(from)
  const leaf = resolve(to)
  if (!isInside(root, leaf)) return [root]
  const chain: string[] = []
  for (let dir = leaf; ; dir = dirname(dir)) {
    chain.push(dir)
    if (samePath(dir, root) || dirname(dir) === dir) break
  }
  return chain.reverse()
}

/**
 * Reads at most `maxBytes` of a text file. With `confineTo`, a file whose real
 * location is outside that directory is skipped: a repository must not be able
 * to pull arbitrary files (say, a private key) into the prompt via a symlink.
 */
export async function readCapped(
  path: string,
  maxBytes: number,
  confineTo?: string,
): Promise<ReadOutcome> {
  let realPath: string
  try {
    realPath = await realPathOf(path)
    if (confineTo !== undefined && !isInside(await realPathOf(confineTo), realPath)) {
      return { kind: 'skipped', warning: `${path}: skipped, it links outside the project` }
    }
    // Checked before opening: opening a FIFO would block until a writer appears.
    if (!(await stat(realPath)).isFile()) {
      return { kind: 'skipped', warning: `${path}: skipped, not a regular file` }
    }
  } catch (error) {
    if (isMissing(error)) return { kind: 'absent' }
    return { kind: 'skipped', warning: `${path}: skipped, ${errorMessage(error)}` }
  }

  try {
    // The path may have been swapped since the checks above: O_NOFOLLOW refuses a
    // symlink, O_NONBLOCK keeps a FIFO from blocking, and the handle is checked again.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    const handle = await open(realPath, flags)
    try {
      const stats = await handle.stat()
      if (!stats.isFile()) {
        return { kind: 'skipped', warning: `${path}: skipped, not a regular file` }
      }
      const totalBytes = stats.size
      const buffer = Buffer.alloc(Math.min(totalBytes, maxBytes))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      const truncated = totalBytes > bytesRead
      let content = buffer.subarray(0, bytesRead).toString('utf8')
      // A cut in the middle of a multi-byte character decodes to U+FFFD.
      if (truncated) content = content.replace(/\uFFFD+$/, '')
      content = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
      return { kind: 'file', realPath, file: { path, content, totalBytes, truncated } }
    } finally {
      await handle.close()
    }
  } catch (error) {
    return { kind: 'skipped', warning: `${path}: skipped, ${errorMessage(error)}` }
  }
}

/** On Windows links are followed by hand, so that one leading to a share is refused, not opened. */
async function realPathOf(path: string): Promise<string> {
  return hostPathFlavour() === 'win32' ? realpathExisting(path) : realpath(path)
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export function contextFilePath(dir: string): string {
  return join(dir, CONTEXT_FILE_NAME)
}

/** Model-facing block for one context file, labelled with its source path. */
export function renderContextFile(file: ContextFile, maxBytes: number): string {
  const body = file.content.trim()
  const note = file.truncated
    ? `\n[Truncated: only the first ${maxBytes} of ${file.totalBytes} bytes are shown. Read the file if you need the rest.]`
    : ''
  return `<context_file path="${file.path}">\n${body}${note}\n</context_file>`
}
