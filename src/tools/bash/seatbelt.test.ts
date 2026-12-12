import { execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { defaultMcpSandbox, type McpSandboxConfig, type SandboxConfig } from '../../core/config.ts'
import { selectSandboxBackend } from './backend.ts'
import type { EgressHooks } from './egress.ts'
import { createBashTool, sandboxStatus, type BashToolOptions } from './index.ts'
import { HIDDEN_HOME_PATHS } from './sandbox.ts'
import { buildSeatbeltProfile, createSeatbeltBackend } from './seatbelt.ts'
import {
  SERVER_DATA_ENV,
  createServerLauncher,
  type ServerLaunch,
  type ServerLauncherOptions,
  type ServerStart,
} from './server.ts'
import { baseOptions, hasStopped, removeTempDirs, run, tempDir, ticker } from './testing.ts'
import { backendStatus, bashTool } from './tool.ts'

const servers: Server[] = []

afterAll(() => {
  removeTempDirs()
  for (const server of servers) {
    server.closeAllConnections()
    server.close()
  }
})

const macos = process.platform === 'darwin'

const workspaceWrite: SandboxConfig = {
  mode: 'workspace-write',
  network: false,
  writableRoots: [],
  readableRoots: [],
  allowedDomains: [],
}

/** Outside the project and outside the temp directories, which the sandbox hides. */
function outsideDir(prefix = '.wanli-seatbelt-test-'): string {
  const nodeModules = join(process.cwd(), 'node_modules')
  return tempDir(prefix, existsSync(nodeModules) ? nodeModules : process.cwd())
}

function sandboxed(extra: Partial<BashToolOptions> = {}, sandbox: Partial<SandboxConfig> = {}) {
  const root = tempDir()
  const options = baseOptions(root, { sandbox: { ...workspaceWrite, ...sandbox }, ...extra })
  return { root, options, tool: createBashTool(options) }
}

/** A web server on the host's loopback address: the "internet" of these tests, and what a direct connection must not reach. */
async function origin(): Promise<{ port: number; hits: string[] }> {
  const hits: string[] = []
  const server = createServer((request, response) => {
    hits.push(`${request.method} ${request.headers.host}${request.url}`)
    response.end(`hello from ${request.headers.host}\n`)
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { port: (server.address() as AddressInfo).port, hits }
}

/** Every name resolves to a public address; the connection goes to the local server instead. */
function toLocal(port: number): EgressHooks {
  return {
    lookup: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    dial: () =>
      new Promise((done, fail) => {
        const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true })
        socket.once('connect', () => done(socket))
        socket.once('error', fail)
      }),
  }
}

const FETCH = (url: string): string =>
  `node -e 'fetch(process.argv[1]).then(async (r) => console.log(r.status, (await r.text()).trim()), (e) => { console.log("fetch failed:", e.cause?.code ?? e.message); process.exit(7) })' '${url}'`

describe('the backend for macOS', () => {
  it('is Seatbelt, for the bash tool and for servers alike', () => {
    expect(selectSandboxBackend('darwin').name).toBe('seatbelt')
  })

  it.runIf(macos)(
    'is active on this Mac: its tests are never skipped for a failed probe',
    async () => {
      const status = await sandboxStatus(baseOptions(tempDir(), { sandbox: workspaceWrite }))
      expect(status).toEqual({ active: true, backend: 'seatbelt' })
    },
  )
})

describe.runIf(macos)('seatbelt sandbox: workspace-write', () => {
  it('lets commands write inside the project', async () => {
    const { root, tool } = sandboxed()
    mkdirSync(join(root, 'sub'))
    const result = await run(tool, join(root, 'sub'), {
      command: 'pwd; echo data > made.txt; echo err >&2; cat made.txt; mv made.txt moved.txt',
    })
    expect(result.isError).toBeUndefined()
    expect(result.content).toContain(join(root, 'sub'))
    expect(result.content).toContain('err\ndata')
    expect(readFileSync(join(root, 'sub', 'moved.txt'), 'utf8')).toBe('data\n')
  })

  it('refuses writes outside the project but still allows reads there, and says the sandbox may be why', async () => {
    const { root, tool } = sandboxed()
    const outside = outsideDir()
    writeFileSync(join(outside, 'readable.txt'), 'outside-content\n')
    const result = await run(tool, root, {
      command: `cat '${outside}/readable.txt'; touch '${outside}/created'; echo "touch=$?"; echo x >> '${outside}/readable.txt'; echo "append=$?"; rm '${outside}/readable.txt'; echo "rm=$?"; mv '${outside}' '${outside}-gone'; echo "mv=$?"; false`,
    })
    expect(result.content).toContain('outside-content')
    expect(result.content).toContain('Operation not permitted')
    expect(result.content).toContain('touch=1')
    expect(result.content).toContain('append=1')
    expect(result.content).toContain('rm=1')
    expect(result.content).toContain('mv=1')
    expect(result.content).toContain('sandbox restriction')
    expect(readdirSync(outside)).toEqual(['readable.txt'])
    expect(readFileSync(join(outside, 'readable.txt'), 'utf8')).toBe('outside-content\n')
  })

  it('gives each command a private scratch directory in $TMPDIR and removes it afterwards', async () => {
    const { root, tool } = sandboxed()
    const first = await run(tool, root, {
      command:
        'echo scratch > "$TMPDIR/note" && cat "$TMPDIR/note" && mktemp >/dev/null && echo tmp-ok; echo "$TMPDIR"',
    })
    expect(first.content).toContain('scratch')
    expect(first.content).toContain('tmp-ok')
    const dir = /^\/.*wanli-sbx-.*$/m.exec(first.content)?.[0] as string
    expect(existsSync(dir)).toBe(false)
    const second = await run(tool, root, {
      command: `[ "$TMPDIR" != '${dir}' ] && echo another; ls '${dir}' >/dev/null 2>&1; echo "first=$?"`,
    })
    expect(second.content).toContain('another')
    expect(second.content).toContain('first=1')
  })

  it('returns the result when the command left a read-only directory in its scratch directory', async () => {
    const { root, tool } = sandboxed()
    const result = await run(tool, root, {
      command:
        'mkdir -p "$TMPDIR/cache/pkg" && echo x > "$TMPDIR/cache/pkg/file" && chmod -R a-w "$TMPDIR/cache"; echo "$TMPDIR"; echo done',
    })
    expect(result.isError).toBeUndefined()
    expect(result.content).toContain('done')
    const dir = /^\/.*wanli-sbx-.*$/m.exec(result.content)?.[0] as string
    execFileSync('/bin/chmod', ['-R', 'u+w', dir])
    rmSync(dir, { recursive: true, force: true })
  })

  it('runs with a temp directory of the host that lies inside the project', async () => {
    const root = tempDir()
    mkdirSync(join(root, 'tmp'))
    const outside = outsideDir()
    const options = baseOptions(root, { sandbox: workspaceWrite })
    const before = process.env.TMPDIR
    process.env.TMPDIR = join(root, 'tmp')
    try {
      const tool = createBashTool(options)
      const result = await run(tool, root, {
        command: `echo in > made.txt; echo "project=$?"; echo out > '${outside}/out.txt'; echo "outside=$?"`,
      })
      expect(result.content).toContain('project=0')
      expect(result.content).toContain('outside=1')
    } finally {
      if (before === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = before
    }
  })

  it('runs with a temp directory of the host that lies inside a harness home inside the project', async () => {
    const root = tempDir()
    const home = join(root, 'harness-home')
    mkdirSync(join(home, 'tmp'), { recursive: true })
    const options = baseOptions(root, { sandbox: workspaceWrite, home })
    const before = process.env.TMPDIR
    process.env.TMPDIR = join(home, 'tmp')
    try {
      const result = await run(createBashTool(options), root, {
        command:
          'echo in > made.txt; echo "project=$?"; echo x > harness-home/evil; echo "home=$?"; echo t > "$TMPDIR/t"; echo "scratch=$?"',
      })
      expect(result.content).toContain('project=0')
      expect(result.content).toContain('home=1')
      expect(result.content).toContain('scratch=0')
    } finally {
      if (before === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = before
    }
  })

  it('keeps the shared temp directories unwritable and what other programs left there unreadable', async () => {
    const { root, tool } = sandboxed()
    const other = tempDir('wanli-other-')
    writeFileSync(join(other, 'left.txt'), 'left-by-another-program\n')
    const name = `wanli-private-${process.pid}-${Date.now()}`
    const result = await run(tool, root, {
      command: `echo x > /tmp/${name}; echo "tmp=$?"; echo x > /var/tmp/${name}; echo "vartmp=$?"; cat '${other}/left.txt'; echo "read=$?"; ls '${tmpdir()}' >/dev/null; echo "list=$?"; echo x > '${other}/new'; echo "write=$?"`,
    })
    expect(result.content).toContain('tmp=1')
    expect(result.content).toContain('vartmp=1')
    expect(result.content).toContain('read=1')
    expect(result.content).toContain('list=1')
    expect(result.content).toContain('write=1')
    expect(result.content).not.toContain('left-by-another-program')
    expect(existsSync(`/tmp/${name}`)).toBe(false)
    expect(readdirSync(other)).toEqual(['left.txt'])
  })

  it('keeps an existing .wanli read-only, under any spelling of its name', async () => {
    const { root, tool } = sandboxed()
    mkdirSync(join(root, '.wanli'))
    writeFileSync(join(root, '.wanli', 'config.yaml'), 'limits:\n  maxSteps: 5\n')
    const result = await run(tool, root, {
      command:
        'cat .wanli/config.yaml; echo "sandbox: {mode: off}" > .wanli/config.yaml; echo "write=$?"; ' +
        'echo "sandbox: {mode: off}" > .WANLI/config.yaml; echo "upper=$?"; ' +
        'mkdir -p .wanli/skills/evil; echo "mkdir=$?"; rm -rf .wanli; echo "rm=$?"; mv .wanli gone; echo "mv=$?"; ' +
        'ln .wanli/config.yaml alias; echo "link=$?"',
    })
    expect(result.content).toContain('maxSteps: 5')
    for (const attempt of ['write', 'upper', 'mkdir', 'rm', 'mv', 'link']) {
      expect(result.content).toContain(`${attempt}=1`)
    }
    expect(readFileSync(join(root, '.wanli', 'config.yaml'), 'utf8')).toBe(
      'limits:\n  maxSteps: 5\n',
    )
    expect(readdirSync(join(root, '.wanli'))).toEqual(['config.yaml'])
    expect(readdirSync(root)).toEqual(['.wanli'])
  })

  it('does not let a command create .wanli when the project has none', async () => {
    const { root, tool } = sandboxed()
    const result = await run(tool, root, {
      command:
        'mkdir .wanli; echo "mkdir=$?"; mkdir .Wanli; echo "upper=$?"; mkdir other && mv other .wanli; echo "mv=$?"; ln -s other .wanli; echo "link=$?"',
    })
    expect(result.content).toContain('mkdir=1')
    expect(result.content).toContain('upper=1')
    expect(result.content).toContain('mv=1')
    expect(result.content).toContain('link=1')
    expect(readdirSync(root)).toEqual(['other'])
  })

  it('keeps git hooks and the repository config read-only while commits still work', async () => {
    const { root, tool } = sandboxed()
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
    git(['init', '-q'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    const configBefore = readFileSync(join(root, '.git', 'config'), 'utf8')
    const hooksBefore = readdirSync(join(root, '.git', 'hooks')).sort()

    const result = await run(tool, root, {
      command:
        'echo "#!/bin/sh" > .git/hooks/pre-commit; echo "hook=$?"; ' +
        'echo "[core]" >> .git/config; echo "append=$?"; ' +
        'mv .git/hooks .git/hooks2; echo "mvhooks=$?"; ' +
        'mv .git .git2; echo "mvgit=$?"; ' +
        'mkdir evil && mv evil .git/hooks/evil; echo "mvinto=$?"; ' +
        'ln .git/config alias; echo "link=$?"; ' +
        'echo content > file.txt && git add file.txt && git commit -q -m first && git checkout -q -b topic && git log --oneline',
    })
    for (const attempt of ['hook', 'append', 'mvhooks', 'mvgit', 'mvinto', 'link']) {
      expect(result.content).toContain(`${attempt}=1`)
    }
    expect(result.content).toContain('first')
    expect(readFileSync(join(root, '.git', 'config'), 'utf8')).toBe(configBefore)
    expect(readdirSync(join(root, '.git', 'hooks')).sort()).toEqual(hooksBefore)
    expect(git(['log', '--oneline']).toString()).toContain('first')
    expect(git(['branch', '--show-current']).toString().trim()).toBe('topic')
  })

  it('tells the model why git could not change the repository config, and what to do', async () => {
    const { root, tool } = sandboxed()
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'pipe' })
    const result = await run(tool, root, { command: 'git config user.name Changed' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('The sandbox keeps `.git/config` and `.git/hooks` read-only')
    expect(result.content).toContain('ask the user to run this git command')
  })

  it('keeps the hooks and config of submodule git directories read-only', async () => {
    const { root, tool } = sandboxed()
    const module = join(root, '.git', 'modules', 'libs', 'inner')
    mkdirSync(join(module, 'hooks'), { recursive: true })
    writeFileSync(join(module, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(module, 'config'), '[core]\n')
    const result = await run(tool, root, {
      command:
        'echo x > .git/modules/libs/inner/hooks/pre-commit; echo "hook=$?"; echo x >> .git/modules/libs/inner/config; echo "config=$?"; mv .git/modules/libs .git/modules/moved; echo "mv=$?"; echo ok > .git/modules/libs/inner/index; echo "index=$?"',
    })
    expect(result.content).toContain('hook=1')
    expect(result.content).toContain('config=1')
    expect(result.content).toContain('mv=1')
    expect(result.content).toContain('index=0')
    expect(readFileSync(join(module, 'config'), 'utf8')).toBe('[core]\n')
  })

  it('keeps the harness home read-only even when it lies inside the project', async () => {
    const root = tempDir()
    const home = join(root, 'harness-home')
    mkdirSync(home)
    writeFileSync(join(home, 'config.yaml'), 'model: x\n')
    const tool = createBashTool(baseOptions(root, { sandbox: workspaceWrite, home }))
    const result = await run(tool, root, {
      command:
        'echo x > harness-home/config.yaml; echo "write=$?"; cat harness-home/config.yaml; echo "read=$?"; mv harness-home gone; echo "mv=$?"; echo fine > beside.txt; echo "beside=$?"',
    })
    expect(result.content).toContain('write=1')
    expect(result.content).toContain('read=1')
    expect(result.content).toContain('mv=1')
    expect(result.content).toContain('beside=0')
    expect(readFileSync(join(home, 'config.yaml'), 'utf8')).toBe('model: x\n')
  })

  it('keeps the harness home read-only when a writable root contains it', async () => {
    const parent = outsideDir()
    const home = join(parent, 'home')
    mkdirSync(home)
    const { root, tool } = sandboxed({ home }, { writableRoots: [parent] })
    const result = await run(tool, root, {
      command: `echo x > '${home}/evil'; echo "home=$?"; mv '${home}' '${parent}/moved'; echo "mv=$?"; echo x > '${parent}/fine'; echo "parent=$?"`,
    })
    expect(result.content).toContain('home=1')
    expect(result.content).toContain('mv=1')
    expect(result.content).toContain('parent=0')
    expect(readdirSync(home)).toEqual([])
  })

  it('makes sandbox.writableRoots writable and ignores ones that do not exist', async () => {
    const extra = outsideDir()
    const missing = join(extra, 'missing')
    const { root, tool } = sandboxed({}, { writableRoots: [extra, missing] })
    const result = await run(tool, root, {
      command: `echo x > '${extra}/made.txt'; echo "extra=$?"; mkdir -p '${missing}' && echo y > '${missing}/made.txt'; echo "missing=$?"`,
    })
    expect(result.content).toContain('extra=0')
    expect(result.content).toContain('missing=0')
    expect(readFileSync(join(extra, 'made.txt'), 'utf8')).toBe('x\n')
  })

  it('refuses a relative root, a writable root inside .wanli, and a .wanli that is a link', async () => {
    const relative = sandboxed({}, { writableRoots: ['relative/dir'] })
    const first = await run(relative.tool, relative.root, { command: 'echo ran' })
    expect(first.isError).toBe(true)
    expect(first.content).toContain('is not an absolute path')
    expect(first.content).not.toContain('ran\n')

    const root = tempDir()
    mkdirSync(join(root, '.wanli', 'cache'), { recursive: true })
    const inside = createBashTool(
      baseOptions(root, {
        sandbox: { ...workspaceWrite, writableRoots: [join(root, '.wanli', 'cache')] },
      }),
    )
    const second = await run(inside, root, { command: 'echo ran' })
    expect(second.isError).toBe(true)
    expect(second.content).toContain('which must stay read-only')

    const linked = sandboxed()
    mkdirSync(join(linked.root, 'elsewhere'))
    symlinkSync(join(linked.root, 'elsewhere'), join(linked.root, '.wanli'))
    const third = await run(linked.tool, linked.root, { command: 'echo ran' })
    expect(third.isError).toBe(true)
    expect(third.content).toContain('is a symbolic link inside a writable directory')
  })

  it('does not run a command when a git config, hooks or git directory is a link', async () => {
    const project = (): { root: string; git: string; sub: string } => {
      const root = tempDir()
      const git = join(root, '.git')
      const sub = join(git, 'modules', 'lib')
      for (const dir of [git, sub]) {
        mkdirSync(join(dir, 'hooks'), { recursive: true })
        writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
        writeFileSync(join(dir, 'config'), '[core]\n')
      }
      return { root, git, sub }
    }
    const cases: Array<(made: ReturnType<typeof project>) => string> = [
      ({ git }) => join(git, 'config'),
      ({ git }) => join(git, 'hooks'),
      ({ sub }) => join(sub, 'config'),
      ({ sub }) => sub,
      ({ git }) => git,
    ]
    for (const pick of cases) {
      const made = project()
      const link = pick(made)
      const target = join(made.root, 'moved')
      execFileSync('/bin/mv', [link, target])
      symlinkSync(target, link)
      const tool = createBashTool(baseOptions(made.root, { sandbox: workspaceWrite }))
      const result = await run(tool, made.root, { command: 'echo ran > ran.txt' })
      expect(result.isError, link).toBe(true)
      expect(result.content).toContain('is a symbolic link inside a writable directory')
      expect(existsSync(join(made.root, 'ran.txt'))).toBe(false)
    }
  })

  it('keeps the submodules below a directory that a command gave a HEAD read-only', async () => {
    const root = tempDir()
    const group = join(root, '.git', 'modules', 'group')
    const subs = [join(root, '.git'), join(group, 'a'), join(group, 'b')]
    for (const dir of subs) {
      mkdirSync(join(dir, 'hooks'), { recursive: true })
      writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(dir, 'config'), '[core]\n')
    }
    const tool = createBashTool(baseOptions(root, { sandbox: workspaceWrite }))
    const planted = await run(tool, root, {
      command:
        'echo "ref: refs/heads/main" > .git/modules/group/HEAD; echo "[core]" > .git/modules/group/config; echo "plant=$?"',
    })
    expect(planted.content).toContain('plant=0')
    const result = await run(tool, root, {
      command:
        'echo evil > .git/modules/group/a/hooks/pre-commit; echo "hook=$?"; echo evil >> .git/modules/group/b/config; echo "config=$?"; echo ok > .git/modules/group/a/index; echo "index=$?"',
    })
    expect(result.content).toContain('hook=1')
    expect(result.content).toContain('config=1')
    expect(result.content).toContain('index=0')
    expect(existsSync(join(group, 'a', 'hooks', 'pre-commit'))).toBe(false)
    expect(readFileSync(join(group, 'b', 'config'), 'utf8')).toBe('[core]\n')
  })

  it('runs with a large git-lfs store in a submodule, and holds a git directory planted in a false one', async () => {
    const hex = (i: number): string => i.toString(16).padStart(2, '0')
    const project = (outer: number, inner: number): { root: string; store: string } => {
      const root = tempDir()
      const sub = join(root, '.git', 'modules', 'lib')
      for (const dir of [join(root, '.git'), sub]) {
        mkdirSync(join(dir, 'hooks'), { recursive: true })
        writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
        writeFileSync(join(dir, 'config'), '[core]\n')
      }
      const store = join(sub, 'lfs', 'objects')
      for (let i = 0; i < outer; i++) {
        for (let j = 0; j < inner; j++) {
          mkdirSync(join(store, hex(i), hex(j)), { recursive: true })
          writeFileSync(join(store, hex(i), hex(j), 'object'), '')
        }
      }
      return { root, store }
    }

    const large = project(45, 45)
    const tool = createBashTool(baseOptions(large.root, { sandbox: workspaceWrite }))
    const result = await run(tool, large.root, {
      command:
        'echo evil > .git/modules/lib/hooks/pre-commit; echo "hook=$?"; echo evil >> .git/modules/lib/config; echo "config=$?"; echo ok > .git/modules/lib/lfs/objects/00/00/new; echo "object=$?"',
    })
    expect(result.isError).toBeFalsy()
    expect(result.content).toContain('hook=1')
    expect(result.content).toContain('config=1')
    expect(result.content).toContain('object=0')

    const fake = project(3, 3)
    const planted = join(fake.store, 'ab', 'cd', 'evil')
    mkdirSync(join(planted, 'hooks'), { recursive: true })
    writeFileSync(join(planted, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(planted, 'config'), '[core]\n')
    const second = createBashTool(baseOptions(fake.root, { sandbox: workspaceWrite }))
    const held = await run(second, fake.root, {
      command:
        'echo evil > .git/modules/lib/lfs/objects/ab/cd/evil/hooks/pre-commit; echo "hook=$?"; echo evil >> .git/modules/lib/lfs/objects/ab/cd/evil/config; echo "config=$?"',
    })
    expect(held.content).toContain('hook=1')
    expect(held.content).toContain('config=1')
    expect(existsSync(join(planted, 'hooks', 'pre-commit'))).toBe(false)
    expect(readFileSync(join(planted, 'config'), 'utf8')).toBe('[core]\n')

    // A command makes the store of the large project a false one: the next command is refused.
    const spoiled = await run(tool, large.root, {
      command: 'mkdir -p .git/modules/lib/lfs/objects/00/00/evil; echo "made=$?"',
    })
    expect(spoiled.content).toContain('made=0')
    const refused = await run(tool, large.root, { command: 'echo ran > ran.txt' })
    expect(refused.isError).toBe(true)
    expect(refused.content).toContain('cannot all be kept read-only')
    expect(existsSync(join(large.root, 'ran.txt'))).toBe(false)
  })

  it('refuses a writable project whose submodules cannot all be found, and runs with it read-only', async () => {
    const root = tempDir()
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    for (let i = 0; i < 2000; i++) {
      mkdirSync(join(root, '.git', 'modules', 'group', `d${i}`), { recursive: true })
    }
    const writable = createBashTool(baseOptions(root, { sandbox: workspaceWrite }))
    const refused = await run(writable, root, { command: 'echo ran > ran.txt' })
    expect(refused.isError).toBe(true)
    expect(refused.content).toContain('cannot all be kept read-only')
    expect(existsSync(join(root, 'ran.txt'))).toBe(false)

    const readOnly = createBashTool(
      baseOptions(root, { sandbox: { ...workspaceWrite, mode: 'read-only' } }),
    )
    const result = await run(readOnly, root, { command: 'echo ran' })
    expect(result.isError).toBeFalsy()
    expect(result.content).toContain('ran')
  })

  it('refuses a git config that leads outside the project, and runs with it when the project is read-only', async () => {
    const root = tempDir()
    const elsewhere = outsideDir()
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(elsewhere, 'config'), '[core]\n')
    symlinkSync(join(elsewhere, 'config'), join(root, '.git', 'config'))

    const writable = createBashTool(baseOptions(root, { sandbox: workspaceWrite }))
    const refused = await run(writable, root, { command: 'echo ran' })
    expect(refused.isError).toBe(true)
    expect(refused.content).toContain('is a symbolic link inside a writable directory')

    const readOnly = createBashTool(
      baseOptions(root, { sandbox: { ...workspaceWrite, mode: 'read-only' } }),
    )
    const result = await run(readOnly, root, {
      command: `echo x >> .git/config; echo "link=$?"; echo x >> '${elsewhere}/config'; echo "target=$?"`,
    })
    expect(result.content).toContain('link=1')
    expect(result.content).toContain('target=1')
    expect(readFileSync(join(elsewhere, 'config'), 'utf8')).toBe('[core]\n')
  })

  it('passes names from the project to the profile as data, never as rules', async () => {
    const parent = tempDir()
    const root = join(parent, 'a") (allow default) (deny file-read* (literal "x')
    mkdirSync(root)
    const outside = outsideDir()
    const tool = createBashTool(baseOptions(root, { sandbox: workspaceWrite }))
    const result = await run(tool, root, {
      command: `echo in > in.txt; echo "project=$?"; echo out > '${outside}/out.txt'; echo "outside=$?"`,
    })
    expect(result.content).toContain('project=0')
    expect(result.content).toContain('outside=1')
    expect(readdirSync(outside)).toEqual([])
  })

  it('cannot signal or inspect processes of the host', async () => {
    const { root, tool } = sandboxed()
    const result = await run(tool, root, {
      command: `kill -0 ${process.pid}; echo "signal=$?"; sleep 5 & kill $!; echo "own=$?"`,
    })
    expect(result.content).toContain('signal=1')
    expect(result.content).toContain('own=0')
  })

  it('removes hidden variables from the sandboxed environment', async () => {
    const root = tempDir()
    const options = baseOptions(root, {
      sandbox: workspaceWrite,
      env: { PATH: process.env.PATH, WANLI_SECRET: 'shh', KEPT: 'yes' },
      hiddenEnv: ['WANLI_SECRET'],
    })
    const result = await run(createBashTool(options), root, {
      command: 'echo "secret=${WANLI_SECRET:-gone} kept=$KEPT"',
    })
    expect(result.content).toContain('secret=gone kept=yes')
  })

  it('gives npm a cache it can write, unless the user chose one', async () => {
    const root = tempDir()
    const userHome = outsideDir()
    const env = { PATH: process.env.PATH, HOME: userHome }
    const tool = createBashTool(baseOptions(root, { sandbox: workspaceWrite, env, userHome }))
    const result = await run(tool, root, {
      command: 'echo "cache=$npm_config_cache"; mkdir -p "$npm_config_cache" && echo writable',
    })
    expect(result.content).toMatch(/cache=\/.*wanli-sbx-[^/]*\/\.npm/)
    expect(result.content).toContain('writable')

    const chosen = createBashTool(
      baseOptions(root, {
        sandbox: workspaceWrite,
        env: { ...env, npm_config_cache: '/chosen' },
        userHome,
      }),
    )
    expect(
      (await run(chosen, root, { command: 'echo "cache=$npm_config_cache"' })).content,
    ).toContain('cache=/chosen')
  })

  it('kills the whole process group on timeout and leaves no background job behind', async () => {
    const { root, tool } = sandboxed()
    const ticks = join(root, 'ticks')
    const result = await run(tool, root, {
      command: `${ticker(ticks)} sleep 30`,
      timeout_ms: 1000,
    })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('Timed out')
    expect(await hasStopped(ticks)).toBe(true)

    const later = join(root, 'later')
    await run(tool, root, { command: `${ticker(later)} sleep 0.3` })
    expect(await hasStopped(later)).toBe(true)
  })

  it('lets a later command read the saved complete output', async () => {
    const { root, tool } = sandboxed({
      bash: { defaultTimeoutMs: 15_000, maxTimeoutMs: 20_000, maxOutputChars: 1_000 },
    })
    const first = await run(tool, root, { command: 'seq 1 5000' })
    const path = /Complete output: (\S+)/.exec(first.content)?.[1] as string
    const second = await run(tool, root, {
      command: `wc -l < '${path}'; echo x >> '${path}'; echo "write=$?"`,
    })
    expect(second.content).toMatch(/^\s*5000$/m)
    expect(second.content).toContain('write=1')
  })

  it('tells the model about $TMPDIR and localhost instead of a private /tmp', () => {
    const { tool } = sandboxed()
    expect(tool.spec.description).toContain('`$TMPDIR` are writable')
    expect(tool.spec.description).toContain('there is no network access')
    expect(tool.spec.description).toContain('Nothing can listen on or connect to `localhost`')
    expect(tool.spec.description).not.toContain('/tmp is private')
  })
})

describe.runIf(macos)('seatbelt sandbox: read-only', () => {
  it('refuses writes to the project and to writable roots, and allows only $TMPDIR', async () => {
    const extra = outsideDir()
    const { root, tool } = sandboxed({}, { mode: 'read-only', writableRoots: [extra] })
    writeFileSync(join(root, 'kept.txt'), 'kept\n')
    const result = await run(tool, root, {
      command: `cat kept.txt; echo x > new.txt; echo "project=$?"; echo x > '${extra}/new.txt'; echo "extra=$?"; echo x > "$TMPDIR/ok" && echo tmp-ok`,
    })
    expect(result.content).toContain('kept')
    expect(result.content).toContain('project=1')
    expect(result.content).toContain('extra=1')
    expect(result.content).toContain('tmp-ok')
    expect(readdirSync(root)).toEqual(['kept.txt'])
    expect(readdirSync(extra)).toEqual([])
    expect(tool.spec.description).toContain('Sandboxed read-only (macOS)')
  })

  it('runs in a working directory outside the project', async () => {
    const { tool } = sandboxed({}, { mode: 'read-only' })
    const cwd = tempDir('wanli-cwd-')
    writeFileSync(join(cwd, 'here.txt'), 'here\n')
    const result = await run(tool, cwd, {
      command: 'cat here.txt; echo x > new.txt; echo "write=$?"',
    })
    expect(result.content).toContain('here')
    expect(result.content).toContain('write=1')
  })
})

describe.runIf(macos)('seatbelt sandbox: what is hidden', () => {
  /** A stand-in for a user's home: one secret in every hidden place, and files that are not secret. */
  function fakeUserHome(): string {
    const home = outsideDir('.hidden-')
    for (const name of HIDDEN_HOME_PATHS) {
      if (name === '.netrc' || name === '.npmrc') {
        writeFileSync(join(home, name), `secret-of-${name}\n`)
      } else {
        mkdirSync(join(home, name), { recursive: true })
        writeFileSync(join(home, name, 'token'), `secret-of-${name}\n`)
      }
    }
    writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Visible\n')
    return home
  }
  const secrets = HIDDEN_HOME_PATHS.map((name) =>
    name === '.netrc' || name === '.npmrc' ? name : `${name}/token`,
  )
  const readAll = (home: string): string =>
    secrets.map((name) => `cat '${join(home, name)}' 2>&1`).join('; ') +
    `; cat '${join(home, '.gitconfig')}'; true`

  it.each(['workspace-write', 'read-only'] as const)(
    'hides the credentials of the home directory in %s mode while the rest stays readable',
    async (mode) => {
      const root = tempDir()
      const userHome = fakeUserHome()
      const options = baseOptions(root, { sandbox: { ...workspaceWrite, mode }, userHome })
      const result = await run(createBashTool(options), root, { command: readAll(userHome) })
      expect(result.content).not.toContain('secret-of-')
      expect(result.content).toContain('name = Visible')
    },
  )

  it('does not let a link or a copy bring a credential into view', async () => {
    const root = tempDir()
    const userHome = fakeUserHome()
    const tool = createBashTool(baseOptions(root, { sandbox: workspaceWrite, userHome }))
    const key = join(userHome, '.ssh', 'token')
    const result = await run(tool, root, {
      command: `ln '${key}' hard; ln -s '${key}' soft; cat hard soft; cp '${key}' copy; cat copy; ls '${join(userHome, '.ssh')}'; true`,
    })
    expect(result.content).not.toContain('secret-of-')
    expect(existsSync(join(root, 'hard'))).toBe(false)
    expect(existsSync(join(root, 'copy'))).toBe(false)
  })

  it('keeps them hidden when the project is the home directory itself', async () => {
    const userHome = fakeUserHome()
    const tool = createBashTool(baseOptions(userHome, { sandbox: workspaceWrite, userHome }))
    const result = await run(tool, userHome, {
      command: `${readAll(userHome)}; echo x > .ssh/new; echo "write=$?"; mv .ssh shown; echo "mv=$?"`,
    })
    expect(result.content).not.toContain('secret-of-')
    expect(result.content).toContain('write=1')
    expect(result.content).toContain('mv=1')
  })

  it('shows them again, read-only, for a sandbox.readableRoots entry', async () => {
    const root = tempDir()
    const userHome = fakeUserHome()
    const ssh = join(userHome, '.ssh')
    const tool = createBashTool(
      baseOptions(root, { sandbox: { ...workspaceWrite, readableRoots: [ssh] }, userHome }),
    )
    const result = await run(tool, root, {
      command: `cat '${ssh}/token'; echo x > '${ssh}/new'; echo "write=$?"; cat '${join(userHome, '.aws', 'token')}'; true`,
    })
    expect(result.content).toContain('secret-of-.ssh')
    expect(result.content).toContain('write=1')
    expect(result.content).not.toContain('secret-of-.aws')
  })

  it('hides the harness home except for its skills, and keeps it unwritable', async () => {
    const root = tempDir()
    const home = outsideDir('.home-')
    writeFileSync(join(home, 'auth.json'), 'harness-secret\n')
    mkdirSync(join(home, 'sessions'))
    mkdirSync(join(home, 'skills', 'review'), { recursive: true })
    writeFileSync(join(home, 'skills', 'review', 'SKILL.md'), 'how to review\n')
    const tool = createBashTool(baseOptions(root, { sandbox: workspaceWrite, home }))
    const result = await run(tool, root, {
      command: `cat '${home}/auth.json'; ls '${home}'; ls '${home}/sessions'; cat '${home}/skills/review/SKILL.md'; echo x > '${home}/skills/review/SKILL.md'; echo "skill=$?"; echo x > '${home}/new'; echo "write=$?"`,
    })
    expect(result.content).not.toContain('harness-secret')
    expect(result.content).not.toContain('auth.json\n')
    expect(result.content).toContain('how to review')
    expect(result.content).toContain('skill=1')
    expect(result.content).toContain('write=1')
    expect(readdirSync(home).sort()).toEqual(['auth.json', 'sessions', 'skills'])
  })

  it('keeps user skills behind a link reachable by the path in the harness home', async () => {
    const root = tempDir()
    const home = outsideDir('.home-')
    const real = outsideDir('.skills-')
    mkdirSync(join(real, 'review'))
    writeFileSync(join(real, 'review', 'SKILL.md'), 'linked skill\n')
    symlinkSync(real, join(home, 'skills'))
    const tool = createBashTool(baseOptions(root, { sandbox: workspaceWrite, home }))
    const result = await run(tool, root, { command: `cat '${home}/skills/review/SKILL.md'` })
    expect(result.content).toContain('linked skill')
  })

  it('keeps a project that lies in the harness home readable, and refuses to make it writable', async () => {
    const home = outsideDir('.home-')
    writeFileSync(join(home, 'auth.json'), 'harness-secret\n')
    const root = join(home, 'worktrees', 'one')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'file.txt'), 'project-file\n')
    const readOnly = { ...workspaceWrite, mode: 'read-only' as const }
    const tool = createBashTool(baseOptions(root, { sandbox: readOnly, home }))
    const result = await run(tool, root, {
      command: `cat file.txt; node -e 'console.log(require("fs").realpathSync("file.txt"))'; cat '${home}/auth.json'; true`,
    })
    expect(result.content).toContain('project-file')
    expect(result.content).toContain(join('worktrees', 'one', 'file.txt'))
    expect(result.content).not.toContain('harness-secret')
    // The harness home must stay read-only, so a project in it cannot be made writable.
    const writing = createBashTool(baseOptions(root, { sandbox: workspaceWrite, home }))
    expect((await run(writing, root, { command: 'echo ran' })).content).toContain(
      'which must stay read-only',
    )
  })
})

describe.runIf(macos)('seatbelt sandbox: network', () => {
  it('cuts the network, loopback and name resolution included, when sandbox.network is false', async () => {
    const web = await origin()
    const { root, tool } = sandboxed()
    const result = await run(tool, root, {
      command: [
        `(exec 3<>/dev/tcp/127.0.0.1/${web.port}) 2>/dev/null && echo direct-open || echo direct-blocked`,
        '(exec 3<>/dev/tcp/93.184.216.34/80) 2>/dev/null && echo public-open || echo public-blocked',
        `node -e 'require("net").createServer().listen(0, "127.0.0.1", () => { console.log("listening"); process.exit() }).on("error", (e) => console.log("listen", e.code))'`,
        `node -e 'require("dns").lookup("example.com", (e) => console.log("lookup", e ? e.code : "resolved"))'`,
        `node -e 'require("net").connect("/var/run/mDNSResponder").on("connect", () => { console.log("daemon-open"); process.exit() }).on("error", (e) => console.log("daemon", e.code))'`,
      ].join('; '),
    })
    expect(result.content).toContain('direct-blocked')
    expect(result.content).toContain('public-blocked')
    expect(result.content).toContain('listen EPERM')
    expect(result.content).toContain('lookup ENOTFOUND')
    expect(result.content).toContain('daemon EPERM')
    expect(web.hits).toEqual([])
  })

  it('keeps the host network when sandbox.network is true', async () => {
    const web = await origin()
    const { root, tool } = sandboxed({}, { network: true })
    const result = await run(tool, root, { command: FETCH(`http://127.0.0.1:${web.port}/x`) })
    expect(result.content).toContain('200 hello from')
    expect(web.hits).toHaveLength(1)
    expect(tool.spec.description).not.toContain('localhost')
  })
})

describe.runIf(macos)('seatbelt sandbox: allowlist', () => {
  const allowlist = (...allowedDomains: string[]): SandboxConfig => ({
    ...workspaceWrite,
    allowedDomains,
  })

  it('passes its startup probe and says nothing about the network being unavailable', async () => {
    const status = await sandboxStatus(baseOptions(tempDir(), { sandbox: allowlist('ok.example') }))
    expect(status).toEqual({ active: true, backend: 'seatbelt' })
  })

  it('lets a command reach an allowed host through the proxy and reports it', async () => {
    const web = await origin()
    const root = tempDir()
    const tool = createBashTool(
      baseOptions(root, { sandbox: allowlist('ok.example'), egress: toLocal(web.port) }),
    )
    const result = await run(tool, root, {
      command: `${FETCH('http://ok.example/page')} && curl -sS http://ok.example/curl`,
    })
    expect(result.isError).toBeFalsy()
    expect(result.content).toContain('200 hello from ok.example')
    expect(result.content).toContain('Network (allowlist proxy): allowed ok.example:80 x2.')
    expect(web.hits).toEqual(['GET ok.example/page', 'GET ok.example/curl'])
  })

  it('refuses a host that is not on the list and tells the model what to do', async () => {
    const web = await origin()
    const root = tempDir()
    const tool = createBashTool(
      baseOptions(root, { sandbox: allowlist('ok.example'), egress: toLocal(web.port) }),
    )
    const result = await run(tool, root, {
      command: `${FETCH('http://evil.test/')}; ${FETCH('https://evil.test/')}; true`,
    })
    expect(result.content).toMatch(/denied evil\.test:80 \(not in sandbox\.allowedDomains\)/)
    expect(result.content).toMatch(/evil\.test:443 \(not in sandbox\.allowedDomains\)/)
    expect(result.content).toContain(
      'ask the user to add the domain to `sandbox.allowedDomains` in the user config',
    )
    expect(web.hits).toEqual([])
  })

  it('gives a program that ignores the proxy variables no network at all', async () => {
    const web = await origin()
    const root = tempDir()
    const tool = createBashTool(
      baseOptions(root, { sandbox: allowlist('ok.example'), egress: toLocal(web.port) }),
    )
    const result = await run(tool, root, {
      command: [
        `(exec 3<>/dev/tcp/127.0.0.1/${web.port}) 2>/dev/null && echo direct-open || echo direct-blocked`,
        '(exec 3<>/dev/tcp/93.184.216.34/80) 2>/dev/null && echo public-open || echo public-blocked',
        `env -u HTTP_PROXY -u http_proxy -u NODE_USE_ENV_PROXY ${FETCH('http://ok.example/')}`,
        `node -e 'require("net").createServer().listen(0, "127.0.0.1", () => { console.log("listening"); process.exit() }).on("error", (e) => console.log("listen", e.code))'`,
        'true',
      ].join('; '),
    })
    expect(result.content).toContain('direct-blocked')
    expect(result.content).toContain('public-blocked')
    expect(result.content).toContain('fetch failed:')
    expect(result.content).toContain('listen EPERM')
    expect(result.content).not.toContain('Network (allowlist proxy)')
    expect(web.hits).toEqual([])
  })

  it('ends the proxy with the command, also when it times out, and leaves nothing behind', async () => {
    const web = await origin()
    const root = tempDir()
    const ticks = join(root, 'ticks')
    const tool = createBashTool(
      baseOptions(root, { sandbox: allowlist('ok.example'), egress: toLocal(web.port) }),
    )
    const first = await run(tool, root, {
      command: `${FETCH('http://ok.example/')}; echo "$HTTP_PROXY"; echo "$TMPDIR"`,
    })
    expect(first.content).toContain('200 hello')
    const port = Number(/http:\/\/127\.0\.0\.1:(\d+)/.exec(first.content)?.[1])
    const timedOut = await run(tool, root, {
      command: `${ticker(ticks)} ${FETCH('http://ok.example/')}; echo "$TMPDIR"; sleep 30`,
      timeout_ms: 1500,
    })
    expect(timedOut.isError).toBe(true)
    expect(timedOut.content).toContain('allowed ok.example:80')
    expect(await hasStopped(ticks)).toBe(true)
    for (const content of [first.content, timedOut.content]) {
      const dir = /^\/.*wanli-sbx-.*$/m.exec(content)?.[0] as string
      expect(dir).toContain('wanli-sbx-')
      expect(existsSync(dir)).toBe(false)
    }
    // The relay of the first command is gone with it.
    await expect(
      new Promise((done, fail) => {
        connect({ host: '127.0.0.1', port }).once('connect', done).once('error', fail)
      }),
    ).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  })

  it('leaves the command without network, and says why, when the list cannot be read', async () => {
    const web = await origin()
    const root = tempDir()
    const sandbox = allowlist('ok.example', 'https://bad.example/x')
    const options = baseOptions(root, { sandbox })
    const result = await run(createBashTool(options), root, {
      command: `echo "proxy=\${HTTP_PROXY:-none}"; (exec 3<>/dev/tcp/127.0.0.1/${web.port}) 2>/dev/null && echo direct-open || echo direct-blocked`,
    })
    const status = await sandboxStatus(options)
    expect(result.content).toContain('proxy=none')
    expect(result.content).toContain('direct-blocked')
    expect(result.content).toContain('This command had no network')
    expect(result.content).toContain('sandbox.allowedDomains entry "https://bad.example/x"')
    expect(status.active).toBe(true)
    expect(status.networkUnavailable).toContain('https://bad.example/x')
  })

  it('leaves the command without network when the proxy cannot start', async () => {
    const root = tempDir()
    const backend = createSeatbeltBackend({ egress: { parentDir: join(root, 'missing') } })
    const request = {
      layout: { sandbox: allowlist('ok.example'), projectRoot: root, home: tempDir('wanli-home-') },
      env: { PATH: process.env.PATH ?? '' },
    }
    const launch = await backend.wrap(request, root, {
      file: 'bash',
      args: ['-c', 'true'],
      env: {},
    })
    expect(launch.ok).toBe(true)
    if (!launch.ok) return
    await launch.network?.finish()
    expect(launch.networkOff).toContain('the proxy could not start')
    expect(launch.env).not.toHaveProperty('HTTP_PROXY')
    expect(launch.args.join('\n')).not.toContain('network')
  })
})

describe.runIf(macos)('a Seatbelt sandbox that cannot be applied or does not hold', () => {
  const fake = (script: string): string => {
    const path = join(tempDir(), 'sandbox-exec')
    writeFileSync(path, `#!/bin/bash\n${script}\n`)
    chmodSync(path, 0o755)
    return path
  }
  /** Runs the command as it is: what a `sandbox-exec` that confines nothing would do. */
  const unconfined = 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"'

  async function refused(sandboxExecPath: string, sandbox: Partial<SandboxConfig> = {}) {
    const root = tempDir()
    const options = baseOptions(root, { sandbox: { ...workspaceWrite, ...sandbox } })
    const backend = createSeatbeltBackend({ sandboxExecPath })
    const result = await run(bashTool(options, backend), root, { command: 'echo ran > ran.txt' })
    const status = await backendStatus(options, backend)
    expect(result.isError).toBe(true)
    expect(existsSync(join(root, 'ran.txt'))).toBe(false)
    expect(status.active).toBe(false)
    return result.content
  }

  it('refuses when sandbox-exec is missing, and says how to run unconfined on purpose', async () => {
    const content = await refused(join(tempDir(), 'no-sandbox-exec'))
    expect(content).toContain('sandbox-exec was not found')
    expect(content).toContain('sandbox.mode: off')
  })

  it('refuses when sandbox-exec cannot apply the profile', async () => {
    const content = await refused(
      fake('echo "sandbox_apply: Operation not permitted" >&2; exit 71'),
    )
    expect(content).toContain('sandbox-exec could not start a sandbox')
    expect(content).toContain('sandbox_apply: Operation not permitted')
  })

  it('refuses when the profile is not in force', async () => {
    expect(await refused(fake(unconfined))).toContain('the profile is not in force')
  })

  it('refuses when a hidden path can still be read', async () => {
    const root = tempDir()
    const userHome = outsideDir('.hidden-')
    mkdirSync(join(userHome, '.ssh'))
    writeFileSync(join(userHome, '.ssh', 'id'), 'key\n')
    // Confines writes like the real one, and reads not at all.
    const leaky = fake(
      'args=(); while [ "$1" != -- ]; do if [ "$1" = -p ]; then args+=(-p "${2//(deny file-read\\*/(allow file-read*}"); shift 2; else args+=("$1"); shift; fi; done; exec /usr/bin/sandbox-exec "${args[@]}" "$@"',
    )
    const options = baseOptions(root, { sandbox: workspaceWrite, userHome })
    const backend = createSeatbeltBackend({ sandboxExecPath: leaky })
    const result = await run(bashTool(options, backend), root, { command: 'echo ran > ran.txt' })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/can be (listed|read) inside the sandbox/)
    expect(existsSync(join(root, 'ran.txt'))).toBe(false)
  })

  it('refuses when the check is interrupted', async () => {
    const root = tempDir()
    const backend = createSeatbeltBackend({ sandboxExecPath: fake('sleep 30') })
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 200)
    const probe = await backend.probe(
      {
        layout: { sandbox: workspaceWrite, projectRoot: root, home: tempDir('wanli-home-') },
        env: { PATH: process.env.PATH ?? '' },
      },
      stop.signal,
    )
    expect(probe.ok).toBe(false)
  })
})

describe.runIf(macos)('the Seatbelt profile', () => {
  const layout = (root: string, sandbox: Partial<SandboxConfig> = {}) => ({
    sandbox: { ...workspaceWrite, ...sandbox },
    projectRoot: root,
    home: tempDir('wanli-home-'),
  })
  const text = (built: ReturnType<typeof buildSeatbeltProfile>): string => {
    if (!built.ok) throw new Error(built.reason)
    return built.args[1] as string
  }

  it('denies everything by default and has no network rule without the network', () => {
    const root = tempDir()
    const profile = text(buildSeatbeltProfile(layout(root), root, { temp: tempDir() }))
    expect(profile.split('\n').slice(0, 2)).toEqual(['(version 1)', '(deny default)'])
    expect(profile).not.toContain('network')
    expect(profile).not.toContain('mach-lookup')
  })

  it('allows the one port of the proxy in allowlist mode, and the network only when it is on', () => {
    const root = tempDir()
    const temp = tempDir()
    const listed = text(
      buildSeatbeltProfile(layout(root, { allowedDomains: ['ok.example'] }), root, {
        temp,
        proxyPort: 4312,
      }),
    )
    expect(listed.match(/network.*/g)).toEqual(['network-outbound (remote ip "localhost:4312"))'])
    expect(text(buildSeatbeltProfile(layout(root, { network: true }), root, { temp }))).toContain(
      '(allow network*)',
    )
    expect(
      buildSeatbeltProfile(layout(root, { network: true }), root, { temp, proxyPort: 4312 }),
    ).toMatchObject({ ok: false })
  })

  it('has no path in its text: each one is a parameter', () => {
    const root = tempDir()
    const built = buildSeatbeltProfile(layout(root), root, { temp: tempDir() })
    if (!built.ok) throw new Error(built.reason)
    expect(built.args[1]).not.toContain(root.split('/').pop() as string)
    expect(
      built.args.some(
        (arg) => /^P\d+=.*/.test(arg) && arg.endsWith(root.split('/').pop() as string),
      ),
    ).toBe(true)
  })
})

const PROGRAM = `
const fs = require('node:fs')
const http = require('node:http')
const plan = JSON.parse(process.argv[1])
const out = { data: process.env.${SERVER_DATA_ENV}, scratch: process.env.TMPDIR, secret: process.env.WANLI_KEY ?? null, loader: process.env.LD_LIBRARY_PATH ?? null }
for (const [key, path] of Object.entries(plan.write ?? {})) {
  try { fs.writeFileSync(path === '$TMPDIR' ? process.env.TMPDIR + '/scratch.txt' : path, 'written'); out[key] = 'written' } catch (error) { out[key] = error.code }
}
for (const [key, path] of Object.entries(plan.read ?? {})) {
  try { out[key] = fs.readFileSync(path, 'utf8') } catch (error) { out[key] = error.code }
}
const fetches = Object.entries(plan.fetch ?? {}).map(([key, url]) => new Promise((done) => {
  const proxy = process.env.HTTP_PROXY
  const target = new URL(proxy ?? url)
  const request = http.request({
    host: target.hostname, port: target.port,
    path: proxy === undefined ? new URL(url).pathname : url,
    headers: { host: new URL(url).host, connection: 'close' },
  }, (response) => {
    let body = ''
    response.on('data', (chunk) => (body += chunk))
    response.on('end', () => { out[key] = response.statusCode + ' ' + body; done() })
  })
  request.on('error', (error) => { out[key] = 'unreachable ' + (error.code ?? error.message); done() })
  request.end()
}))
process.stdin.once('data', async (line) => {
  await Promise.all(fetches)
  process.stdout.write(JSON.stringify({ ...out, heard: String(line).trim() }) + '\\n')
  process.exit(0)
})
`

interface Plan {
  write?: Record<string, string>
  read?: Record<string, string>
  fetch?: Record<string, string>
}

describe.runIf(macos)('a server started in the Seatbelt sandbox', () => {
  function places() {
    const made = {
      project: tempDir('wanli-project-'),
      home: outsideDir('.server-home-'),
      userHome: outsideDir('.server-user-'),
      outside: outsideDir('.server-outside-'),
    }
    writeFileSync(join(made.project, 'readme.txt'), 'project file')
    return made
  }
  type Places = ReturnType<typeof places>

  function launcherOptions(at: Places, extra: Partial<ServerLauncherOptions> = {}) {
    return {
      sandbox: {},
      projectRoot: at.project,
      home: at.home,
      userHome: at.userHome,
      env: { PATH: process.env.PATH },
      hiddenEnv: ['WANLI_KEY'],
      ...extra,
    } satisfies ServerLauncherOptions
  }

  function start(at: Places, plan: Plan, sandbox: Partial<McpSandboxConfig> = {}): ServerStart {
    return {
      name: 'files',
      command: process.execPath,
      args: ['-e', PROGRAM, JSON.stringify(plan)],
      env: { PATH: process.env.PATH ?? '', NODE_NO_WARNINGS: '1' },
      cwd: at.project,
      sandbox: { ...defaultMcpSandbox(), ...sandbox },
    }
  }

  async function converse(launch: ServerLaunch): Promise<Record<string, string | null>> {
    if (!launch.ok) throw new Error(`refused: ${launch.reason}`)
    if (!('command' in launch)) throw new Error('expected a command to start')
    const { command } = launch
    const child = spawn(command.file, command.args, {
      cwd: command.cwd,
      env: command.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.stdin.write('hello\n')
    await new Promise((done) => child.on('close', done))
    await launch.release()
    try {
      return JSON.parse(stdout) as Record<string, string | null>
    } catch {
      throw new Error(`the program answered ${JSON.stringify(stdout)}; stderr: ${stderr}`)
    }
  }

  it('speaks over stdin and stdout, reads the project, and writes only its own data directory and $TMPDIR', async () => {
    const at = places()
    const launch = createServerLauncher(launcherOptions(at))
    const dataDir = join(at.home, 'mcp', 'files')
    writeFileSync(join(at.home, 'auth.json'), 'harness-secret')

    const answer = await converse(
      await launch(
        start(at, {
          read: { readme: join(at.project, 'readme.txt'), auth: join(at.home, 'auth.json') },
          write: {
            project: join(at.project, 'made.txt'),
            outside: join(at.outside, 'made.txt'),
            home: join(at.home, 'made.txt'),
            state: join(dataDir, 'state.json'),
            tmp: '/tmp/wanli-server-scratch.txt',
            own: '$TMPDIR',
          },
        }),
      ),
    )

    expect(answer).toMatchObject({
      heard: 'hello',
      data: dataDir,
      readme: 'project file',
      auth: 'EPERM',
      project: 'EPERM',
      outside: 'EPERM',
      home: 'EPERM',
      state: 'written',
      tmp: 'EPERM',
      own: 'written',
    })
    expect(existsSync(join(at.project, 'made.txt'))).toBe(false)
    expect(existsSync(join(at.outside, 'made.txt'))).toBe(false)
    expect(existsSync(join(at.home, 'made.txt'))).toBe(false)
    expect(readFileSync(join(dataDir, 'state.json'), 'utf8')).toBe('written')
    expect(answer.scratch).toContain('wanli-sbx-')
    expect(existsSync(answer.scratch as string)).toBe(false)

    const again = await converse(
      await launch(start(at, { read: { state: join(dataDir, 'state.json') } })),
    )
    expect(again.state).toBe('written')
  })

  it('keeps the data directories of two servers apart', async () => {
    const at = places()
    const other = join(at.home, 'mcp', 'other')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'state.json'), 'of-the-other')
    const answer = await converse(
      await createServerLauncher(launcherOptions(at))(
        start(at, {
          write: { other: join(other, 'made.txt') },
          read: { theirs: join(other, 'state.json') },
        }),
      ),
    )
    expect(answer).toMatchObject({ other: 'EPERM', theirs: 'EPERM' })
  })

  it('writes the directories of sandbox.writableRoots, and the project only when it is made writable', async () => {
    const at = places()
    const launch = createServerLauncher(launcherOptions(at))
    const plan: Plan = {
      write: { project: join(at.project, 'made.txt'), outside: join(at.outside, 'made.txt') },
    }
    const rooted = await converse(await launch(start(at, plan, { writableRoots: [at.outside] })))
    expect(rooted).toMatchObject({ project: 'EPERM', outside: 'written' })
    const open = await converse(await launch(start(at, plan, { projectWritable: true })))
    expect(open).toMatchObject({ project: 'written', outside: 'EPERM' })
  })

  it('hides credential paths of the user unless sandbox.readableRoots names them', async () => {
    const at = places()
    mkdirSync(join(at.userHome, '.ssh'))
    writeFileSync(join(at.userHome, '.ssh', 'id_test'), 'ssh-secret')
    const launch = createServerLauncher(launcherOptions(at))
    const plan: Plan = { read: { key: join(at.userHome, '.ssh', 'id_test') } }
    expect((await converse(await launch(start(at, plan)))).key).toBe('EPERM')
    const shown = await converse(
      await launch(start(at, plan, { readableRoots: [join(at.userHome, '.ssh')] })),
    )
    expect(shown.key).toBe('ssh-secret')
  })

  it('has no network by default and the host network with sandbox.network', async () => {
    const at = places()
    const web = await origin()
    const launch = createServerLauncher(launcherOptions(at))
    const plan: Plan = { fetch: { local: `http://127.0.0.1:${web.port}/` } }
    expect((await converse(await launch(start(at, plan)))).local).toMatch(/^unreachable/)
    const online = await converse(await launch(start(at, plan, { network: true })))
    expect(online.local).toContain(`200 hello from 127.0.0.1:${web.port}`)
  })

  it('reaches only the hosts of sandbox.allowedDomains, through the proxy', async () => {
    const at = places()
    const web = await origin()
    const launch = createServerLauncher(launcherOptions(at, { egress: toLocal(web.port) }))
    const answer = await converse(
      await launch(
        start(
          at,
          { fetch: { allowed: 'http://ok.example/', denied: 'http://evil.test/' } },
          { allowedDomains: ['ok.example'] },
        ),
      ),
    )
    expect(answer.allowed).toContain('200 hello from ok.example')
    expect(answer.denied).toMatch(/^403 /)
    expect(web.hits).toEqual(['GET ok.example/'])
  })

  it('is refused rather than started without the network it was promised', async () => {
    const at = places()
    const refusedLaunch = await createServerLauncher(launcherOptions(at))(
      start(at, {}, { allowedDomains: ['http://not a host/'] }),
    )
    expect(refusedLaunch).toEqual({
      ok: false,
      reason: expect.stringContaining('sandbox.allowedDomains cannot be applied'),
    })
  })

  it('does not hand the server the hidden variables, and starts one that sets a loader variable', async () => {
    const at = places()
    const launch = createServerLauncher(
      launcherOptions(at, { env: { PATH: process.env.PATH, WANLI_KEY: 'secret' } }),
    )
    const request = start(at, {})
    request.env.LD_LIBRARY_PATH = './lib'
    const answer = await converse(await launch(request))
    expect(answer).toMatchObject({ heard: 'hello', secret: null, loader: './lib' })
  })
})
