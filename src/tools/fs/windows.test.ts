import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
})
