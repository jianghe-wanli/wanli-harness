import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { SandboxConfig } from '../../core/config.ts'
import { createBubblewrapBackend } from './backend.ts'
import { createBashTool, sandboxStatus, type BashToolOptions } from './index.ts'
import { HIDDEN_HOME_PATHS } from './sandbox.ts'
import { baseOptions, removeTempDirs, run, tempDir } from './testing.ts'
import { backendStatus, bashTool } from './tool.ts'

afterAll(removeTempDirs)

const workspaceWrite: SandboxConfig = {
  mode: 'workspace-write',
  network: false,
  writableRoots: [],
  readableRoots: [],
  allowedDomains: [],
}

const status = await sandboxStatus(baseOptions(tempDir(), { sandbox: workspaceWrite }))
// The Seatbelt backend of macOS has its own tests, in seatbelt.test.ts.
const probe = { ...status, active: status.active && status.backend === 'bubblewrap' }
removeTempDirs()

/** Outside the project and outside /tmp, which the sandbox replaces with a private one. */
function outsideDir(): string {
  const nodeModules = join(process.cwd(), 'node_modules')
  return tempDir('.hidden-', existsSync(nodeModules) ? nodeModules : process.cwd())
}

/** A stand-in for a user's home: one secret in every hidden place, and files that are not secret. */
function fakeUserHome(): string {
  const home = outsideDir()
  for (const name of HIDDEN_HOME_PATHS) {
    if (name === '.netrc' || name === '.npmrc') {
      writeFileSync(join(home, name), `secret-of-${name}\n`)
    } else {
      mkdirSync(join(home, name), { recursive: true })
      writeFileSync(join(home, name, 'token'), `secret-of-${name}\n`)
    }
  }
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Visible\n')
  mkdirSync(join(home, 'code'))
  writeFileSync(join(home, 'code', 'notes.txt'), 'plain-notes\n')
  return home
}

describe.skipIf(!probe.active)('credentials in the home directory', () => {
  const secrets = HIDDEN_HOME_PATHS.map((name) =>
    name === '.netrc' || name === '.npmrc' ? name : `${name}/token`,
  )
  const readAll = (home: string): string =>
    secrets.map((name) => `cat '${join(home, name)}' 2>&1`).join('; ') +
    `; cat '${join(home, '.gitconfig')}' '${join(home, 'code', 'notes.txt')}'; true`

  it.each(['workspace-write', 'read-only'] as const)(
    'are hidden in %s mode while the rest of the home stays readable',
    async (mode) => {
      const root = tempDir()
      const userHome = fakeUserHome()
      const options = baseOptions(root, { sandbox: { ...workspaceWrite, mode }, userHome })
      expect(await sandboxStatus(options)).toEqual({ active: true, backend: 'bubblewrap' })
      const result = await run(createBashTool(options), root, { command: readAll(userHome) })
      expect(result.content).not.toContain('secret-of-')
      expect(result.content).toContain('name = Visible')
      expect(result.content).toContain('plain-notes')
    },
  )

  it('are readable without the sandbox, so the stand-in holds real secrets', async () => {
    const root = tempDir()
    const userHome = fakeUserHome()
    const result = await run(createBashTool(baseOptions(root, { userHome })), root, {
      command: readAll(userHome),
    })
    for (const name of HIDDEN_HOME_PATHS) expect(result.content).toContain(`secret-of-${name}`)
  })

  it('cannot be put back or written by a command', async () => {
    const root = tempDir()
    const userHome = fakeUserHome()
    const tool = createBashTool(baseOptions(root, { sandbox: workspaceWrite, userHome }))
    const result = await run(tool, root, {
      command: `touch '${join(userHome, '.ssh', 'mine')}'; echo "touch=$?"; echo x > '${join(userHome, '.netrc')}'; echo "write=$?"; umount '${join(userHome, '.ssh')}' 2>&1; echo "umount=$?"`,
    })
    expect(result.content).toContain('touch=1')
    expect(result.content).toContain('write=1')
    expect(result.content).not.toContain('umount=0')
    expect(readFileSync(join(userHome, '.netrc'), 'utf8')).toBe('secret-of-.netrc\n')
  })

  it('takes the home directory from HOME when it is not given', async () => {
    const root = tempDir()
    const userHome = fakeUserHome()
    const tool = createBashTool(
      baseOptions(root, {
        sandbox: workspaceWrite,
        env: { PATH: process.env.PATH, HOME: userHome },
      }),
    )
    const result = await run(tool, root, {
      command: 'cat ~/.ssh/token ~/.netrc 2>&1; cat ~/.gitconfig',
    })
    expect(result.content).not.toContain('secret-of-')
    expect(result.content).toContain('name = Visible')
  })

  it('stay hidden when the project is the home directory itself', async () => {
    const userHome = fakeUserHome()
    const tool = createBashTool(baseOptions(userHome, { sandbox: workspaceWrite, userHome }))
    const result = await run(tool, userHome, {
      command: 'cat .ssh/token .netrc 2>&1; echo made > code/new.txt; cat code/new.txt',
    })
    expect(result.content).not.toContain('secret-of-')
    expect(result.content).toContain('made')
  })

  it('are shown again by a user-level sandbox.readableRoots entry, read-only', async () => {
    const root = tempDir()
    const userHome = fakeUserHome()
    const sandbox = { ...workspaceWrite, readableRoots: [join(userHome, '.aws'), '/no/such/dir'] }
    const tool = createBashTool(baseOptions(root, { sandbox, userHome }))
    const result = await run(tool, root, {
      command: `cat '${join(userHome, '.aws', 'token')}'; cat '${join(userHome, '.ssh', 'token')}' 2>&1; touch '${join(userHome, '.aws', 'new')}'; echo "touch=$?"`,
    })
    expect(result.content).toContain('secret-of-.aws')
    expect(result.content).not.toContain('secret-of-.ssh')
    expect(result.content).toContain('touch=1')
  })

  it('refuses a relative readable root instead of guessing what it means', async () => {
    const root = tempDir()
    const sandbox = { ...workspaceWrite, readableRoots: ['relative/dir'] }
    const status = await sandboxStatus(baseOptions(root, { sandbox }))
    expect(status.active).toBe(false)
    expect(status.reason).toContain('sandbox.readableRoots entry "relative/dir"')
  })

  it('names the sandbox when SSH cannot authenticate', async () => {
    const root = tempDir()
    const tool = createBashTool(baseOptions(root, { sandbox: workspaceWrite }))
    const result = await run(tool, root, {
      command: 'echo "git@github.com: Permission denied (publickey)." >&2; exit 128',
    })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('The sandbox hides `~/.ssh`')
    expect(result.content).toContain('ask the user to run this command')
  })
})

