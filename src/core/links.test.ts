import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { removeTempDir } from '../testing/temp.ts'
import {
  REMOTE_HOST,
  REMOTE_TARGET,
  tryCaseSensitive,
  tryLink,
  tryMapDrive,
} from '../testing/windows.ts'
import { findProjectRoot, loadConfig, resolvePaths } from './config.ts'
import {
  fileIdentity,
  fileKey,
  isNetworkPath,
  leadsToNetwork,
  NetworkPathError,
  pathKey,
  realpathExisting,
  sameFile,
  volumePath,
} from './paths.ts'

// Every call into node:fs with the paths it was given, to show what the system was asked to follow.
const calls = vi.hoisted(() => [] as { fn: string; path: string }[])

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const recording = <T>(fn: T, name: string): T => {
    if (typeof fn !== 'function') return fn
    const wrapped = (...args: unknown[]): unknown => {
      for (const arg of args) if (typeof arg === 'string') calls.push({ fn: name, path: arg })
      return (fn as (...all: unknown[]) => unknown)(...args)
    }
    for (const [key, value] of Object.entries(fn)) {
      Object.assign(wrapped, { [key]: recording(value, `${name}.${key}`) })
    }
    return wrapped as T
  }
  const mocked: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(actual)) {
    mocked[key] = key === 'default' || key === 'promises' ? value : recording(value, key)
  }
  return mocked
})

const windows = process.platform === 'win32'

/** Calls that make the system walk through `link`: anything but looking at the link itself. */
function followed(link: string): { fn: string; path: string }[] {
  const key = pathKey(link, 'win32')
  return calls.filter(({ fn, path }) => {
    if (path.includes(REMOTE_HOST)) return true
    const at = pathKey(path, 'win32')
    if (at === key) return fn !== 'lstatSync' && fn !== 'readlinkSync'
    return at.startsWith(`${key}/`)
  })
}

function caught(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

describe('realpathExisting and links, by Windows rules', () => {
  const platform = process.platform
  let root: string

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-links-')))
    mkdirSync(join(root, 'project', 'Real', 'Sub'), { recursive: true })
    writeFileSync(join(root, 'project', 'Real', 'Sub', 'File.txt'), 'x')
    // The functions decide by the host; a POSIX host is told it is Windows.
    Object.defineProperty(process, 'platform', { value: 'win32' })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
    removeTempDir(root)
  })

  for (const type of ['dir', 'file'] as const) {
    it(`refuses a ${type} symlink to a share without letting the system follow it`, (ctx) => {
      const link = join(root, 'project', 'link')
      const refused = tryLink(REMOTE_TARGET, link, type)
      if (refused !== undefined) return ctx.skip(refused)
      calls.length = 0
      for (const path of [link, join(link, 'below', 'file.txt')]) {
        const error = caught(() => realpathExisting(path))
        expect(error).toBeInstanceOf(NetworkPathError)
        const { code, target } = error as NetworkPathError
        expect(code).toBe('network_path')
        expect(isNetworkPath(target, 'win32')).toBe(true)
        expect(target).toContain(REMOTE_HOST)
      }
      expect(
        (caught(() => realpathExisting(join(link, 'below', 'file.txt'))) as NetworkPathError)
          .target,
      ).toMatch(/below[\\/]file\.txt$/)
      expect(calls.some(({ fn }) => fn === 'lstatSync')).toBe(true)
      expect(followed(link)).toEqual([])
    })
  }

  it('says whether opening a path would follow a link to a share', (ctx) => {
    const link = join(root, 'project', 'AGENTS.md')
    const refused = tryLink(`${REMOTE_TARGET}\\AGENTS.md`, link, 'file')
    if (refused !== undefined) return ctx.skip(refused)
    calls.length = 0
    expect(leadsToNetwork(link)).toBe(true)
    expect(leadsToNetwork(join(root, 'project', 'Real', 'Sub', 'File.txt'))).toBe(false)
    expect(leadsToNetwork(join(root, 'project', 'missing.md'))).toBe(false)
    expect(followed(link)).toEqual([])
  })

  it('refuses a chain of local links that ends at a share', (ctx) => {
    const last = join(root, 'project', 'last')
    const refused =
      tryLink(REMOTE_TARGET, last, 'dir') ??
      tryLink(last, join(root, 'project', 'middle'), 'dir') ??
      tryLink('middle', join(root, 'project', 'first'), 'dir')
    if (refused !== undefined) return ctx.skip(refused)
    calls.length = 0
    const error = caught(() => realpathExisting(join(root, 'project', 'first', 'a.txt')))
    expect(error).toBeInstanceOf(NetworkPathError)
    expect(followed(last)).toEqual([])
    expect(followed(join(root, 'project', 'middle'))).toEqual([])
    expect(followed(join(root, 'project', 'first'))).toEqual([])
  })

  it('resolves local links to the same path the system gives', (ctx) => {
    const project = join(root, 'project')
    const refused =
      tryLink(join(project, 'Real'), join(project, 'absolute'), 'dir') ??
      tryLink(join('Real', 'Sub'), join(project, 'relative'), 'dir') ??
      tryLink(join('..', 'absolute', 'Sub', 'File.txt'), join(project, 'Real', 'file-link'), 'file')
    if (refused !== undefined) return ctx.skip(refused)
    for (const path of [
      join(project, 'absolute'),
      join(project, 'absolute', 'Sub', 'File.txt'),
      join(project, 'relative', 'File.txt'),
      join(project, 'Real', 'file-link'),
      project,
    ]) {
      expect(realpathExisting(path), path).toBe(realpathSync.native(path))
    }
  })

  it('fails like the system for a path that does not exist and for a loop', (ctx) => {
    const project = join(root, 'project')
    expect(caught(() => realpathExisting(join(project, 'missing', 'x')))).toMatchObject({
      code: 'ENOENT',
    })
    const refused =
      tryLink('loop-b', join(project, 'loop-a'), 'dir') ??
      tryLink('loop-a', join(project, 'loop-b'), 'dir')
    if (refused !== undefined) return ctx.skip(refused)
    expect(caught(() => realpathExisting(join(project, 'loop-a')))).toMatchObject({ code: 'ELOOP' })
  })
})

