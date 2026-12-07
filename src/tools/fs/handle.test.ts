import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ToolContext, ToolResult } from '../../core/types.ts'
import { writeFileAtomic } from './atomic.ts'
import { accessMode, forceAccessMode, MovedError, readVerified, type AccessMode } from './handle.ts'
import { createSandbox, type Sandbox } from './testkit.ts'

const modes: AccessMode[] = process.platform === 'linux' ? ['anchored', 'checked'] : ['checked']
const posix = process.platform !== 'win32'

/** Puts a link to `to` where the directory `dir` was; a junction on Windows needs no privilege. */
function swapDirForLink(dir: string, to: string): void {
  renameSync(dir, `${dir}.moved`)
  symlinkSync(to, dir, 'junction')
}

describe.each(modes)('file access that is %s', (mode) => {
  let box: Sandbox
  beforeEach(() => {
    forceAccessMode(mode)
    // ripgrep opens files itself; the built-in search is what this covers.
    box = createSandbox({ rgPath: null })
    writeFileSync(join(box.outside, 'a.txt'), 'S3CRET\n')
  })
  afterEach(() => {
    forceAccessMode(undefined)
    box.cleanup()
  })

  /**
   * Runs a tool so that `swap` happens after the path was resolved and
   * checked and before the file is opened: the engine is asked in between.
   */
  async function raced(name: string, args: unknown, swap: () => void): Promise<ToolResult> {
    const tool = box.tools.find((candidate) => candidate.spec.name === name)!
    const parsed = tool.parse(args)
    tool.permissions(parsed, box.ctx())
    let swapped = false
    const ctx: ToolContext = {
      ...box.ctx(),
      granted: [],
      decide: () => {
        if (!swapped) swap()
        swapped = true
        return 'allow'
      },
    }
    const result = await tool.execute(parsed, ctx)
    expect(swapped).toBe(true)
    return result
  }

  const outsideFiles = (): string[] => readdirSync(box.outside, { recursive: true }).map(String)

  it('reads, writes and edits ordinary files', async () => {
    box.file('d/a.txt', 'one\n')
    expect((await box.run('read', { path: 'd/a.txt' })).content).toContain('one')
    expect(
      (await box.run('edit', { path: 'd/a.txt', old_string: 'one', new_string: 'two' })).isError,
    ).toBeUndefined()
    expect(readFileSync(join(box.project, 'd/a.txt'), 'utf8')).toBe('two\n')
    expect(
      (await box.run('write', { path: 'new/deep/b.txt', content: 'b\n' })).isError,
    ).toBeUndefined()
    expect(readFileSync(join(box.project, 'new/deep/b.txt'), 'utf8')).toBe('b\n')
    expect(readdirSync(join(box.project, 'new/deep'))).toEqual(['b.txt'])
  })

  it.runIf(posix)('keeps the permission bits of a file it replaces', async () => {
    const path = box.file('run.sh', 'echo\n')
    rmSync(path)
    writeFileSync(path, 'echo\n', { mode: 0o750 })
    await writeFileAtomic(path, Buffer.from('echo 2\n'))
    expect(statSync(path).mode & 0o777).toBe(0o750)
  })

  it('does not read through a directory that became a link', async () => {
    box.file('d/a.txt', 'fine\n')
    const result = await raced('read', { path: 'd/a.txt' }, () =>
      swapDirForLink(join(box.project, 'd'), box.outside),
    )
    expect(result.isError).toBe(true)
    expect(result.content).toContain('different file')
    expect(result.content).not.toContain('S3CRET')
  })

  it('does not read through a directory further up that became a link', async () => {
    box.file('d/a.txt', 'fine\n')
    mkdirSync(join(box.outside, 'd'))
    writeFileSync(join(box.outside, 'd/a.txt'), 'S3CRET\n')
    const top = join(box.base, 'elsewhere')
    const result = await raced('read', { path: 'd/a.txt' }, () => {
      renameSync(box.project, top)
      symlinkSync(box.outside, box.project, 'junction')
    })
    expect(result.isError).toBe(true)
    expect(result.content).not.toContain('S3CRET')
    rmSync(box.project)
    renameSync(top, box.project)
  })

  it.runIf(posix)('does not read a file that became a link', async () => {
    const path = box.file('a.txt', 'fine\n')
    const result = await raced('read', { path: 'a.txt' }, () => {
      rmSync(path)
      symlinkSync(join(box.outside, 'a.txt'), path)
    })
    expect(result.content).toContain('different file')
    expect(result.content).not.toContain('S3CRET')
  })

  it('does not search a file that became reachable through a link', async () => {
    box.file('d/a.txt', 'fine\n')
    const result = await raced('grep', { pattern: 'S3CRET|fine', path: 'd/a.txt' }, () =>
      swapDirForLink(join(box.project, 'd'), box.outside),
    )
    expect(result.content).not.toContain('S3CRET')
  })

  it('does not create a file through a directory that became a link', async () => {
    mkdirSync(join(box.project, 'd'))
    const result = await raced('write', { path: 'd/new.txt', content: 'x\n' }, () =>
      swapDirForLink(join(box.project, 'd'), box.outside),
    )
    expect(result.isError).toBe(true)
    expect(result.content).toContain('different file')
    expect(outsideFiles()).toEqual(['a.txt'])
  })

  it('does not create directories through a link that appeared', async () => {
    const result = await raced('write', { path: 'new/deep/b.txt', content: 'x\n' }, () =>
      symlinkSync(box.outside, join(box.project, 'new'), 'junction'),
    )
    expect(result.isError).toBe(true)
    expect(result.content).toContain('different file')
    expect(outsideFiles()).toEqual(['a.txt'])
  })

  it('does not edit through a directory that became a link', async () => {
    box.file('d/a.txt', 'S3CRET\n')
    await box.run('read', { path: 'd/a.txt' })
    const result = await raced(
      'edit',
      { path: 'd/a.txt', old_string: 'S3CRET', new_string: 'changed' },
      () => swapDirForLink(join(box.project, 'd'), box.outside),
    )
    expect(result.isError).toBe(true)
    expect(readFileSync(join(box.outside, 'a.txt'), 'utf8')).toBe('S3CRET\n')
    expect(outsideFiles()).toEqual(['a.txt'])
  })

  it.runIf(posix)('replaces a link that took the place of the file, not its target', async () => {
    const path = box.file('a.txt', 'old\n')
    rmSync(path)
    symlinkSync(join(box.outside, 'a.txt'), path)
    await expect(writeFileAtomic(path, Buffer.from('new\n'))).rejects.toBeInstanceOf(MovedError)
    expect(readFileSync(join(box.outside, 'a.txt'), 'utf8')).toBe('S3CRET\n')
    expect(readdirSync(box.project)).toEqual(['a.txt'])
  })

  it('reports a missing file and a file in the way of a directory as before', async () => {
    box.file('f', 'x')
    await expect(readVerified(join(box.project, 'nope/a'), 10)).rejects.toMatchObject({
      code: 'ENOENT',
    })
    // Windows has always said of a path through a file that it does not exist.
    await expect(readVerified(join(box.project, 'f/a'), 10)).rejects.toMatchObject({
      code: posix ? 'ENOTDIR' : 'ENOENT',
    })
    await expect(writeFileAtomic(join(box.project, 'f/a'), Buffer.from('x'))).rejects.toMatchObject(
      { code: 'ENOTDIR' },
    )
    expect(await readVerified(box.project, 10)).toEqual({ kind: 'directory' })
    expect(await readVerified(join(box.project, 'f'), 0)).toEqual({ kind: 'large', size: 1 })
  })
})

