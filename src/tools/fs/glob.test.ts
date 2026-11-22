import { mkdirSync, symlinkSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ToolContext } from '../../core/types.ts'
import { createSandbox, type Sandbox } from './testkit.ts'

let box: Sandbox
beforeEach(() => {
  box = createSandbox()
})
afterEach(() => box.cleanup())

/** Creates files whose modification times increase in the order given. */
function aged(...relPaths: string[]): void {
  relPaths.forEach((relPath, index) => {
    const path = box.file(relPath, relPath)
    const time = new Date(Date.UTC(2024, 0, 1 + index))
    utimesSync(path, time, time)
  })
}

const glob = async (pattern: string, path?: string): Promise<string[]> => {
  const result = await box.run('glob', { pattern, ...(path === undefined ? {} : { path }) })
  expect(result.isError).toBeUndefined()
  return result.content.split('\n')
}

describe('glob', () => {
  it('lists matches newest first', async () => {
    aged('src/old.ts', 'src/deep/mid.ts', 'new.ts', 'notes.md')
    expect(await glob('**/*.ts')).toEqual(['new.ts', 'src/deep/mid.ts', 'src/old.ts'])
  })

  it('matches a pattern without ** only at its own depth', async () => {
    aged('top.ts', 'src/inner.ts')
    expect(await glob('*.ts')).toEqual(['top.ts'])
    expect(await glob('src/*.ts')).toEqual(['src/inner.ts'])
  })

  it('searches below path and prints paths relative to the cwd', async () => {
    aged('src/a.ts', 'lib/b.ts')
    expect(await glob('**/*.ts', 'src')).toEqual(['src/a.ts'])
  })

  it('prints absolute paths for results outside the cwd', async () => {
    aged('a.ts')
    const result = await box.run('glob', { pattern: '*.ts', path: box.project })
    expect(result.content).toBe('a.ts')
    mkdirSync(join(box.outside, 'pkg'))
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(box.outside, 'pkg/x.ts'), '')
    expect(await glob('**/*.ts', box.outside)).toEqual([join(box.outside, 'pkg/x.ts')])
  })

  it('honours .gitignore files, including nested ones and negation', async () => {
    aged(
      'keep.ts',
      'dist/out.ts',
      'logs/a.log',
      'logs/keep.log',
      'pkg/tmp/x.ts',
      'pkg/src/y.ts',
      'other/tmp/z.ts',
    )
    box.file('.gitignore', '# build output\ndist/\n*.log\n!keep.log\n')
    box.file('pkg/.gitignore', '/tmp\n')
    expect((await glob('**/*')).sort()).toEqual([
      'keep.ts',
      'logs/keep.log',
      'other/tmp/z.ts',
      'pkg/src/y.ts',
    ])
  })

  it('applies the project .gitignore when searching a subdirectory', async () => {
    aged('pkg/a.ts', 'pkg/gen/b.ts')
    box.file('.gitignore', 'pkg/gen/\n')
    expect(await glob('**/*.ts', 'pkg')).toEqual(['pkg/a.ts'])
  })

  it('skips hidden files and .git unless the pattern names them', async () => {
    aged('a.yml', '.github/workflows/ci.yml', '.git/config.yml', '.env')
    expect(await glob('**/*.yml')).toEqual(['a.yml'])
    expect(await glob('.github/**/*.yml')).toEqual(['.github/workflows/ci.yml'])
    expect(await glob('.*')).toEqual(['.env'])
  })

  it('lists symlinks but does not follow symlinked directories', async () => {
    aged('real/a.ts')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(box.outside, 'secret.ts'), '')
    symlinkSync(box.outside, join(box.project, 'out'))
    symlinkSync(join(box.project, 'real/a.ts'), join(box.project, 'alias.ts'))
    expect((await glob('**/*.ts')).sort()).toEqual(['alias.ts', 'real/a.ts'])
  })

  it('returns at most 200 paths and says how many matched', async () => {
    aged(
      ...Array.from({ length: 205 }, (_, index) => `many/f${String(index).padStart(3, '0')}.txt`),
    )
    const lines = await glob('many/*.txt')
    expect(lines.slice(0, 200)).toHaveLength(200)
    expect(lines[0]).toBe('many/f204.txt')
    expect(lines[199]).toBe('many/f005.txt')
    expect(lines.at(-1)).toMatch(/Showing the 200 most recently modified of 205 matches/)
  })

  it('explains an empty result', async () => {
    aged('a.ts')
    const result = await box.run('glob', { pattern: '*.rs' })
    expect(result.isError).toBeUndefined()
    expect(result.content).toMatch(/No files match "\*\.rs"/)
  })

  it('fails clearly when path is missing or not a directory', async () => {
    aged('a.ts')
    const missing = await box.run('glob', { pattern: '*', path: 'nope' })
    expect(missing.isError).toBe(true)
    expect(missing.content).toMatch(/does not exist/)
    const file = await box.run('glob', { pattern: '*', path: 'a.ts' })
    expect(file.isError).toBe(true)
    expect(file.content).toMatch(/not a directory/)
  })

  it('rejects absolute and empty patterns', () => {
    expect(() => box.requests('glob', { pattern: '/etc/*' })).toThrow(/must be relative/)
    expect(() => box.requests('glob', { pattern: '' })).toThrow(/must not be empty/)
  })

  it('shows files that need asking only below a root a person approved', async () => {
    aged('src/a.ts')
    const tool = box.tools.find((candidate) => candidate.spec.name === 'glob')!
    // A remembered approval makes the root itself "allow" while the files below it still ask.
    const decide: ToolContext['decide'] = (request) =>
      request.kind !== 'exec' && request.path === box.project ? 'allow' : 'ask'
    const find = (approved: ToolContext['approved']) =>
      tool.execute(tool.parse({ pattern: '**/*.ts' }), { ...box.ctx(), decide, approved })

    const approved = await find([{ kind: 'read', tool: 'glob', path: box.project }])
    expect(approved.content).toBe('src/a.ts')

    const allowedByPolicy = await find([])
    expect(allowedByPolicy.content).not.toContain('src/a.ts')
    expect(allowedByPolicy.content).toContain('1 file was left out')
  })

  it('leaves out files below the root that need stricter approval than the root', async () => {
    aged('src/a.ts', 'src/private/key.ts', 'config/secrets.ts')
    const tool = box.tools.find((candidate) => candidate.spec.name === 'glob')!
    const result = await tool.execute(tool.parse({ pattern: '**/*.ts' }), {
      ...box.ctx(),
      decide: (request) =>
        request.kind === 'exec' || request.path.endsWith('secrets.ts')
          ? 'ask'
          : request.path.includes('/private/')
            ? 'deny'
            : 'allow',
    })
    expect(result.content.split('\n')[0]).toBe('src/a.ts')
    expect(result.content).not.toContain('key.ts')
    expect(result.content).not.toContain('secrets.ts')
    expect(result.content).toContain('2 files were left out')
  })
})
