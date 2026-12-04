import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PermissionMode, PermissionRule } from '../core/config.ts'
import type { Decision, PermissionRequest } from '../core/types.ts'
import {
  createPermissionEngine,
  MODE_DEFAULTS,
  type MemoryDirs,
  type RuleBasedPermissionEngine,
} from './index.ts'

let root: string
let userHome: string
let home: string
let project: string
let rememberedFile: string
let dirs: MemoryDirs
let userIndex: string
let projectIndex: string
let projectTopic: string

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-perm-memory-')))
  userHome = join(root, 'user')
  home = join(userHome, '.wanli')
  project = join(root, 'project')
  const state = join(home, 'projects', 'abc')
  rememberedFile = join(state, 'permissions.yaml')
  dirs = { user: join(home, 'memory'), project: join(state, 'memory') }
  userIndex = join(dirs.user, 'MEMORY.md')
  projectIndex = join(dirs.project, 'MEMORY.md')
  projectTopic = join(dirs.project, 'topics', 'build.md')
  for (const dir of [project, dirs.user, join(dirs.project, 'topics')]) {
    mkdirSync(dir, { recursive: true })
  }
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function engine(
  mode: PermissionMode = 'default',
  rules: PermissionRule[] = [],
  memory: MemoryDirs | 'none' = dirs,
): Promise<RuleBasedPermissionEngine> {
  return createPermissionEngine({
    config: { mode, rules },
    projectRoot: project,
    home,
    rememberedRulesFile: rememberedFile,
    userHome,
    ...(memory !== 'none' ? { memory } : {}),
  })
}

const write = (path: string, tool = 'memory'): PermissionRequest => ({ kind: 'write', tool, path })
const read = (path: string, tool = 'memory'): PermissionRequest => ({ kind: 'read', tool, path })
const MODES: PermissionMode[] = ['default', 'accept-edits', 'read-only', 'yolo']
const symlinks = process.platform === 'win32' ? it.skip : it