describe.skipIf(!probe.active)('the harness home', () => {
  it('is hidden except for its skills, and stays unwritable', async () => {
    const root = tempDir()
    const home = outsideDir()
    mkdirSync(join(home, 'sessions'))
    writeFileSync(join(home, 'sessions', 'one.jsonl'), 'session-secret\n')
    writeFileSync(join(home, 'config.yaml'), 'provider: {}\n')
    mkdirSync(join(home, 'skills', 'demo'), { recursive: true })
    writeFileSync(join(home, 'skills', 'demo', 'SKILL.md'), 'skill-text\n')
    const tool = createBashTool(baseOptions(root, { sandbox: workspaceWrite, home }))
    const result = await run(tool, root, {
      command: `cat '${home}/sessions/one.jsonl' '${home}/config.yaml' 2>&1; cat '${home}/skills/demo/SKILL.md'; touch '${home}/new' '${home}/skills/new' 2>/dev/null; echo "touch=$?"`,
    })
    expect(result.content).not.toContain('session-secret')
    expect(result.content).not.toContain('provider')
    expect(result.content).toContain('skill-text')
    expect(result.content).toContain('touch=1')
    expect(existsSync(join(home, 'skills', 'new'))).toBe(false)
  })
})

describe.skipIf(!probe.active)('user skills behind a link', () => {
  it('stay reachable by the path in the harness home', async () => {
    const root = tempDir()
    const home = outsideDir()
    const real = join(outsideDir(), 'my-skills')
    mkdirSync(join(real, 'demo'), { recursive: true })
    writeFileSync(join(real, 'demo', 'SKILL.md'), 'skill-text\n')
    writeFileSync(join(home, 'config.yaml'), 'home-secret\n')
    symlinkSync(real, join(home, 'skills'))
    const options = baseOptions(root, { sandbox: workspaceWrite, home })
    expect(await sandboxStatus(options)).toEqual({ active: true, backend: 'bubblewrap' })
    const result = await run(createBashTool(options), root, {
      command: `cat '${join(home, 'skills', 'demo', 'SKILL.md')}'; cat '${join(home, 'config.yaml')}' 2>&1; true`,
    })
    expect(result.content).toContain('skill-text')
    expect(result.content).not.toContain('home-secret')
  })
})

