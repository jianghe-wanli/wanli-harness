import { closeSync, constants, openSync, readlinkSync, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { samePath } from '../../core/paths.ts'
import { resolveReal } from './paths.ts'

/**
 * The path was authorised as one file and, by the time it was opened, led to
 * another: a link was put in its place. Nothing has been read or written.
 */
export class MovedError extends Error {
  readonly code = 'EMOVED'
  constructor(path: string) {
    super(`${path} no longer leads to the file that was authorised.`)
  }
}

/** A link was put in place while a file was being replaced, too late to stop the write. */
export class MisplacedWriteError extends Error {
  readonly code = 'EMISPLACED'
  constructor(path: string) {
    super(`${path} was replaced by a link while it was being written.`)
  }
}

/**
 * `anchored`: every operation goes through a handle on the directory, whose
 * location the kernel reports (`/proc/self/fd`), so a link swapped in at any
 * moment is either refused or has no effect. Linux only.
 * `checked`: operations go by path, and the path is looked at again before
 * and after each one. That narrows the window; it does not close it.
 */
export type AccessMode = 'anchored' | 'checked'

// Node does not list O_PATH; the value is the same on every Linux architecture Node runs on.
const O_PATH = 0o10000000
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const NONBLOCK = constants.O_NONBLOCK ?? 0

let forced: AccessMode | undefined
let probed: AccessMode | undefined

/** Test support: makes every later call use `mode`; `undefined` restores detection. */
export function forceAccessMode(mode: AccessMode | undefined): void {
  forced = mode
}

export function accessMode(): AccessMode {
  if (forced !== undefined) return forced
  probed ??= probe()
  return probed
}

function probe(): AccessMode {
  if (process.platform !== 'linux') return 'checked'
  try {
    const fd = openSync('/', O_PATH | constants.O_DIRECTORY | NOFOLLOW)
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === '/' ? 'anchored' : 'checked'
    } finally {
      closeSync(fd)
    }
  } catch {
    return 'checked'
  }
}