describe('memory tool requests', () => {
  const table: [PermissionMode, Decision][] = [
    ['default', 'ask'],
    ['accept-edits', 'ask'],
    ['read-only', 'deny'],
    ['yolo', 'allow'],
  ]

  it.each(table)('a memory write in %s mode: %s', async (mode, decision) => {
    const permissions = await engine(mode)
    for (const path of [userIndex, projectIndex, projectTopic]) {
      const verdict = permissions.evaluate(write(path))
      expect(verdict.decision).toBe(decision)
      expect(verdict.hardFloor).toBeUndefined()
    }
    expect(MODE_DEFAULTS['memory-write'][mode]).toBe(decision)
  })

  it.each(MODES)('a memory read is allowed in %s mode', async (mode) => {
    const permissions = await engine(mode)
    expect(permissions.evaluate(read(userIndex)).decision).toBe('allow')
    expect(permissions.evaluate(read(projectTopic)).decision).toBe('allow')
  })

  it('keeps the harness-home floor for every other tool, in every mode', async () => {
    for (const mode of MODES) {
      const permissions = await engine(mode)
      for (const tool of ['write', 'edit', 'mcp__x__memory', 'Memory']) {
        for (const path of [userIndex, projectIndex, projectTopic]) {
          const verdict = permissions.evaluate(write(path, tool))
          expect(verdict.decision).toBe('deny')
          expect(verdict.hardFloor).toBe(true)
        }
      }
      // In a POSIX shell on Windows a path is written with `/`: a backslash there is an escape.
      const sh = (path: string): string => path.replace(/\\/g, '/')
      for (const command of [
        `echo x > ${sh(userIndex)}`,
        `rm ${sh(projectIndex)}`,
        `tee ${sh(projectTopic)}`,
      ]) {
        const verdict = permissions.evaluate({ kind: 'exec', tool: 'bash', command, cwd: project })
        expect(verdict.decision).toBe('deny')
        expect(verdict.hardFloor).toBe(true)
      }
    }
  })

  it('keeps the floor for the memory tool when the engine was not given the directories', async () => {
    const verdict = (await engine('yolo', [], 'none')).evaluate(write(userIndex))
    expect(verdict).toMatchObject({ decision: 'deny', hardFloor: true })
  })

  it('refuses anything that is not a memory file, even in yolo mode', async () => {
    const permissions = await engine('yolo')
    const refused = [
      join(home, 'config.yaml'),
      rememberedFile,
      join(home, 'AGENTS.md'),
      join(home, 'sessions', 'a.md'),
      join(dirs.user, 'notes.txt'),
      join(dirs.user, 'MEMORY.md.bak'),
      join(dirs.user, 'memory.md'),
      join(dirs.user, 'other.md'),
      join(dirs.user, 'topics', 'Bad_Name.md'),
      join(dirs.user, 'topics', 'a.txt'),
      join(dirs.user, 'topics', 'deep', 'a.md'),
      join(dirs.user, 'topics'),
      dirs.user,
      `${dirs.user}/topics/../../config.yaml`,
      `${dirs.user}/../config.yaml`,
      `${dirs.user}/topics/../MEMORY.md`,
      `${dirs.user}/./MEMORY.md`,
      `${dirs.project}/../permissions.yaml`,
      join(project, 'MEMORY.md'),
      join(root, 'MEMORY.md'),
      'MEMORY.md',
      '~/.wanli/memory/MEMORY.md',
      '',
    ]
    for (const path of refused) {
      for (const request of [write(path), read(path)]) {
        const verdict = permissions.evaluate(request)
        expect(verdict.decision, path).toBe('deny')
        expect(verdict.hardFloor, path).toBe(true)
      }
    }
  })

  symlinks('refuses a memory file that is a symbolic link', async () => {
    const target = join(home, 'config.yaml')
    writeFileSync(target, 'model: x\n')
    symlinkSync(target, userIndex)
    symlinkSync(join(project, 'new.md'), projectTopic)
    const permissions = await engine('yolo')
    for (const path of [userIndex, projectTopic]) {
      expect(permissions.evaluate(write(path))).toMatchObject({ decision: 'deny', hardFloor: true })
      expect(permissions.evaluate(read(path))).toMatchObject({ decision: 'deny', hardFloor: true })
    }
  })

  symlinks('refuses when the memory directory was replaced by a symbolic link', async () => {
    rmSync(dirs.user, { recursive: true })
    symlinkSync(project, dirs.user)
    rmSync(join(dirs.project, 'topics'), { recursive: true })
    symlinkSync(home, join(dirs.project, 'topics'))
    const permissions = await engine('yolo')
    for (const path of [userIndex, projectTopic]) {
      expect(permissions.evaluate(write(path))).toMatchObject({ decision: 'deny', hardFloor: true })
      expect(permissions.evaluate(read(path))).toMatchObject({ decision: 'deny', hardFloor: true })
    }
    // The part that is still a plain directory keeps working.
    expect(permissions.evaluate(write(projectIndex)).decision).toBe('allow')
  })

  it('refuses when the memory directory is a file', async () => {
    rmSync(dirs.user, { recursive: true })
    writeFileSync(dirs.user, '')
    const verdict = (await engine('yolo')).evaluate(write(userIndex))
    expect(verdict).toMatchObject({ decision: 'deny', hardFloor: true })
  })

  it('allows a file that does not exist yet in a directory that does not exist yet', async () => {
    rmSync(dirs.user, { recursive: true })
    expect((await engine()).evaluate(write(join(dirs.user, 'topics', 'new.md'))).decision).toBe(
      'ask',
    )
  })
})