describe.skipIf(!windows)('links on Windows', () => {
  let root: string

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-links-')))
    mkdirSync(join(root, 'Target', 'Sub'), { recursive: true })
    writeFileSync(join(root, 'Target', 'Sub', 'File.txt'), 'x')
  })

  afterEach(() => removeTempDir(root))

  it('resolves a junction to its target, with the case on disk', () => {
    symlinkSync(join(root, 'Target'), join(root, 'junction'), 'junction')
    expect(realpathExisting(join(root, 'JUNCTION', 'sub', 'file.TXT'))).toBe(
      join(root, 'Target', 'Sub', 'File.txt'),
    )
  })

  it('refuses a share reached through a junction', (ctx) => {
    const link = join(root, 'Target', 'remote')
    const refused = tryLink(REMOTE_TARGET, link, 'dir')
    if (refused !== undefined) return ctx.skip(refused)
    symlinkSync(join(root, 'Target'), join(root, 'junction'), 'junction')
    calls.length = 0
    expect(caught(() => realpathExisting(join(root, 'junction', 'remote', 'x')))).toBeInstanceOf(
      NetworkPathError,
    )
    expect(followed(link)).toEqual([])
    expect(followed(join(root, 'junction', 'remote'))).toEqual([])
  })

  it('finds the project root without following a .git link, and refuses a config file that is one', (ctx) => {
    const project = join(root, 'project')
    mkdirSync(join(project, '.wanli'), { recursive: true })
    const refused =
      tryLink(REMOTE_TARGET, join(project, '.git'), 'dir') ??
      tryLink(`${REMOTE_TARGET}\\config.yaml`, join(project, '.wanli', 'config.yaml'), 'file')
    if (refused !== undefined) return ctx.skip(refused)
    calls.length = 0
    expect(findProjectRoot(project)).toBe(project)
    expect(
      caught(() => loadConfig({ cwd: project, env: { WANLI_HOME: join(root, 'home') } })),
    ).toMatchObject({ code: 'config_invalid' })
    expect(followed(join(project, '.git'))).toEqual([])
    expect(followed(join(project, '.wanli', 'config.yaml'))).toEqual([])
  })

  it('resolves 8.3 names and case as before', () => {
    mkdirSync(join(root, 'Long Directory Name'))
    const typed = mkdtempSync(join(tmpdir(), 'wanli-links-short-'))
    try {
      expect(realpathExisting(typed)).toBe(realpathSync.native(typed))
      expect(realpathExisting(join(root, 'long directory name').toUpperCase())).toBe(
        join(root, 'Long Directory Name'),
      )
    } finally {
      removeTempDir(typed)
    }
  })
})

