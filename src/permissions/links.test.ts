import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isNetworkPath, pathKey } from '../core/paths.ts'
import type { PermissionRequest } from '../core/types.ts'
import { removeTempDir } from '../testing/temp.ts'
import { REMOTE_HOST, REMOTE_TARGET, tryLink, tryMapDrive } from '../testing/windows.ts'
import { createPermissionEngine } from './index.ts'
import { allPathForms, longForm, pathForms, physicalPath, resolveReal } from './paths.ts'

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

describe('a link to a share and the path helpers', () => {
  const platform = process.platform
  let root: string
  let link: string

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-perm-links-')))
    link = join(root, 'link')
    // The helpers decide by the host; a POSIX host is told it is Windows for these checks.
    Object.defineProperty(process, 'platform', { value: 'win32' })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
    removeTempDir(root)
  })

  it('names the share as where the path leads, and does not follow the link', (ctx) => {
    const refused = tryLink(REMOTE_TARGET, link, 'dir')
    if (refused !== undefined) return ctx.skip(refused)
    calls.length = 0
    for (const path of [link, join(link, 'a.txt'), join(link, 'missing', 'b.txt')]) {
      expect(isNetworkPath(resolveReal(path)), path).toBe(true)
      expect(isNetworkPath(physicalPath(path)), path).toBe(true)
      expect(pathForms(path).some((form) => isNetworkPath(form))).toBe(true)
      expect(allPathForms(path, root, root).some((form) => isNetworkPath(form))).toBe(true)
      expect(longForm(path)).toBe(path)
    }
    expect(calls.some(({ fn }) => fn === 'readlinkSync')).toBe(true)
    expect(followed(link)).toEqual([])
  })

  it('does the same for a link reached through another link', (ctx) => {
    const refused = tryLink(REMOTE_TARGET, link, 'dir') ?? tryLink(link, join(root, 'outer'), 'dir')
    if (refused !== undefined) return ctx.skip(refused)
    calls.length = 0
    const path = join(root, 'outer', 'a.txt')
    expect(isNetworkPath(resolveReal(path))).toBe(true)
    expect(allPathForms(path, root, root).some((form) => isNetworkPath(form))).toBe(true)
    expect(followed(link)).toEqual([])
    expect(followed(join(root, 'outer'))).toEqual([])
  })
})

describe.skipIf(process.platform !== 'win32')(
  'links, mapped drives and the engine on Windows',
  () => {
    let root: string
    let project: string
    let userHome: string

    beforeEach(() => {
      root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-perm-links-')))
      project = join(root, 'project')
      userHome = join(root, 'user')
      mkdirSync(join(project, '.git'), { recursive: true })
      mkdirSync(join(project, 'src'))
      mkdirSync(join(userHome, '.wanli'), { recursive: true })
    })

    afterEach(() => removeTempDir(root))

    const engine = (mode: 'default' | 'yolo', projectRoot = project) =>
      createPermissionEngine({
        config: { mode, rules: [{ action: 'allow', match: '**' }] },
        projectRoot,
        home: join(userHome, '.wanli'),
        rememberedRulesFile: join(userHome, '.wanli', 'projects', 'abc', 'permissions.yaml'),
        userHome,
      })

    it('denies a path through a link to a share in every mode, without following it', async (ctx) => {
      const link = join(project, 'src', 'vendor')
      const refused = tryLink(REMOTE_TARGET, link, 'dir')
      if (refused !== undefined) return ctx.skip(refused)
      for (const mode of ['default', 'yolo'] as const) {
        const subject = await engine(mode)
        for (const kind of ['read', 'write'] as const) {
          for (const path of [link, join(link, 'a.txt'), 'src\\VENDOR\\new\\b.txt']) {
            calls.length = 0
            const verdict = subject.evaluate({ kind, tool: kind, path })
            expect(verdict.decision, `${mode} ${kind} ${path}`).toBe('deny')
            expect(verdict.reason).toMatch(/leads to the network path/)
            expect(followed(link)).toEqual([])
          }
        }
      }
    })

    it('denies a file symlink to a share', async (ctx) => {
      const link = join(project, 'notes.txt')
      const refused = tryLink(`${REMOTE_TARGET}\\notes.txt`, link, 'file')
      if (refused !== undefined) return ctx.skip(refused)
      const subject = await engine('yolo')
      calls.length = 0
      expect(subject.evaluate({ kind: 'read', tool: 'read', path: link }).decision).toBe('deny')
      expect(followed(link)).toEqual([])
    })

    it('denies a share reached through a junction', async (ctx) => {
      mkdirSync(join(root, 'elsewhere'))
      const link = join(root, 'elsewhere', 'remote')
      const refused = tryLink(REMOTE_TARGET, link, 'dir')
      if (refused !== undefined) return ctx.skip(refused)
      symlinkSync(join(root, 'elsewhere'), join(project, 'junction'), 'junction')
      const subject = await engine('yolo')
      calls.length = 0
      const path = join(project, 'junction', 'remote', 'a.txt')
      expect(subject.evaluate({ kind: 'read', tool: 'read', path }).decision).toBe('deny')
      expect(followed(link)).toEqual([])
      expect(followed(join(project, 'junction', 'remote'))).toEqual([])
    })

    it('judges a command that names such a link without following it', async (ctx) => {
      const link = join(project, 'vendor')
      const refused = tryLink(REMOTE_TARGET, link, 'dir')
      if (refused !== undefined) return ctx.skip(refused)
      const exec = (command: string): PermissionRequest => ({
        kind: 'exec',
        tool: 'bash',
        command,
        cwd: project,
      })
      for (const mode of ['default', 'yolo'] as const) {
        const subject = await engine(mode)
        calls.length = 0
        subject.evaluate(exec('cat vendor/a.txt'))
        subject.evaluate(exec('cd vendor && cat a.txt > b.txt'))
        expect(followed(link)).toEqual([])
      }
    })

    it('still judges a local junction by where it points', async () => {
      mkdirSync(join(root, 'elsewhere', '.git'), { recursive: true })
      symlinkSync(join(root, 'elsewhere'), join(project, 'junction'), 'junction')
      const subject = await engine('yolo')
      const verdict = subject.evaluate({
        kind: 'write',
        tool: 'write',
        path: join(project, 'junction', '.git', 'config'),
      })
      expect(verdict.decision).toBe('deny')
    })

    it('treats a project on a mapped drive like one on a local drive', async (ctx) => {
      const drive = tryMapDrive(root)
      if (typeof drive === 'string') return ctx.skip(drive)
      try {
        const mapped = `${drive.root}project`
        writeFileSync(join(project, 'a.txt'), 'x')
        const subject = await engine('default', mapped)
        const read = subject.evaluate({ kind: 'read', tool: 'read', path: `${mapped}\\A.TXT` })
        expect(read.decision).toBe('allow')
        const floor = subject.evaluate({
          kind: 'write',
          tool: 'write',
          path: `${mapped}\\.GIT\\config`,
        })
        expect(floor.decision).toBe('deny')
      } finally {
        drive.unmap()
      }
    })
  },
)