describe('memory and config rules', () => {
  it('an allow rule that does not name the memory tool does not allow a memory write', async () => {
    const permissions = await engine('default', [
      { action: 'allow', match: '**' },
      { action: 'allow', kind: 'write', match: '**' },
      { action: 'allow', tool: 'write', match: '**/MEMORY.md' },
    ])
    expect(permissions.evaluate(write(userIndex)).decision).toBe('ask')
    expect(permissions.evaluate(write(projectIndex)).decision).toBe('ask')
  })

  it('an allow rule of the user that names the tool applies; one from the project file does not', async () => {
    const rule: PermissionRule = { action: 'allow', tool: 'memory', match: '**/memory/**' }
    expect((await engine('default', [rule])).evaluate(write(projectIndex)).decision).toBe('allow')
    const fromProject = await engine('default', [{ ...rule, fromProject: true }])
    expect(fromProject.evaluate(write(projectIndex)).decision).toBe('ask')
    expect(fromProject.evaluate(write(userIndex)).decision).toBe('ask')
  })

  it('no rule lifts the deny of read-only mode', async () => {
    const permissions = await engine('read-only', [
      { action: 'allow', tool: 'memory', match: '**' },
      { action: 'ask', tool: 'memory', match: '**' },
    ])
    expect(permissions.evaluate(write(projectIndex)).decision).toBe('deny')
    expect(permissions.evaluate(write(userIndex)).decision).toBe('deny')
  })

  it('a deny rule applies to memory reads and writes, in yolo mode too', async () => {
    const permissions = await engine('yolo', [{ action: 'deny', match: '**/memory/**' }])
    expect(permissions.evaluate(write(projectIndex)).decision).toBe('deny')
    expect(permissions.evaluate(read(userIndex)).decision).toBe('deny')
  })
})

describe('memory and remembered answers', () => {
  it('"always allow this project" covers that project memory file and never user memory', async () => {
    const permissions = await engine()
    await permissions.remember(write(projectIndex), 'allow', 'project')
    await permissions.remember(write(userIndex), 'allow', 'project')
    await permissions.remember(write(userIndex), 'allow', 'session')
    expect(permissions.evaluate(write(projectIndex))).toMatchObject({
      decision: 'allow',
      answered: true,
    })
    expect(permissions.evaluate(write(projectTopic)).decision).toBe('ask')
    expect(permissions.evaluate(write(userIndex)).decision).toBe('ask')

    const later = await engine()
    expect(later.evaluate(write(projectIndex)).decision).toBe('allow')
    expect(later.evaluate(write(userIndex)).decision).toBe('ask')
    expect(
      later.rememberedAnswers().some((answer) => 'path' in answer && answer.path === userIndex),
    ).toBe(false)
  })

  it('an answer for user memory written into the answers file by hand is not honoured', async () => {
    mkdirSync(join(home, 'projects', 'abc'), { recursive: true })
    const first = await engine()
    await first.remember(write(projectIndex), 'allow', 'project')
    const stored = readFileSync(rememberedFile, 'utf8')
    writeFileSync(rememberedFile, stored.replaceAll(projectIndex, userIndex))
    expect((await engine()).evaluate(write(userIndex)).decision).toBe('ask')
  })

  it('a remembered allow does not survive read-only mode', async () => {
    await (await engine()).remember(write(projectIndex), 'allow', 'project')
    expect((await engine('read-only')).evaluate(write(projectIndex)).decision).toBe('deny')
  })

  it('a remembered allow for a memory file does not let the write tool in', async () => {
    const permissions = await engine('yolo')
    await permissions.remember(write(projectIndex), 'allow', 'project')
    expect(permissions.evaluate(write(projectIndex, 'write'))).toMatchObject({
      decision: 'deny',
      hardFloor: true,
    })
  })

  it('a remembered deny applies to user memory', async () => {
    const permissions = await engine('yolo')
    await permissions.remember(write(userIndex), 'deny', 'session')
    expect(permissions.evaluate(write(userIndex)).decision).toBe('deny')
  })
})
