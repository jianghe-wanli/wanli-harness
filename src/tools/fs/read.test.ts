import { rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSandbox, type Sandbox } from './testkit.ts'

let box: Sandbox
beforeEach(() => {
  box = createSandbox()
})
afterEach(() => box.cleanup())

const numbered = (count: number): string =>
  Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n') + '\n'

describe('read', () => {
  it('returns every line prefixed with its line number', async () => {
    box.file('a.txt', 'alpha\nbeta\n\ngamma\n')
    const result = await box.run('read', { path: 'a.txt' })
    expect(result).toEqual({ content: '1\talpha\n2\tbeta\n3\t\n4\tgamma' })
  })

  it('reads a window with offset and limit and says how to continue', async () => {
    box.file('a.txt', numbered(10))
    const result = await box.run('read', { path: 'a.txt', offset: 4, limit: 3 })
    expect(result.content).toBe(
      '4\tline 4\n5\tline 5\n6\tline 6\n\n' +
        '[Showing lines 4-6 of 10. Call read with offset=7 to continue.]',
    )
  })

  it('does not add a note when the window reaches the end of the file', async () => {
    box.file('a.txt', numbered(5))
    const result = await box.run('read', { path: 'a.txt', offset: 4 })
    expect(result.content).toBe('4\tline 4\n5\tline 5')
  })

  it('stops at 2000 lines by default', async () => {
    box.file('big.txt', numbered(2500))
    const result = await box.run('read', { path: 'big.txt' })
    const lines = result.content.split('\n')
    expect(lines[1999]).toBe('2000\tline 2000')
    expect(result.content).not.toContain('line 2001')
    expect(result.content).toContain('Showing lines 1-2000 of 2500')
    expect(result.content).toContain('offset=2001')
  })

  it('truncates very long lines', async () => {
    box.file('long.txt', `${'x'.repeat(5000)}\nshort\n`)
    const result = await box.run('read', { path: 'long.txt' })
    const [first, second] = result.content.split('\n')
    expect(first!.length).toBeLessThan(2100)
    expect(first).toContain('line truncated, 5000 chars total')
    expect(second).toBe('2\tshort')
  })

  it('caps total output and points at the next offset', async () => {
    box.file('wide.txt', Array.from({ length: 100 }, () => 'y'.repeat(1500)).join('\n'))
    const result = await box.run('read', { path: 'wide.txt' })
    expect(result.content.length).toBeLessThan(31_000)
    const shown = /Showing lines 1-(\d+) of 100\. Call read with offset=(\d+)/.exec(result.content)
    expect(shown).not.toBeNull()
    expect(Number(shown![2])).toBe(Number(shown![1]) + 1)
  })

  it('hides the byte order mark and carriage returns', async () => {
    box.file('win.txt', '\uFEFFone\r\ntwo\r\n')
    const result = await box.run('read', { path: 'win.txt' })
    expect(result.content).toBe('1\tone\n2\ttwo')
  })

  it('reports an empty file without failing', async () => {
    box.file('empty.txt', '')
    const result = await box.run('read', { path: 'empty.txt' })
    expect(result.isError).toBeUndefined()
    expect(result.content).toContain('is empty')
  })

  it('refuses binary files', async () => {
    box.file('image.bin', Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]))
    const result = await box.run('read', { path: 'image.bin' })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/binary file/)
    expect(result.content).toMatch(/bash/)
  })

  it('refuses directories and suggests glob', async () => {
    box.file('dir/a.txt', 'a')
    const result = await box.run('read', { path: 'dir' })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/is a directory/)
    expect(result.content).toMatch(/glob/)
  })

  it('reports a missing file and suggests glob', async () => {
    const result = await box.run('read', { path: 'nope.txt' })
    expect(result.isError).toBe(true)
    expect(result.content).toBe('nope.txt does not exist. Use glob to find the right path.')
  })

  it('reports an offset past the end of the file', async () => {
    box.file('a.txt', numbered(3))
    const result = await box.run('read', { path: 'a.txt', offset: 9 })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/has 3 lines/)
  })

  it('rejects non-positive offset and limit', () => {
    expect(() => box.requests('read', { path: 'a', offset: 0 })).toThrow(/offset/)
    expect(() => box.requests('read', { path: 'a', limit: 0 })).toThrow(/limit/)
    expect(() => box.requests('read', { path: 'a', limit: 1.5 })).toThrow(/integer/)
  })

  it('flags files that are not valid UTF-8', async () => {
    box.file('latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]))
    const result = await box.run('read', { path: 'latin1.txt' })
    expect(result.isError).toBeUndefined()
    expect(result.content).toContain('not valid UTF-8')
  })

  it('refuses a path that leads somewhere else than when it was authorised', async () => {
    const secret = join(box.outside, 'secret.txt')
    writeFileSync(secret, 'S3CRET\n')
    box.file('real.txt', 'fine\n')
    const link = join(box.project, 'link.txt')
    symlinkSync(join(box.project, 'real.txt'), link)
    const tool = box.tools.find((candidate) => candidate.spec.name === 'read')!
    const args = tool.parse({ path: 'link.txt' })
    const granted = tool.permissions(args, box.ctx())

    rmSync(link)
    symlinkSync(secret, link)
    const swapped = await tool.execute(args, { ...box.ctx(), granted, decide: () => 'ask' })
    expect(swapped.isError).toBe(true)
    expect(swapped.content).toContain('different file')
    expect(swapped.content).not.toContain('S3CRET')

    // A new target the engine allows outright needs no second approval.
    const allowed = await tool.execute(args, { ...box.ctx(), granted, decide: () => 'allow' })
    expect(allowed.content).toContain('S3CRET')
  })
})
