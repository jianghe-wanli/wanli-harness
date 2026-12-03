import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PermissionRequest } from '../core/types.ts'
import { removeTempDir } from '../testing/temp.ts'
import { createPermissionEngine } from './index.ts'
import { allPathForms, longForm, pathForms, physicalPath, resolveReal } from './paths.ts'

// Every path handed to node:fs, so a test can show that a network path never got there.
const touched = vi.hoisted(() => [] as string[])

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const recording = <T>(fn: T): T => {
    if (typeof fn !== 'function') return fn
    const wrapped = (...args: unknown[]): unknown => {
      for (const arg of args) if (typeof arg === 'string') touched.push(arg)
      return (fn as (...all: unknown[]) => unknown)(...args)
    }
    for (const [key, value] of Object.entries(fn)) {
      Object.assign(wrapped, { [key]: recording(value) })
    }
    return wrapped as T
  }
  const mocked: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(actual)) {
    mocked[key] = key === 'default' || key === 'promises' ? value : recording(value)
  }
  return mocked
})

const REMOTE = [
  '\\\\attacker\\share\\x',
  '//attacker/share/x',
  '\\\\attacker@SSL\\DavWWWRoot\\x',
  '\\\\attacker@8080\\share\\x',
  '\\\\?\\UNC\\attacker\\share\\x',
  '\\\\.\\UNC\\attacker\\share\\x',
  '\\??\\UNC\\attacker\\share\\x',
  '\\\\10.0.0.5\\c$\\x',
]
const remoteTouches = (): string[] => touched.filter((path) => /attacker|10\.0\.0\.5/i.test(path))

describe('network paths and the path helpers', () => {
  const platform = process.platform

  beforeEach(() => {
    // The helpers decide by the host; a POSIX host is told it is Windows for these checks.
    Object.defineProperty(process, 'platform', { value: 'win32' })
    touched.length = 0
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
  })

  it('proves the recorder sees a file system call', () => {
    expect(resolveReal(platform === 'win32' ? 'C:\\attacker-local' : '/attacker-local')).toMatch(
      /attacker-local$/,
    )
    expect(remoteTouches().length).toBeGreaterThan(0)
  })

  it.each(REMOTE)('never asks the file system about %s', (path) => {
    expect(resolveReal(path)).toBe(path)
    expect(physicalPath(path)).toBe(path)
    expect(longForm(path)).toBe(path)
    expect(pathForms(path)).toEqual([path])
    expect(remoteTouches()).toEqual([])
  })
})

describe.skipIf(process.platform !== 'win32')('network paths and the engine on Windows', () => {
  let root: string
  let project: string
  let userHome: string

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-perm-unc-')))
    project = join(root, 'project')
    userHome = join(root, 'user')
    mkdirSync(join(project, '.git'), { recursive: true })
    mkdirSync(join(userHome, '.wanli'), { recursive: true })
  })

  afterEach(() => {
    removeTempDir(root)
  })

  const engine = (mode: 'default' | 'yolo') =>
    createPermissionEngine({
      config: { mode, rules: [{ action: 'allow', match: '**' }] },
      projectRoot: project,
      home: join(userHome, '.wanli'),
      rememberedRulesFile: join(userHome, '.wanli', 'projects', 'abc', 'permissions.yaml'),
      userHome,
    })
  const exec = (command: string, cwd = project): PermissionRequest => ({
    kind: 'exec',
    tool: 'bash',
    command,
    cwd,
  })

  it.each(REMOTE.flatMap((path) => (['read', 'write'] as const).map((kind) => ({ kind, path }))))(
    'denies $kind of $path in every mode without touching it',
    async ({ kind, path }) => {
      for (const mode of ['default', 'yolo'] as const) {
        const subject = await engine(mode)
        touched.length = 0
        const verdict = subject.evaluate({ kind, tool: kind, path })
        expect(verdict.decision).toBe('deny')
        expect(remoteTouches()).toEqual([])
      }
    },
  )

  it('tells the model what to do instead', async () => {
    const verdict = (await engine('yolo')).evaluate({
      kind: 'read',
      tool: 'read',
      path: '\\\\attacker\\share\\x',
    })
    expect(verdict.reason).toMatch(/network \(UNC\) path; copy the file into the project or map/)
  })

  it('forms no other spelling of a relative path below a network directory', () => {
    touched.length = 0
    expect(allPathForms('x\\y', userHome, '\\\\attacker\\share')).toEqual([
      '\\\\attacker\\share\\x\\y',
    ])
    expect(remoteTouches()).toEqual([])
  })

  it.each([
    ['cat //attacker/share/x'],
    ["cat '\\\\attacker\\share\\x'"],
    ['cat < //attacker/share/x'],
    ['echo hi > //attacker/share/x'],
    ['cd //attacker/share && cat x'],
    ['cp --target-directory=//attacker/share a.txt'],
    ["type '\\\\?\\UNC\\attacker\\share\\x'"],
    ["dir '\\\\attacker@SSL\\DavWWWRoot'"],
  ])('judges the command %s without touching the network path', async (command) => {
    for (const mode of ['default', 'yolo'] as const) {
      const subject = await engine(mode)
      touched.length = 0
      subject.evaluate(exec(command))
      expect(remoteTouches()).toEqual([])
    }
  })

  it('judges a command run from a network directory without touching it', async () => {
    const subject = await engine('default')
    touched.length = 0
    subject.evaluate(exec('ls', '\\\\attacker\\share'))
    subject.evaluate(exec('cat x && ls sub', '//attacker/share'))
    expect(remoteTouches()).toEqual([])
  })
})
