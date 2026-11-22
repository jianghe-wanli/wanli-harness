import type { ToolContext } from '../../core/types.ts'
import { spawnSync } from 'node:child_process'
import { chmodSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSandbox, type Sandbox } from './testkit.ts'

const hasRg = spawnSync('rg', ['--version']).status === 0

const engines = [
  { engine: 'ripgrep', rgPath: 'rg', available: hasRg },
  { engine: 'built-in search', rgPath: null, available: true },
  { engine: 'fallback when rg is missing', rgPath: '/nonexistent/bin/rg', available: true },
]

describe.each(engines)('grep with $engine', ({ rgPath, available }) => {
  let box: Sandbox
  beforeEach(() => {
    box = createSandbox({ rgPath })
    box.file('src/a.ts', 'const alpha = 1\nconst beta = 2\nexport { alpha }\n')
    box.file('src/b.ts', 'import { alpha } from "./a"\nconsole.log(Alpha)\n')
    box.file('docs/readme.md', 'About alpha.\nNothing else.\n')
  })
  afterEach(() => box.cleanup())

  it.skipIf(!available)(
    'leaves out files below the root that need stricter approval than the root',
    async () => {
      box.file('config/secrets.ts', 'TOKEN=alpha-secret\n')
      box.file('src/private/key.ts', 'const alpha = "denied"\n')
      const tool = box.tools.find((candidate) => candidate.spec.name === 'grep')!
      const search = (
        decide: ToolContext['decide'],
        args: Record<string, unknown>,
        approved: ToolContext['approved'] = [],
      ) => tool.execute(tool.parse(args), { ...box.ctx(), decide, approved })
      const strict: ToolContext['decide'] = (request) =>
        request.kind === 'exec' || request.path.endsWith('secrets.ts')
          ? 'ask'
          : request.path.includes('/private/')
            ? 'deny'
            : 'allow'

      const result = await search(strict, { pattern: 'alpha', glob: '**/*.ts' })
      expect(result.content).toContain('src/a.ts')
      expect(result.content).not.toContain('alpha-secret')
      expect(result.content).not.toContain('denied')
      expect(result.content).toContain('2 files were left out')

      // A person approved the search of this root: files that need asking show, denied ones do not.
      const asking: ToolContext['decide'] = (request) =>
        request.kind !== 'exec' && request.path.includes('/private/') ? 'deny' : 'ask'
      const approvedRoot = await search(asking, { pattern: 'alpha', glob: '**/*.ts' }, [
        { kind: 'read', tool: 'grep', path: box.project },
      ])
      expect(approvedRoot.content).toContain('alpha-secret')
      expect(approvedRoot.content).not.toContain('denied')
      expect(approvedRoot.content).toContain('1 file was left out')

      // Nobody was asked about the root, so a verdict of "ask" for every file below it shows nothing.
      const unapproved = await search(asking, { pattern: 'alpha', glob: '**/*.ts' })
      expect(unapproved.content).not.toContain('alpha')
      expect(unapproved.content).toContain('files were left out')

      // Naming the file itself goes through its own permission request, so nothing is filtered.
      const direct = await search(strict, { pattern: 'alpha', path: 'config/secrets.ts' })
      expect(direct.content).toContain('alpha-secret')
    },
  )

  const grep = async (args: Record<string, unknown>): Promise<string> => {
    const result = await box.run('grep', args)
    expect(result.isError).toBeUndefined()
    return result.content
  }

  it.runIf(available)('prints path, line number and text for each matching line', async () => {
    expect(await grep({ pattern: 'alpha' })).toBe(
      [
        'docs/readme.md:1:About alpha.',
        'src/a.ts:1:const alpha = 1',
        'src/a.ts:3:export { alpha }',
        'src/b.ts:1:import { alpha } from "./a"',
      ].join('\n'),
    )
  })

  it.runIf(available)('treats the pattern as a regular expression', async () => {
    expect(await grep({ pattern: '^const \\w+ = \\d$', path: 'src' })).toBe(
      'src/a.ts:1:const alpha = 1\nsrc/a.ts:2:const beta = 2',
    )
  })

  it.runIf(available)('lists only file names in files_with_matches mode', async () => {
    expect(await grep({ pattern: 'alpha', output_mode: 'files_with_matches' })).toBe(
      'docs/readme.md\nsrc/a.ts\nsrc/b.ts',
    )
  })

  it.runIf(available)('counts matching lines per file in count mode', async () => {
    expect(await grep({ pattern: 'alpha', output_mode: 'count' })).toBe(
      'docs/readme.md:1\nsrc/a.ts:2\nsrc/b.ts:1',
    )
  })

  it.runIf(available)('ignores case on request', async () => {
    expect(await grep({ pattern: 'ALPHA', path: 'src/b.ts' })).toBe('No matches found.')
    expect(await grep({ pattern: 'ALPHA', path: 'src/b.ts', case_insensitive: true })).toBe(
      'src/b.ts:1:import { alpha } from "./a"\nsrc/b.ts:2:console.log(Alpha)',
    )
  })

  it.runIf(available)('shows context lines around matches', async () => {
    box.file('ctx.txt', 'l1\nl2\nHIT\nl4\nl5\nl6\nl7\nl8\nHIT\nl10\n')
    expect(await grep({ pattern: 'HIT', path: 'ctx.txt', context: 1 })).toBe(
      [
        'ctx.txt-2-l2',
        'ctx.txt:3:HIT',
        'ctx.txt-4-l4',
        '--',
        'ctx.txt-8-l8',
        'ctx.txt:9:HIT',
        'ctx.txt-10-l10',
      ].join('\n'),
    )
  })

  it.runIf(available)('merges overlapping context', async () => {
    box.file('ctx.txt', 'a\nHIT\nb\nHIT\nc\n')
    expect(await grep({ pattern: 'HIT', path: 'ctx.txt', context: 2 })).toBe(
      'ctx.txt-1-a\nctx.txt:2:HIT\nctx.txt-3-b\nctx.txt:4:HIT\nctx.txt-5-c',
    )
  })

  it.runIf(available)('restricts the search with a glob', async () => {
    expect(await grep({ pattern: 'alpha', glob: '*.md' })).toBe('docs/readme.md:1:About alpha.')
    expect(await grep({ pattern: 'alpha', glob: 'src/**/*.ts', output_mode: 'count' })).toBe(
      'src/a.ts:2\nsrc/b.ts:1',
    )
  })

  it.runIf(available)('searches a single file', async () => {
    expect(await grep({ pattern: 'beta', path: 'src/a.ts' })).toBe('src/a.ts:2:const beta = 2')
  })

  it.runIf(available)('honours .gitignore, including nested files and negation', async () => {
    box.file('.gitignore', 'dist/\n*.log\n!keep.log\n')
    box.file('dist/bundle.js', 'alpha\n')
    box.file('debug.log', 'alpha\n')
    box.file('keep.log', 'alpha\n')
    box.file('pkg/.gitignore', '/generated\n')
    box.file('pkg/generated/x.ts', 'alpha\n')
    box.file('pkg/src/y.ts', 'alpha\n')
    expect(await grep({ pattern: '^alpha$', output_mode: 'files_with_matches' })).toBe(
      'keep.log\npkg/src/y.ts',
    )
    expect(await grep({ pattern: '^alpha$', path: 'pkg', output_mode: 'files_with_matches' })).toBe(
      'pkg/src/y.ts',
    )
  })

  it.runIf(available)('skips hidden files, .git, binary files and symlinks', async () => {
    box.file('.env', 'SECRET=needle\n')
    box.file('.git/HEAD', 'needle\n')
    box.file('data.bin', Buffer.from('needle\0\0binary'))
    box.file('plain.txt', 'needle\n')
    writeFileSync(join(box.outside, 'secret.txt'), 'needle\n')
    symlinkSync(join(box.outside, 'secret.txt'), join(box.project, 'link.txt'))
    symlinkSync(box.outside, join(box.project, 'linkdir'))
    expect(await grep({ pattern: 'needle' })).toBe('plain.txt:1:needle')
  })

  it.runIf(available)('stops at the limit and says how to get more', async () => {
    box.file('many.txt', Array.from({ length: 30 }, (_, i) => `hit ${i + 1}`).join('\n'))
    const content = await grep({ pattern: 'hit', path: 'many.txt', limit: 5 })
    const lines = content.split('\n')
    expect(lines.slice(0, 5)).toEqual([1, 2, 3, 4, 5].map((n) => `many.txt:${n}:hit ${n}`))
    expect(lines).toHaveLength(7)
    expect(lines[6]).toBe(
      '[Stopped at 5 matching lines; more results exist. ' +
        'Narrow the pattern, path or glob, or raise limit (max 1000).]',
    )
  })

  it.runIf(available)('does not report truncation when results fit exactly', async () => {
    box.file('many.txt', 'hit 1\nhit 2\n')
    expect(await grep({ pattern: 'hit', path: 'many.txt', limit: 2 })).not.toContain('Stopped')
  })

  it.runIf(available)('limits the number of files in the other modes', async () => {
    const content = await grep({ pattern: 'alpha', output_mode: 'files_with_matches', limit: 2 })
    expect(content.split('\n').slice(0, 2)).toEqual(['docs/readme.md', 'src/a.ts'])
    expect(content).toContain('Stopped at 2 files')
  })

  it.runIf(available)('truncates very long matching lines', async () => {
    box.file('min.js', `var x="${'a'.repeat(5000)}needle"\n`)
    const content = await grep({ pattern: 'needle', path: 'min.js' })
    expect(content.length).toBeLessThan(500)
    expect(content).toContain('line truncated')
  })

  it.runIf(available)('says when nothing matches', async () => {
    expect(await grep({ pattern: 'no-such-text' })).toBe('No matches found.')
  })

  it.runIf(available)('reports an invalid regular expression as an error', async () => {
    const result = await box.run('grep', { pattern: 'foo(' })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/^grep failed: /)
    expect(result.content).toMatch(/escape characters/)
  })

  it.runIf(available)('reports a missing path', async () => {
    const result = await box.run('grep', { pattern: 'x', path: 'nope' })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/nope does not exist/)
  })
})

