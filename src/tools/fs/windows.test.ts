import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { removeTempDir } from '../../testing/temp.ts'
import { REMOTE_TARGET, tryCaseSensitive, tryLink, tryMapDrive } from '../../testing/windows.ts'
import { createSandbox, type Sandbox } from './testkit.ts'
import { resolveReal } from './paths.ts'

describe.skipIf(process.platform !== 'win32')('fs tools on Windows', () => {
  let box: Sandbox
  beforeEach(() => {
    box = createSandbox()
  })
  afterEach(() => box.cleanup())

  it.each([
    ['a.txt::$DATA'],
    ['a.txt:stream'],
    ['a.txt.'],
    ['a.txt '],
    ['dir.\\a.txt'],
    ['NUL'],
    ['con.txt'],
    ['C:a.txt'],
    ['\\\\.\\C:\\Windows\\win.ini'],
    ['\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\a'],
    ['\\\\wanli-test.invalid\\share\\a.txt'],
    ['//wanli-test.invalid/share/a.txt'],
    ['\\\\wanli-test.invalid@SSL\\DavWWWRoot\\a.txt'],
    ['\\\\?\\UNC\\wanli-test.invalid\\share\\a.txt'],
  ])('refuses the path %j before asking for permission', (path) => {
    box.file('a.txt', 'kept')
    for (const [name, args] of [
      ['read', { path }],
      ['write', { path, content: 'x' }],
      ['edit', { path, old_string: 'kept', new_string: 'x' }],
      ['grep', { pattern: 'k', path }],
      ['glob', { pattern: '*', path }],
    ] as const) {
      expect(() => box.requests(name, args), name).toThrow(/cannot be used/)
    }
    expect(readFileSync(join(box.project, 'a.txt'), 'utf8')).toBe('kept')
  })

  it('asks permission for the file on disk, whatever spelling was given', () => {
    const real = box.file('Dir/File.txt', 'x')
    for (const path of ['dir\\file.TXT', 'DIR/FILE.txt', real.toUpperCase(), `\\\\?\\${real}`]) {
      expect(box.requests('read', { path }), path).toEqual([
        { kind: 'read', tool: 'read', path: real },
      ])
    }
  })

  it('resolves 8.3 names in the path it asks permission for', () => {
    // On hosted runners the temp directory is spelled with an 8.3 name.
    const typed = mkdtempSync(join(tmpdir(), 'wanli-fs-short-'))
    try {
      const other = createSandbox({ projectRoot: typed })
      try {
        const [request] = other.requests('write', { path: join(typed, 'new.txt'), content: '' })
        expect(request).toMatchObject({ kind: 'write' })
        expect(JSON.stringify(request)).not.toMatch(/~\d/)
      } finally {
        other.cleanup()
      }
    } finally {
      rmSync(typed, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  it('counts a read under one spelling when writing under another', async () => {
    box.file('Notes.txt', 'old')
    await box.run('read', { path: 'notes.TXT' })
    const result = await box.run('write', { path: 'NOTES.txt', content: 'new' })
    expect(result.isError).toBeUndefined()
    expect(readFileSync(join(box.project, 'Notes.txt'), 'utf8')).toBe('new')
  })

  it('matches globs without regard to case and takes backslashes as separators', async () => {
    box.file('Src/App.TS', 'needle')
    const globbed = await box.run('glob', { pattern: 'src\\**\\*.ts' })
    expect(globbed.content).toContain('App.TS')
    const grepped = await box.run('grep', { pattern: 'needle', glob: 'src\\*.ts' })
    expect(grepped.content).toContain('needle')
  })

  it('refuses to follow a path that leads to a network share', () => {
    expect(() => resolveReal('\\\\wanli-test.invalid\\share\\a.txt')).toThrow(
      /leads to a network \(UNC\) path/,
    )
  })

  it('refuses a glob pattern that names a drive', () => {
    expect(() => box.requests('glob', { pattern: 'C:\\Windows\\*' })).toThrow()
  })

  it('refuses a path through a link to a share before asking for permission', (ctx) => {
    const refused =
      tryLink(REMOTE_TARGET, join(box.project, 'vendor'), 'dir') ??
      tryLink(`${REMOTE_TARGET}\\a.txt`, join(box.project, 'linked.txt'), 'file')
    if (refused !== undefined) return ctx.skip(refused)
    for (const path of ['vendor', 'vendor\\a.txt', 'VENDOR/new/b.txt', 'linked.txt']) {
      for (const [name, args] of [
        ['read', { path }],
        ['write', { path, content: 'x' }],
        ['edit', { path, old_string: 'kept', new_string: 'x' }],
        ['grep', { pattern: 'k', path }],
        ['glob', { pattern: '*', path }],
      ] as const) {
        expect(() => box.requests(name, args), `${name} ${path}`).toThrow(
          /leads to a network \(UNC\) path/,
        )
      }
    }
  })

  it('searches a directory whose .gitignore links to a share, without reading that file', async (ctx) => {
    box.file('src/a.ts', 'needle')
    const refused = tryLink(`${REMOTE_TARGET}\\.gitignore`, join(box.project, '.gitignore'), 'file')
    if (refused !== undefined) return ctx.skip(refused)
    const globbed = await box.run('glob', { pattern: '**/*.ts' })
    expect(globbed.isError).toBeUndefined()
    expect(globbed.content).toContain('a.ts')
  })

  it('follows a junction to a local directory', async () => {
    box.file('Target/File.txt', 'through')
    expect(tryLink(join(box.project, 'Target'), join(box.project, 'junction'), 'junction')).toBe(
      undefined,
    )
    expect(box.requests('read', { path: 'JUNCTION\\file.txt' })).toEqual([
      { kind: 'read', tool: 'read', path: join(box.project, 'Target', 'File.txt') },
    ])
    expect((await box.run('read', { path: 'junction/File.txt' })).content).toContain('through')
  })

  it('works in a project on a mapped drive, and names files by the drive letter', async (ctx) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-fs-mapped-')))
    const drive = tryMapDrive(root)
    if (typeof drive === 'string') {
      removeTempDir(root)
      return ctx.skip(drive)
    }
    try {
      mkdirSync(join(root, 'Project'))
      writeFileSync(join(root, 'Project', 'File.txt'), 'old')
      const mapped = createSandbox({ projectRoot: `${drive.root}Project` })
      try {
        const context = mapped.ctx('s', `${drive.root}Project`)
        const tool = (name: string) => mapped.tools.find((each) => each.spec.name === name)!
        const read = tool('read').parse({ path: 'file.TXT' })
        expect(tool('read').permissions(read, context)).toEqual([
          { kind: 'read', tool: 'read', path: `${drive.root}Project\\File.txt` },
        ])
        expect((await tool('read').execute(read, context)).content).toContain('old')
        const write = tool('write').parse({ path: 'File.txt', content: 'new' })
        tool('write').permissions(write, context)
        expect((await tool('write').execute(write, context)).isError).toBeUndefined()
        expect(readFileSync(join(root, 'Project', 'File.txt'), 'utf8')).toBe('new')
      } finally {
        mapped.cleanup()
      }
    } finally {
      drive.unmap()
      removeTempDir(root)
    }
  })

  it('does not count a read of Notes.txt as a read of notes.txt in a case-sensitive directory', async (ctx) => {
    mkdirSync(join(box.project, 'sensitive'))
    const refused = tryCaseSensitive(join(box.project, 'sensitive'))
    if (refused !== undefined) return ctx.skip(refused)
    box.file('sensitive/Notes.txt', 'same')
    box.file('sensitive/notes.txt', 'same')
    await box.run('read', { path: 'sensitive/Notes.txt' })
    const other = await box.run('write', { path: 'sensitive/notes.txt', content: 'new' })
    expect(other.isError).toBe(true)
    expect(other.content).toMatch(/has not been read/)
    expect(readFileSync(join(box.project, 'sensitive', 'notes.txt'), 'utf8')).toBe('same')
    const read = await box.run('write', { path: 'sensitive/Notes.txt', content: 'new' })
    expect(read.isError).toBeUndefined()
    expect(readFileSync(join(box.project, 'sensitive', 'Notes.txt'), 'utf8')).toBe('new')
  })
})

describe('a link to a share, by Windows rules', () => {
  const platform = process.platform
  let root: string

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-fs-links-')))
    Object.defineProperty(process, 'platform', { value: 'win32' })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
    removeTempDir(root)
  })

  it('is refused whether the path names the link, a file below it or a file to create', (ctx) => {
    const refused = tryLink(REMOTE_TARGET, join(root, 'link'), 'dir')
    if (refused !== undefined) return ctx.skip(refused)
    for (const path of ['link', join('link', 'a.txt'), join('link', 'new', 'b.txt')]) {
      expect(() => resolveReal(join(root, path)), path).toThrow(/leads to a network \(UNC\) path/)
    }
  })
})