/** A directory that was found where it was authorised to be. */
export interface Dir {
  /** Path of the entry `name`, to pass to `node:fs`. Not for display. */
  at(name: string): string
  /** Throws `MovedError` when the directory can no longer be trusted to be itself. */
  verify(): Promise<void>
  /** Throws `MovedError` unless the open file with these `stats` is the entry `name` of this directory. */
  confirm(stats: BigIntStats, name: string): Promise<void>
  close(): Promise<void>
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

async function isLink(path: string): Promise<boolean> {
  return lstat(path).then(
    (stats) => stats.isSymbolicLink(),
    () => false,
  )
}

function anchoredDir(handle: FileHandle): Dir {
  const base = `/proc/self/fd/${handle.fd}`
  return {
    at: (name) => `${base}/${name}`,
    verify: async () => {},
    confirm: async () => {},
    close: () => handle.close(),
  }
}

async function openAnchored(dir: string, create: boolean): Promise<FileHandle> {
  const flags = O_PATH | constants.O_DIRECTORY | NOFOLLOW
  let handle: FileHandle
  try {
    handle = await open(dir, flags)
  } catch (error) {
    if ((code(error) === 'ENOTDIR' || code(error) === 'ELOOP') && (await isLink(dir))) {
      throw new MovedError(dir)
    }
    const parent = dirname(dir)
    if (!create || code(error) !== 'ENOENT' || parent === dir) throw error
    const above = await openAnchored(parent, true)
    try {
      const entry = `/proc/self/fd/${above.fd}/${basename(dir)}`
      await mkdir(entry).catch((failure: unknown) => {
        if (code(failure) !== 'EEXIST') throw failure
      })
      try {
        handle = await open(entry, flags)
      } catch (failure) {
        if (await isLink(entry)) throw new MovedError(dir)
        throw failure
      }
    } finally {
      await above.close()
    }
  }
  try {
    if ((await readlink(`/proc/self/fd/${handle.fd}`)) !== dir) throw new MovedError(dir)
  } catch (error) {
    await handle.close()
    throw error
  }
  return handle
}

function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

function checkedDir(dir: string): Dir {
  const verify = async (): Promise<void> => {
    let real: string
    try {
      real = resolveReal(dir)
    } catch {
      throw new MovedError(dir)
    }
    if (!samePath(real, dir)) throw new MovedError(dir)
  }
  return {
    at: (name) => join(dir, name),
    verify,
    async confirm(opened, name) {
      const named = await lstat(join(dir, name), { bigint: true }).catch(() => undefined)
      if (named === undefined || named.isSymbolicLink() || !sameEntry(opened, named)) {
        throw new MovedError(join(dir, name))
      }
      await verify()
    },
    close: async () => {},
  }
}

/** Creates the missing directories of `dir` one at a time, looking at each before going on. */
async function mkdirChecked(dir: string): Promise<void> {
  const exists = await lstat(dir).then(
    () => true,
    (error: unknown) => {
      if (code(error) === 'ENOENT') return false
      throw error
    },
  )
  if (!exists) {
    const parent = dirname(dir)
    if (parent !== dir) await mkdirChecked(parent)
    await mkdir(dir).catch((error: unknown) => {
      if (code(error) !== 'EEXIST') throw error
    })
  }
  await checkedDir(dir).verify()
  if (!(await lstat(dir)).isDirectory()) {
    throw Object.assign(new Error(`ENOTDIR: not a directory, mkdir '${dir}'`), { code: 'ENOTDIR' })
  }
}

async function openChecked(dir: string, create: boolean): Promise<Dir> {
  if (create) await mkdirChecked(dir)
  const opened = checkedDir(dir)
  await opened.verify()
  return opened
}

/**
 * Opens the directory at the real path `dir`, creating it and its missing
 * parents when asked. Throws `MovedError` when a link stands anywhere on the way.
 */
export async function openDir(dir: string, options: { create?: boolean } = {}): Promise<Dir> {
  const create = options.create ?? false
  return accessMode() === 'anchored'
    ? anchoredDir(await openAnchored(dir, create))
    : openChecked(dir, create)
}

/** Runs `fn` with the directory at the real path `dir`, then lets go of it. */
export async function withDir<T>(
  dir: string,
  options: { create?: boolean },
  fn: (dir: Dir) => Promise<T>,
): Promise<T> {
  const opened = await openDir(dir, options)
  try {
    return await fn(opened)
  } finally {
    await opened.close()
  }
}

export type ReadOutcome =
  | { kind: 'file'; bytes: Buffer }
  | { kind: 'directory' }
  | { kind: 'special' }
  | { kind: 'large'; size: number }

/**
 * Reads the file at the real path `path` without following a link that took
 * its place, or the place of a directory above it, after the path was
 * resolved. Throws `MovedError` then, and what `node:fs` throws otherwise.
 */
export async function readVerified(
  path: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<ReadOutcome> {
  const parent = dirname(path)
  if (parent === path) return { kind: 'directory' }
  const name = basename(path)
  return withDir(parent, {}, async (dir) => {
    // Looked at before it is opened: opening a device or a pipe can have effects.
    const before = await lstat(dir.at(name))
    if (before.isSymbolicLink()) throw new MovedError(path)
    if (before.isDirectory()) return { kind: 'directory' }
    if (!before.isFile()) return { kind: 'special' }
    let handle: FileHandle
    try {
      handle = await open(dir.at(name), constants.O_RDONLY | NOFOLLOW | NONBLOCK)
    } catch (error) {
      if (code(error) === 'ELOOP') throw new MovedError(path)
      throw error
    }
    try {
      const stats = await handle.stat({ bigint: true })
      await dir.confirm(stats, name)
      if (stats.isDirectory()) return { kind: 'directory' }
      if (!stats.isFile()) return { kind: 'special' }
      if (stats.size > BigInt(maxBytes)) return { kind: 'large', size: Number(stats.size) }
      return { kind: 'file', bytes: await handle.readFile({ signal }) }
    } finally {
      await handle.close()
    }
  })
}
