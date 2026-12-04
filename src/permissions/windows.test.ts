import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PermissionRule } from '../core/config.ts'
import type { PermissionRequest } from '../core/types.ts'
import { isBlockDevice, isCatastrophicTarget } from './floors.ts'
import { createPermissionEngine, type RuleBasedPermissionEngine } from './index.ts'
import { isUnder, withoutWindowsAliases } from './paths.ts'

describe('withoutWindowsAliases', () => {
  it('gives what the Win32 API would open', () => {
    expect(withoutWindowsAliases('C:\\p\\.git\\config::$DATA', 'win32')).toBe('C:\\p\\.git\\config')
    expect(withoutWindowsAliases('C:\\p\\.git.\\config. ', 'win32')).toBe('C:\\p\\.git\\config')
    expect(withoutWindowsAliases('C:/p/../.git /hooks/x', 'win32')).toBe('C:/p/../.git/hooks/x')
  })

  it('leaves POSIX paths alone', () => {
    expect(withoutWindowsAliases('/p/a:b/c. ', 'posix')).toBe('/p/a:b/c. ')
  })
})

/** The 8.3 name Windows gave `name` inside `dir`, when the volume creates them. */
function shortName(dir: string, name: string): string | undefined {
  const listing = execFileSync('cmd.exe', ['/d', '/c', 'dir', '/x', '/a', dir], {
    encoding: 'utf8',
  })
  for (const line of listing.split(/\r?\n/)) {
    if (!line.trimEnd().endsWith(` ${name}`)) continue
    return line.split(/\s+/).find((word) => /~\d/.test(word))
  }
  return undefined
}

