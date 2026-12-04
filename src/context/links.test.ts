import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { removeTempDir } from '../testing/temp.ts'
import { REMOTE_TARGET, tryLink } from '../testing/windows.ts'
import { readCapped } from './files.ts'

describe('a context file that links to a share, by Windows rules', () => {
  const platform = process.platform
  let root: string

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-context-links-')))
    Object.defineProperty(process, 'platform', { value: 'win32' })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
    removeTempDir(root)
  })

  it('is skipped with a warning and not opened', async (ctx) => {
    const link = join(root, 'AGENTS.md')
    const refused = tryLink(`${REMOTE_TARGET}\\AGENTS.md`, link, 'file')
    if (refused !== undefined) return ctx.skip(refused)
    const outcome = await readCapped(link, 1000, root)
    expect(outcome).toMatchObject({ kind: 'skipped' })
    expect(JSON.stringify(outcome)).toMatch(/network path/)
  })

  it('reads a plain file as before', async () => {
    writeFileSync(join(root, 'AGENTS.md'), 'rules')
    expect(await readCapped(join(root, 'AGENTS.md'), 1000, root)).toMatchObject({
      kind: 'file',
      file: { content: 'rules' },
    })
  })
})
