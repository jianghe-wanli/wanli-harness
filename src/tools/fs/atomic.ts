import { randomBytes } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { pathKey } from '../../core/paths.ts'
import { MisplacedWriteError, MovedError, withDir } from './handle.ts'

/**
 * Replaces the file at the real path `path` through a temp file in the same
 * directory, so readers never see a half-written file. Keeps the permission
 * bits of an existing file. Throws `MovedError`, having written nothing, when
 * a link has taken the place of the file or of a directory above it.
 */
export async function writeFileAtomic(path: string, bytes: Uint8Array): Promise<void> {
  const name = basename(path)
  await withDir(dirname(path), { create: true }, async (dir) => {
    const existing = await lstat(dir.at(name)).catch(() => undefined)
    if (existing?.isSymbolicLink()) throw new MovedError(path)
    const mode = existing === undefined ? undefined : existing.mode & 0o7777
    const temp = `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      const handle = await open(dir.at(temp), 'wx', mode ?? 0o666)
      let written: BigIntStats
      try {
        written = await handle.stat({ bigint: true })
        // Before any content: a temp file that landed elsewhere stays empty.
        await dir.confirm(written, temp)
        await handle.writeFile(bytes)
        if (mode !== undefined) await handle.chmod(mode)
        await handle.sync()
      } finally {
        await handle.close()
      }
      await dir.verify()
      await rename(dir.at(temp), dir.at(name))
      await dir.confirm(written, name).catch((error: unknown) => {
        throw error instanceof MovedError ? new MisplacedWriteError(path) : error
      })
    } catch (error) {
      await unlink(dir.at(temp)).catch(() => {})
      throw error
    }
  })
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