describe.skipIf(process.platform !== 'win32')('on Windows', () => {
  let typed: string
  let root: string
  let userHome: string
  let home: string
  let project: string

  beforeEach(() => {
    typed = mkdtempSync(join(tmpdir(), 'wanli-perm-win-'))
    root = realpathSync.native(typed)
    userHome = join(root, 'user')
    home = join(userHome, '.wanli')
    project = join(root, 'Project')
    for (const dir of [home, join(userHome, '.ssh'), join(project, 'src')]) {
      mkdirSync(dir, { recursive: true })
    }
    mkdirSync(join(project, '.wanli'))
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(project, '.git', 'config'), '')
    writeFileSync(join(project, 'src', 'a.ts'), '')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  const engine = (
    rules: PermissionRule[] = [],
    writableRoots: string[] = [],
  ): Promise<RuleBasedPermissionEngine> =>
    createPermissionEngine({
      config: { mode: 'yolo', rules },
      projectRoot: project,
      home,
      rememberedRulesFile: join(home, 'projects', 'abc', 'permissions.yaml'),
      userHome,
      writableRoots,
    })
  const write = (path: string): PermissionRequest => ({ kind: 'write', tool: 'write', path })
  const read = (path: string): PermissionRequest => ({ kind: 'read', tool: 'read', path })

  it.each([
    ['.git\\config'],
    ['.GIT\\config'],
    ['.git/CONFIG'],
    ['.Git\\Hooks\\pre-commit'],
    ['src\\..\\.GIT\\config'],
    ['.WANLI\\config.yaml'],
  ])('keeps the floor for %s', async (path) => {
    expect((await engine()).evaluate(write(path))).toMatchObject({
      decision: 'deny',
      hardFloor: true,
    })
  })

  it('asks before a tool writes outside the project, however the path is spelled', async () => {
    const scratch = join(root, 'Scratch')
    mkdirSync(join(root, 'elsewhere'))
    mkdirSync(scratch)
    const subject = await engine([], [scratch.toLowerCase().replace(/\\/g, '/')])
    const inside = join(project, 'src', 'a.ts')
    for (const path of [
      inside,
      inside.toUpperCase(),
      inside.replace(/\\/g, '/'),
      `\\\\?\\${inside}`,
    ]) {
      expect(subject.evaluate(write(path)).decision, path).toBe('allow')
    }
    const granted = join(scratch, 'new', 'a.txt')
    for (const path of [granted, granted.toUpperCase(), granted.replace(/\\/g, '/')]) {
      expect(subject.evaluate(write(path)).decision, path).toBe('allow')
    }
    for (const path of [
      join(root, 'elsewhere', 'a.txt'),
      join(root, 'ELSEWHERE', 'a.txt'),
      join(project, '..', 'elsewhere', 'a.txt'),
      `${scratch}2\\a.txt`,
      // The same path on another drive, and the root of the project's own drive.
      `${project[0] === 'Q' ? 'R' : 'Q'}${join(project, 'src', 'a.ts').slice(1)}`,
      `${project.slice(0, 3)}a.txt`,
    ]) {
      expect(subject.evaluate(write(path)).decision, path).toBe('ask')
    }
  })

  it('keeps the floors for absolute spellings of a protected file', async () => {
    const subject = await engine()
    const config = join(project, '.git', 'config')
    for (const path of [
      config,
      config.toUpperCase(),
      config.toLowerCase(),
      config.replace(/\\/g, '/'),
      `\\\\?\\${config}`,
      join(userHome.toUpperCase(), '.SSH', 'id_ed25519'),
      join(home.toLowerCase(), 'config.yaml'),
    ]) {
      expect(subject.evaluate(write(path)), path).toMatchObject({
        decision: 'deny',
        hardFloor: true,
      })
    }
  })

  it('keeps the floor for the 8.3 name of .git', async (context) => {
    const short = shortName(project, '.git')
    if (short === undefined) return context.skip()
    const subject = await engine()
    for (const path of [`${short}\\config`, join(project, short, 'hooks', 'pre-commit')]) {
      expect(subject.evaluate(write(path)), path).toMatchObject({
        decision: 'deny',
        hardFloor: true,
      })
    }
  })

  it.each([
    ['.git\\config.'],
    ['.git\\config '],
    ['.git.\\config'],
    ['.git\\config::$DATA'],
    ['.git\\config:stream'],
    ['src\\a.ts::$DATA'],
    ['src\\NUL'],
    ['src\\con.txt'],
    ['COM1'],
    ['C:src\\a.ts'],
    ['\\\\.\\C:\\Windows\\win.ini'],
    ['\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\x'],
    ['\\\\.\\PhysicalDrive0'],
    ['src\\a\0.ts'],
  ])('refuses %j outright, in yolo mode too', async (path) => {
    const subject = await engine()
    expect(subject.evaluate(write(path)).decision).toBe('deny')
    expect(subject.evaluate(read(path)).decision).toBe('deny')
  })

  it('knows the project under every spelling of its root', async () => {
    const subject = await createPermissionEngine({
      config: { mode: 'default', rules: [] },
      projectRoot: project,
      home,
      rememberedRulesFile: join(home, 'projects', 'abc', 'permissions.yaml'),
      userHome,
    })
    const file = join(project, 'src', 'a.ts')
    for (const path of [
      file,
      file.toUpperCase(),
      file.toLowerCase().replace(/\\/g, '/'),
      // On hosted runners the temp directory is itself spelled with an 8.3 name.
      join(typed, 'Project', 'src', 'a.ts'),
    ]) {
      expect(subject.evaluate(read(path)).decision, path).toBe('allow')
    }
    expect(subject.evaluate(read(join(root, 'Project2', 'a.ts'))).decision).toBe('ask')
  })

  it('matches config rules whatever the case and separators', async () => {
    const subject = await engine([
      { action: 'deny', match: 'src/secret/**' },
      { action: 'deny', match: `${join(root, 'Vault')}\\**` },
    ])
    expect(subject.evaluate(read('SRC\\Secret\\key.txt')).decision).toBe('deny')
    expect(subject.evaluate(read(join(root.toLowerCase(), 'VAULT', 'k'))).decision).toBe('deny')
    expect(subject.evaluate(read(join(project, 'src', 'a.ts'))).decision).toBe('allow')
  })

  it('compares directories without regard to case or separator', () => {
    expect(isUnder('c:/users/ME/proj/a', 'C:\\Users\\me\\Proj')).toBe(true)
    expect(isUnder('C:\\Users\\me\\Project2', 'C:\\Users\\me\\Proj')).toBe(false)
  })

  it('treats drive roots, system directories and raw devices as catastrophic', () => {
    const invocation = { name: 'rm', args: [], cwd: project, userHome }
    for (const target of ['C:\\', 'c:/', 'C:\\Windows', 'c:/program files', userHome, root]) {
      expect(isCatastrophicTarget(target, invocation), target).toBe(true)
    }
    expect(isCatastrophicTarget(join(project, 'src'), invocation)).toBe(false)
    expect(isBlockDevice('\\\\.\\PhysicalDrive0')).toBe(true)
    expect(isBlockDevice('\\\\.\\C:')).toBe(true)
    expect(isBlockDevice('C:\\file')).toBe(false)
  })
})