const FLIPPER = `
const { renameSync, rmSync } = require('node:fs')
const { workerData } = require('node:worker_threads')
const { dir, flag } = workerData
const stop = new Int32Array(flag)
// dir is the real directory and dir + '.link' a link to the outside one; they trade places.
// A write that finds no directory in between creates one; it is cleared away.
const put = (from) => {
  for (;;) {
    try {
      return renameSync(from, dir)
    } catch {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // Filled again meanwhile; the next round empties it.
      }
    }
  }
}
for (let real = true; Atomics.load(stop, 0) === 0; real = !real) {
  if (real) {
    renameSync(dir, dir + '.real')
    put(dir + '.link')
  } else {
    renameSync(dir, dir + '.link')
    put(dir + '.real')
  }
}
`

describe.runIf(process.platform === 'linux')('a link swapped in while tools run', () => {
  let box: Sandbox
  beforeEach(() => {
    forceAccessMode(undefined)
    box = createSandbox({ rgPath: null })
  })
  afterEach(() => box.cleanup())

  it('never lets a read, write or edit reach the other side of the link', async () => {
    expect(accessMode()).toBe('anchored')
    const dir = join(box.project, 'd')
    box.file('d/a.txt', 'fine\n')
    writeFileSync(join(box.outside, 'a.txt'), 'S3CRET\n')
    // The same content on both sides, so only where it is written tells them apart.
    box.file('d/e.txt', 'same\n')
    writeFileSync(join(box.outside, 'e.txt'), 'same\n')
    await box.run('read', { path: 'd/e.txt' })
    symlinkSync(box.outside, `${dir}.link`)

    const inProject = (path: string): boolean => path.startsWith(`${box.project}/`)
    const ctx: ToolContext = {
      ...box.ctx(),
      granted: [],
      decide: (request) => ('path' in request && inProject(request.path) ? 'allow' : 'deny'),
    }
    const run = async (name: string, args: unknown): Promise<ToolResult> => {
      const tool = box.tools.find((candidate) => candidate.spec.name === name)!
      try {
        return await tool.execute(tool.parse(args), ctx)
      } catch (error) {
        return { content: String(error), isError: true }
      }
    }

    const flag = new SharedArrayBuffer(4)
    const flipper = new Worker(FLIPPER, { eval: true, workerData: { dir, flag } })
    const flipped = new Promise((resolve) => flipper.once('exit', resolve))
    const leaked: string[] = []
    try {
      const until = Date.now() + 1500
      for (let round = 0; Date.now() < until; round += 1) {
        const results = await Promise.all([
          run('read', { path: 'd/a.txt' }),
          run('grep', { pattern: 'S3CRET', path: 'd/a.txt' }),
          run('write', { path: `d/new-${round % 8}.txt`, content: `round ${round}\n` }),
          run('write', { path: `d/sub-${round % 8}/deep/b.txt`, content: 'b\n' }),
          run('edit', { path: 'd/e.txt', old_string: 'same', new_string: `round ${round}` }),
        ])
        leaked.push(
          ...results.map((result) => result.content).filter((text) => text.includes('S3CRET\n')),
        )
      }
    } finally {
      Atomics.store(new Int32Array(flag), 0, 1)
      await flipped
    }

    expect(leaked).toEqual([])
    expect(readdirSync(box.outside).sort()).toEqual(['a.txt', 'e.txt'])
    expect(readFileSync(join(box.outside, 'a.txt'), 'utf8')).toBe('S3CRET\n')
    expect(readFileSync(join(box.outside, 'e.txt'), 'utf8')).toBe('same\n')
    const real = existsSync(`${dir}.real`) ? `${dir}.real` : dir
    expect(readFileSync(join(real, 'a.txt'), 'utf8')).toBe('fine\n')
  })
})
