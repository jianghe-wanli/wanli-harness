import {
  chmodSync,
  lstatSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { Decision } from '../../core/types.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSandbox, type Sandbox } from './testkit.ts'

let box: Sandbox
beforeEach(() => {
  box = createSandbox()
})
afterEach(() => box.cleanup())

const text = (relPath: string): string => readFileSync(join(box.project, relPath), 'utf8')

describe('write', () => {
  it('creates a file and its missing parent directories', async () => {
    const result = await box.run('write', { path: 'a/b/c.txt', content: 'hello\nworld\n' })
    expect(result).toEqual({ content: 'Created a/b/c.txt (2 lines).' })
    expect(text('a/b/c.txt')).toBe('hello\nworld\n')
  })

  it('refuses to overwrite a file that was not read in this session', async () => {
    box.file('a.txt', 'old')
    const result = await box.run('write', { path: 'a.txt', content: 'new' })
    expect(result.isError).toBe(true)
    expect(result.content).toBe(
      'a.txt has not been read in this session. Read it first, then write it.',
    )
    expect(text('a.txt')).toBe('old')
  })

  it('tells before running that an unread file is bound to be refused, unless permissions speak first', () => {
    box.file('a.txt', 'old')
    const tool = box.tools.find((candidate) => candidate.spec.name === 'write')!
    const args = tool.parse({ path: 'a.txt', content: 'new' })
    const deciding = (write: Decision, read: Decision) => ({
      ...box.ctx(),
      decide: (request: { kind: string }) => (request.kind === 'read' ? read : write),
    })
    const refusal = 'a.txt has not been read in this session. Read it first, then write it.'

    expect(tool.refusal?.(args, deciding('allow', 'allow'))).toBe(refusal)
    expect(tool.refusal?.(args, deciding('ask', 'allow'))).toBe(refusal)
    // A denial is reported first, and nothing is said of a file the session may not read.
    expect(tool.refusal?.(args, deciding('allow', 'ask'))).toBeUndefined()
    expect(tool.refusal?.(args, deciding('allow', 'deny'))).toBeUndefined()
    expect(tool.refusal?.(args, deciding('deny', 'allow'))).toBeUndefined()
    expect(tool.refusal?.(args, deciding('ask', 'ask'))).toBeUndefined()

    const fresh = tool.parse({ path: 'missing.txt', content: 'new' })
    expect(tool.refusal?.(fresh, deciding('allow', 'allow'))).toBeUndefined()
  })

  it('does not ask a person about an overwrite that the unread file is bound to refuse', async () => {
    box.file('a.txt', 'old')
    const tool = box.tools.find((candidate) => candidate.spec.name === 'write')!
    const args = tool.parse({ path: 'a.txt', content: 'new' })
    const asking = {
      ...box.ctx(),
      decide: (request: { kind: string }) =>
        (request.kind === 'read' ? 'allow' : 'ask') as Decision,
    }
    const granted = tool.permissions(args, asking)
    expect(granted).toEqual([])
    const result = await tool.execute(args, { ...asking, granted })
    expect(result.content).toBe(
      'a.txt has not been read in this session. Read it first, then write it.',
    )
    expect(text('a.txt')).toBe('old')
    expect(tool.permissions(tool.parse({ path: 'new.txt', content: 'x' }), asking)).toHaveLength(1)
  })

  it('overwrites a file after it was read', async () => {
    box.file('a.txt', 'one\ntwo\n')
    await box.run('read', { path: 'a.txt' })
    const result = await box.run('write', { path: 'a.txt', content: 'one\n2\n3\n' })
    expect(result).toEqual({ content: 'Updated a.txt (3 lines; +2 -1).' })
    expect(text('a.txt')).toBe('one\n2\n3\n')
  })

  it('refuses to overwrite a file changed on disk after it was read', async () => {
    const path = box.file('a.txt', 'old')
    await box.run('read', { path: 'a.txt' })
    writeFileSync(path, 'changed by someone else')
    const result = await box.run('write', { path: 'a.txt', content: 'new' })
    expect(result.isError).toBe(true)
    expect(result.content).toBe(
      'a.txt changed on disk since you last read it. Read it again, then write it.',
    )
    expect(text('a.txt')).toBe('changed by someone else')

    await box.run('read', { path: 'a.txt' })
    expect((await box.run('write', { path: 'a.txt', content: 'new' })).isError).toBeUndefined()
  })

  it('does not treat a changed timestamp with the same content as stale', async () => {
    const path = box.file('a.txt', 'old')
    await box.run('read', { path: 'a.txt' })
    utimesSync(path, new Date(), new Date(Date.now() + 60_000))
    expect((await box.run('write', { path: 'a.txt', content: 'new' })).isError).toBeUndefined()
  })

  it('lets a session keep writing a file it wrote itself', async () => {
    await box.run('write', { path: 'a.txt', content: 'v1' })
    const result = await box.run('write', { path: 'a.txt', content: 'v2' })
    expect(result.isError).toBeUndefined()
    expect(text('a.txt')).toBe('v2')
  })

  it('tracks reads separately per session', async () => {
    box.file('a.txt', 'old')
    await box.run('read', { path: 'a.txt' }, 'session-a')
    const other = await box.run('write', { path: 'a.txt', content: 'new' }, 'session-b')
    expect(other.isError).toBe(true)
    const same = await box.run('write', { path: 'a.txt', content: 'new' }, 'session-a')
    expect(same.isError).toBeUndefined()
  })

  it('counts a read through a symlink as a read of the target', async () => {
    box.file('real.txt', 'old')
    symlinkSync('real.txt', join(box.project, 'alias.txt'))
    await box.run('read', { path: 'alias.txt' })
    const result = await box.run('write', { path: 'real.txt', content: 'new' })
    expect(result.isError).toBeUndefined()
  })

  it.skipIf(process.platform === 'win32')(
    'keeps the permission bits of the file it replaces',
    async () => {
      const path = box.file('run.sh', '#!/bin/sh\n')
      chmodSync(path, 0o754)
      await box.run('read', { path: 'run.sh' })
      await box.run('write', { path: 'run.sh', content: '#!/bin/sh\necho hi\n' })
      expect(statSync(path).mode & 0o777).toBe(0o754)
    },
  )

  it('keeps CRLF line endings and the byte order mark', async () => {
    const path = box.file('win.txt', '\uFEFFone\r\ntwo\r\n')
    await box.run('read', { path: 'win.txt' })
    await box.run('write', { path: 'win.txt', content: 'one\ntwo\nthree\n' })
    expect(readFileSync(path)).toEqual(Buffer.from('\uFEFFone\r\ntwo\r\nthree\r\n', 'utf8'))
  })

  it('does not add CRLF or a byte order mark to files that had none', async () => {
    const path = box.file('unix.txt', 'one\n')
    await box.run('read', { path: 'unix.txt' })
    await box.run('write', { path: 'unix.txt', content: 'one\ntwo\n' })
    expect(readFileSync(path)).toEqual(Buffer.from('one\ntwo\n'))
  })

  it('replaces the target of a symlink and leaves the link in place', async () => {
    box.file('real.txt', 'old')
    const link = join(box.project, 'alias.txt')
    symlinkSync('real.txt', link)
    await box.run('read', { path: 'alias.txt' })
    await box.run('write', { path: 'alias.txt', content: 'new' })
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(text('real.txt')).toBe('new')
  })

  it('leaves no temporary files behind', async () => {
    await box.run('write', { path: 'd/a.txt', content: 'v1' })
    await box.run('write', { path: 'd/a.txt', content: 'v2' })
    expect(readdirSync(join(box.project, 'd'))).toEqual(['a.txt'])
  })

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'leaves the original intact when the directory cannot be written',
    async () => {
      const path = box.file('locked/a.txt', 'old')
      await box.run('read', { path: 'locked/a.txt' })
      chmodSync(join(box.project, 'locked'), 0o555)
      try {
        const result = await box.run('write', { path: 'locked/a.txt', content: 'new' })
        expect(result.isError).toBe(true)
        expect(result.content).toMatch(/No permission/)
        expect(readFileSync(path, 'utf8')).toBe('old')
        expect(readdirSync(join(box.project, 'locked'))).toEqual(['a.txt'])
      } finally {
        chmodSync(join(box.project, 'locked'), 0o755)
      }
    },
  )

  it('refuses to write over a directory or below a file', async () => {
    box.file('dir/a.txt', 'a')
    const overDir = await box.run('write', { path: 'dir', content: 'x' })
    expect(overDir.isError).toBe(true)
    expect(overDir.content).toMatch(/is a directory/)
    const belowFile = await box.run('write', { path: 'dir/a.txt/b.txt', content: 'x' })
    expect(belowFile.isError).toBe(true)
    expect(belowFile.content).toMatch(/is a file, not a directory/)
  })

  it('reports when the content is already identical', async () => {
    box.file('a.txt', 'same\n')
    await box.run('read', { path: 'a.txt' })
    const result = await box.run('write', { path: 'a.txt', content: 'same\n' })
    expect(result.content).toMatch(/nothing written/)
  })

  it('keeps a byte order mark supplied for a new file', async () => {
    await box.run('write', { path: 'bom.txt', content: '\uFEFFhi\n' })
    expect([...readFileSync(join(box.project, 'bom.txt')).subarray(0, 3)]).toEqual([
      0xef, 0xbb, 0xbf,
    ])
  })

  it('reports success for a change of very many lines', async () => {
    const big = Array.from({ length: 150_000 }, (_, i) => `line ${i}`).join('\n')
    box.file('big.txt', 'old\n')
    await box.run('read', { path: 'big.txt' })
    const result = await box.run('write', { path: 'big.txt', content: big })
    expect(result.isError).toBeUndefined()
  })

  it('does not let two concurrent writes both pass the freshness check', async () => {
    box.file('a.txt', 'start\n')
    await box.run('read', { path: 'a.txt' }, 's1')
    await box.run('read', { path: 'a.txt' }, 's2')
    const results = await Promise.all([
      box.run('write', { path: 'a.txt', content: 'one\n' }, 's1'),
      box.run('write', { path: 'a.txt', content: 'two\n' }, 's2'),
    ])
    expect(results.filter((result) => result.isError === true)).toHaveLength(1)
    expect(readFileSync(join(box.project, 'a.txt'), 'utf8')).toBe('one\n')
  })

  it('still requires a read after a read that failed past the end of the file', async () => {
    box.file('a.txt', 'one\n')
    expect((await box.run('read', { path: 'a.txt', offset: 9 })).isError).toBe(true)
    const result = await box.run('write', { path: 'a.txt', content: 'x\n' })
    expect(result.isError).toBe(true)
  })

  describe('permission preview', () => {
    it('does not include content the session has not read', () => {
      box.file('a.txt', 'secret\n')
      const [request] = box.requests('write', { path: 'a.txt', content: 'x\n' })
      expect(request).toMatchObject({ kind: 'write', tool: 'write' })
      expect(JSON.stringify(request)).not.toContain('secret')
    })

    it('says so when only the final newline changes', async () => {
      box.file('a.txt', 'one\ntwo')
      await box.run('read', { path: 'a.txt' })
      const [request] = box.requests('write', { path: 'a.txt', content: 'one\ntwo\n' })
      expect(request).toHaveProperty(
        'preview',
        'No line of a.txt changes, but a final newline is added.',
      )
    })

    it('is a unified diff against the current content', async () => {
      box.file('a.txt', 'one\ntwo\nthree\n')
      await box.run('read', { path: 'a.txt' })
      const [request] = box.requests('write', { path: 'a.txt', content: 'one\n2\nthree\n' })
      expect(request).toMatchObject({ kind: 'write', tool: 'write' })
      expect(request).toHaveProperty(
        'preview',
        '--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+2\n three',
      )
    })

    it('shows a new file as added lines', () => {
      const [request] = box.requests('write', { path: 'new.txt', content: 'a\nb\n' })
      expect(request).toHaveProperty(
        'preview',
        '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+a\n+b',
      )
    })

    it('is truncated for large changes', () => {
      const content = Array.from({ length: 500 }, (_, index) => `line ${index}`).join('\n')
      const [request] = box.requests('write', { path: 'new.txt', content })
      const preview = (request as { preview: string }).preview
      expect(preview.split('\n').length).toBeLessThanOrEqual(81)
      expect(preview).toMatch(/more diff lines/)
    })

    it('does not modify anything', () => {
      box.requests('write', { path: 'deep/new.txt', content: 'x' })
      expect(readdirSync(box.project)).toEqual([])
    })
  })
})