describe.skipIf(!probe.active)('Windows drives on a WSL host', () => {
  /** A stand-in drive with a Windows side, a project and another directory on it. */
  function drive(): { mount: string; project: string; other: string } {
    const mount = join(outsideDir(), 'c')
    const project = join(mount, 'work', 'project')
    const other = join(mount, 'work', 'other')
    mkdirSync(join(mount, 'Users', 'me'), { recursive: true })
    writeFileSync(join(mount, 'Users', 'me', 'passwords.txt'), 'windows-secret\n')
    mkdirSync(project, { recursive: true })
    mkdirSync(other)
    writeFileSync(join(other, 'data.txt'), 'other-data\n')
    return { mount, project, other }
  }

  function setup(
    root: string,
    mount: string,
    sandbox: Partial<SandboxConfig> = {},
    extra: Partial<BashToolOptions> = {},
  ) {
    const options = baseOptions(root, { sandbox: { ...workspaceWrite, ...sandbox }, ...extra })
    const backend = createBubblewrapBackend({
      wsl: () => ({
        interopDir: join(mount, 'no-interop'),
        windowsExecutables: [],
        drives: [mount],
      }),
    })
    return { options, backend, tool: bashTool(options, backend) }
  }

  it.each(['workspace-write', 'read-only'] as const)(
    'are hidden from a project outside them in %s mode',
    async (mode) => {
      const { mount } = drive()
      const root = tempDir()
      const { options, backend, tool } = setup(root, mount, { mode })
      expect(await backendStatus(options, backend)).toEqual({ active: true, backend: 'bubblewrap' })
      const result = await run(tool, root, {
        command: `cat '${mount}/Users/me/passwords.txt' 2>&1; echo "entries=$(ls -A '${mount}' | wc -l)"; touch '${mount}/new' 2>/dev/null; echo "touch=$?"`,
      })
      expect(result.content).not.toContain('windows-secret')
      expect(result.content).toContain('entries=0')
      expect(result.content).toContain('touch=1')
    },
  )

  it('keep a project on the drive writable and its protections in place, and hide the rest of the drive', async () => {
    const { mount, project, other } = drive()
    mkdirSync(join(project, '.wanli'))
    writeFileSync(join(project, '.wanli', 'config.yaml'), 'limits: {}\n')
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(project, '.git', 'config'), '[core]\n')
    const { options, backend, tool } = setup(project, mount)
    expect(await backendStatus(options, backend)).toEqual({ active: true, backend: 'bubblewrap' })
    const result = await run(tool, project, {
      command:
        'echo data > made.txt; echo "project=$?"; echo x > .wanli/config.yaml; echo "wanli=$?"; ' +
        'echo x > .git/hooks/pre-commit; echo "hook=$?"; echo x >> .git/config; echo "config=$?"; ' +
        `cat '${mount}/Users/me/passwords.txt' '${other}/data.txt' 2>&1; ` +
        `echo "siblings=$(ls -A '${join(mount, 'work')}' | wc -l)"; touch '${mount}/work/new' 2>/dev/null; echo "touch=$?"`,
    })
    expect(result.content).toContain('project=0')
    expect(result.content).toContain('wanli=1')
    expect(result.content).toContain('hook=1')
    expect(result.content).toContain('config=1')
    expect(result.content).not.toContain('windows-secret')
    expect(result.content).not.toContain('other-data')
    expect(result.content).toContain('siblings=1')
    expect(result.content).toContain('touch=1')
    expect(readFileSync(join(project, 'made.txt'), 'utf8')).toBe('data\n')
    expect(readFileSync(join(project, '.git', 'config'), 'utf8')).toBe('[core]\n')
  })

  it('hides a drive that was mounted after the sandbox was checked', async () => {
    const { mount } = drive()
    const root = tempDir()
    const options = baseOptions(root, { sandbox: workspaceWrite })
    let drives: string[] = []
    const backend = createBubblewrapBackend({
      wsl: () => ({ interopDir: join(mount, 'no-interop'), windowsExecutables: [] }),
      wslDrives: () => (drives.length > 0 ? { drives } : {}),
    })
    const tool = bashTool(options, backend)
    const read = `cat '${mount}/Users/me/passwords.txt' 2>&1; true`
    expect((await run(tool, root, { command: read })).content).toContain('windows-secret')
    drives = [mount]
    expect((await run(tool, root, { command: read })).content).not.toContain('windows-secret')
  })

  it('starts in a working directory that is a link on the drive to the project', async () => {
    const { mount, project } = drive()
    writeFileSync(join(project, 'a.txt'), 'project-file\n')
    const link = join(mount, 'link')
    symlinkSync(project, link)
    const { tool } = setup(project, mount)
    const result = await run(tool, link, {
      command: `cat a.txt; pwd; cat '${mount}/Users/me/passwords.txt' 2>&1`,
    })
    expect(result.content).toContain('project-file')
    expect(result.content).toContain(project)
    expect(result.content).not.toContain('windows-secret')
  })

  it('tries Windows programs with the drives in view, so a program that starts is noticed', async () => {
    const { mount } = drive()
    const exe = join(mount, 'Windows', 'cmd.exe')
    mkdirSync(join(mount, 'Windows'))
    writeFileSync(exe, '#!/bin/sh\nexit 0\n')
    chmodSync(exe, 0o755)
    const root = tempDir()
    const options = baseOptions(root, { sandbox: workspaceWrite })
    const backend = createBubblewrapBackend({
      wsl: () => ({
        interopDir: join(mount, 'no-interop'),
        windowsExecutables: [exe],
        drives: [mount],
      }),
    })
    const status = await backendStatus(options, backend)
    expect(status.active).toBe(false)
    expect(JSON.stringify(status)).toContain('started from inside the sandbox')
  })

  it('keeps a project on the drive readable in read-only mode', async () => {
    const { mount, project } = drive()
    writeFileSync(join(project, 'a.txt'), 'project-file\n')
    const { tool } = setup(project, mount, { mode: 'read-only' })
    const result = await run(tool, project, {
      command: `cat a.txt; touch b.txt 2>/dev/null; echo "touch=$?"; cat '${mount}/Users/me/passwords.txt' 2>&1`,
    })
    expect(result.content).toContain('project-file')
    expect(result.content).toContain('touch=1')
    expect(result.content).not.toContain('windows-secret')
  })

  it('shows sandbox.readableRoots read-only and writable roots writable, on a drive', async () => {
    const { mount, other } = drive()
    const shared = join(mount, 'shared')
    mkdirSync(shared)
    const root = tempDir()
    const { tool } = setup(root, mount, { readableRoots: [other], writableRoots: [shared] })
    const result = await run(tool, root, {
      command: `cat '${other}/data.txt'; touch '${other}/new' 2>/dev/null; echo "readable=$?"; echo x > '${shared}/out.txt'; echo "writable=$?"; cat '${mount}/Users/me/passwords.txt' 2>&1`,
    })
    expect(result.content).toContain('other-data')
    expect(result.content).toContain('readable=1')
    expect(result.content).toContain('writable=0')
    expect(result.content).not.toContain('windows-secret')
  })

  it('shows a whole drive that is named in sandbox.readableRoots', async () => {
    const { mount } = drive()
    const root = tempDir()
    const { tool } = setup(root, mount, { readableRoots: [mount] })
    const result = await run(tool, root, { command: `cat '${mount}/Users/me/passwords.txt'` })
    expect(result.content).toContain('windows-secret')
  })
})