describe.skipIf(!windows)('a mapped network drive', () => {
  let root: string
  let drive: { root: string; unmap(): void } | string

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-mapped-')))
    mkdirSync(join(root, 'Project', '.git'), { recursive: true })
    writeFileSync(join(root, 'Project', 'File.txt'), 'mapped')
    drive = tryMapDrive(root)
  })

  afterEach(() => {
    if (typeof drive !== 'string') drive.unmap()
    removeTempDir(root)
  })

  it('keeps its drive letter, with the case on disk', (ctx) => {
    if (typeof drive === 'string') return ctx.skip(drive)
    const typed = `${drive.root}project\\FILE.txt`
    // Recorded in the CI log: what the system itself calls the file.
    console.info(`realpathSync.native(${typed}) = ${realpathSync.native(typed)}`)
    expect(realpathExisting(typed)).toBe(`${drive.root}Project\\File.txt`)
    expect(realpathExisting(drive.root)).toBe(drive.root)
    expect(readFileSync(realpathExisting(typed), 'utf8')).toBe('mapped')
  })

  it('is reached through a local link, and still named by its letter', (ctx) => {
    if (typeof drive === 'string') return ctx.skip(drive)
    const link = join(root, 'to-drive')
    const refused = tryLink(`${drive.root}Project`, link, 'dir')
    if (refused !== undefined) return ctx.skip(refused)
    expect(realpathExisting(join(link, 'file.txt'))).toBe(`${drive.root}Project\\File.txt`)
  })

  it('can hold the project', (ctx) => {
    if (typeof drive === 'string') return ctx.skip(drive)
    const paths = resolvePaths({ cwd: `${drive.root}Project`, env: { WANLI_HOME: root } })
    expect(paths.projectRoot).toBe(`${drive.root}Project`)
  })

  it('keys the project by the share, so another share under the same letter is another project', (ctx) => {
    if (typeof drive === 'string') return ctx.skip(drive)
    const project = `${drive.root}Project`
    expect(isNetworkPath(volumePath(project))).toBe(true)
    const mapped = resolvePaths({ cwd: project, env: { WANLI_HOME: root } }).projectStateDir
    drive.unmap()
    drive = 'unmapped'
    // The letter now leads nowhere: the key falls back to the spelling, as for a local disk.
    const unmapped = resolvePaths({ cwd: project, env: { WANLI_HOME: root } }).projectStateDir
    expect(mapped).not.toBe(unmapped)
  })
})

describe.skipIf(!windows)('file identity on Windows', () => {
  let root: string

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-identity-')))
  })

  afterEach(() => removeTempDir(root))

  it('gives one key to every spelling and name of a file, and another to a different file', () => {
    const file = join(root, 'Notes.txt')
    writeFileSync(file, 'x')
    writeFileSync(join(root, 'other.txt'), 'x')
    linkSync(file, join(root, 'hard-link.txt'))
    expect(fileKey(join(root, 'NOTES.TXT'))).toBe(fileKey(file))
    expect(fileKey(join(root, 'hard-link.txt'))).toBe(fileKey(file))
    expect(fileKey(join(root, 'other.txt'))).not.toBe(fileKey(file))
    expect(sameFile(join(root, 'notes.txt'), file)).toBe(true)
    expect(sameFile(join(root, 'other.txt'), file)).toBe(false)
  })

  it('keys a file that does not exist by its folded path', () => {
    expect(fileIdentity(join(root, 'New.txt'))).toBeUndefined()
    expect(fileKey(join(root, 'New.txt'))).toBe(fileKey(join(root, 'new.TXT')))
    expect(sameFile(join(root, 'New.txt'), join(root, 'new.txt'))).toBe(true)
  })

  it('tells apart two files whose names differ only by case', (ctx) => {
    const dir = join(root, 'sensitive')
    mkdirSync(dir)
    const refused = tryCaseSensitive(dir)
    if (refused !== undefined) return ctx.skip(refused)
    writeFileSync(join(dir, 'Notes.txt'), 'upper')
    writeFileSync(join(dir, 'notes.txt'), 'lower')
    expect(readFileSync(join(dir, 'Notes.txt'), 'utf8')).toBe('upper')
    expect(pathKey(join(dir, 'Notes.txt'))).toBe(pathKey(join(dir, 'notes.txt')))
    expect(fileKey(join(dir, 'Notes.txt'))).not.toBe(fileKey(join(dir, 'notes.txt')))
    expect(sameFile(join(dir, 'Notes.txt'), join(dir, 'notes.txt'))).toBe(false)
    expect(sameFile(join(dir, 'Notes.txt'), join(dir, 'Notes.txt'))).toBe(true)
  })
})

describe.skipIf(windows)('file identity on POSIX', () => {
  it('is the path itself, and the file system is not asked', () => {
    calls.length = 0
    expect(fileIdentity('/tmp')).toBeUndefined()
    expect(fileKey('/tmp/Notes.txt')).not.toBe(fileKey('/tmp/notes.txt'))
    expect(sameFile('/tmp/Notes.txt', '/tmp/notes.txt')).toBe(false)
    expect(sameFile('/tmp/a', '/tmp/a')).toBe(true)
    expect(calls).toEqual([])
  })
})
