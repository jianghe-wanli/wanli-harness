import { randomBytes } from 'node:crypto'
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pathKey } from '../../core/paths.ts'

/**
 * Replaces `path` through a temp file in the same directory, so readers never
 * see a half-written file. Keeps the permission bits of an existing file.
 */
export async function writeFileAtomic(path: string, bytes: Uint8Array): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true }).catch((error: unknown) => {
    // Windows reports a file in the way of a directory as EEXIST; POSIX says ENOTDIR.
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw Object.assign(new Error(`ENOTDIR: not a directory, mkdir '${dir}'`), {
        code: 'ENOTDIR',
      })
    }
    throw error
  })
  const mode = await stat(path).then(
    (stats) => stats.mode & 0o7777,
    () => undefined,
  )
  const temp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    const handle = await open(temp, 'wx', mode ?? 0o666)
    try {
      await handle.writeFile(bytes)
      if (mode !== undefined) await handle.chmod(mode)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, path)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

const locks = new Map<string, Promise<unknown>>()

/** Runs `fn` after every earlier call for the same path has settled. */
export function withPathLock<T>(target: string, fn: () => Promise<T>): Promise<T> {
  const path = pathKey(target)
  const run = (locks.get(path) ?? Promise.resolve()).then(fn, fn)
  const settled = run.then(
    () => {},
    () => {},
  )
  locks.set(path, settled)
  void settled.then(() => {
    if (locks.get(path) === settled) locks.delete(path)
  })
  return run
}