describe.skipIf(!probe.active)('a sandbox that does not hide what it has to', () => {
  /** A bubblewrap that leaves out every empty mount, and so hides nothing. */
  function leakyBwrap(): string {
    const file = join(tempDir(), 'bwrap')
    writeFileSync(
      file,
      [
        '#!/bin/bash',
        'args=()',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = -- ]; then args+=("$@"); break; fi',
        '  case $1 in',
        '    --tmpfs) [ "$2" = /tmp ] && args+=("$1" "$2"); shift 2 ;;',
        '    --remount-ro) shift 2 ;;',
        '    --ro-bind) [ "$2" = /dev/null ] || args+=("$1" "$2" "$3"); shift 3 ;;',
        '    *) args+=("$1"); shift ;;',
        '  esac',
        'done',
        'exec bwrap "${args[@]}"',
        '',
      ].join('\n'),
    )
    chmodSync(file, 0o755)
    return file
  }

  it('is refused, and the command does not run', async () => {
    const root = tempDir()
    const userHome = fakeUserHome()
    const options = baseOptions(root, {
      sandbox: workspaceWrite,
      userHome,
      bwrapPath: leakyBwrap(),
    })
    const status = await sandboxStatus(options)
    expect(status.active).toBe(false)
    expect(status.reason).toContain('could not be shown to hide')
    const result = await run(createBashTool(options), root, { command: 'echo ran > ran.txt' })
    expect(result.isError).toBe(true)
    expect(existsSync(join(root, 'ran.txt'))).toBe(false)
  })
})

describe.skipIf(!probe.active || !existsSync('/proc/pressure/cpu'))(
  'pressure stall triggers',
  () => {
    it('cannot be registered from inside the sandbox, while pressure stays readable', async () => {
      const root = tempDir()
      const tool = createBashTool(baseOptions(root, { sandbox: workspaceWrite }))
      const result = await run(tool, root, {
        command:
          'for f in cpu io memory; do { echo "some 150000 2000000" > /proc/pressure/$f; } 2>&1; echo "$f=$?"; done; ' +
          'grep -c avg10 /proc/pressure/cpu; echo ok > made.txt; echo "project=$?"',
      })
      expect(result.content).toContain('cpu=1')
      expect(result.content).toContain('io=1')
      expect(result.content).toContain('memory=1')
      expect(result.content).toContain('Read-only file system')
      expect(result.content).toContain('project=0')
      expect(readFileSync(join(root, 'made.txt'), 'utf8')).toBe('ok\n')
    })
  },
)