describe.skipIf(process.getuid?.() === 0)('grep on an unreadable file', () => {
  it.each(engines.filter((engine) => engine.available))(
    'is an error with $engine',
    async ({ rgPath }) => {
      const box = createSandbox({ rgPath })
      try {
        chmodSync(box.file('locked.txt', 'alpha\n'), 0o000)
        const result = await box.run('grep', { pattern: 'alpha', path: 'locked.txt' })
        expect(result.isError).toBe(true)
        expect(result.content).toContain('locked.txt')
      } finally {
        box.cleanup()
      }
    },
  )
})

describe('grep arguments', () => {
  let box: Sandbox
  beforeEach(() => {
    box = createSandbox()
  })
  afterEach(() => box.cleanup())

  it('rejects unknown modes and out-of-range numbers', () => {
    expect(() => box.requests('grep', { pattern: 'x', output_mode: 'json' })).toThrow(/output_mode/)
    expect(() => box.requests('grep', { pattern: 'x', context: -1 })).toThrow(/context/)
    expect(() => box.requests('grep', { pattern: 'x', limit: 0 })).toThrow(/limit/)
    expect(() => box.requests('grep', { pattern: 'x', limit: 5000 })).toThrow(/limit/)
    expect(() => box.requests('grep', { pattern: '' })).toThrow(/must not be empty/)
    expect(() => box.requests('grep', { pattern: 'x', case_insensitive: 'yes' })).toThrow(/boolean/)
  })

  it('asks to read the directory it searches, the cwd by default', () => {
    expect(box.requests('grep', { pattern: 'x' })).toEqual([
      { kind: 'read', tool: 'grep', path: box.project },
    ])
  })
})
