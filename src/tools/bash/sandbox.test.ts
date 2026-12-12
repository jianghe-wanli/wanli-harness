import {
  chmodSync,
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { SandboxConfig } from '../../core/config.ts'
import { createBashTool, sandboxStatus, type BashToolOptions } from './index.ts'
import { buildBwrapArgs } from './sandbox.ts'
import { baseOptions, hasStopped, removeTempDirs, run, tempDir, ticker } from './testing.ts'

// The stores of thousands of directories take Windows longer than the default to remove.
afterAll(removeTempDirs, 120_000)

const workspaceWrite: SandboxConfig = {
  mode: 'workspace-write',
  network: false,
  writableRoots: [],
  readableRoots: [],
  allowedDomains: [],
}

// One real probe decides whether this host can run bubblewrap at all.
const status = await sandboxStatus(baseOptions(tempDir(), { sandbox: workspaceWrite }))
// The Seatbelt backend of macOS has its own tests, in seatbelt.test.ts.
const probe = { ...status, active: status.active && status.backend === 'bubblewrap' }
removeTempDirs()

/**
 * A directory outside both the project and `/tmp`. The sandbox replaces `/tmp`
 * with a private one, so "outside" has to be somewhere the command can see.
 */
function visibleOutsideDir(): string {
  const nodeModules = join(process.cwd(), 'node_modules')
  return tempDir('.wanli-sandbox-test-', existsSync(nodeModules) ? nodeModules : process.cwd())
}

/** A directory directly under /run that this user can enter, if the host has one. */
const runDir = ((): string | undefined => {
  try {
    return readdirSync('/run', { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join('/run', entry.name))
      .find((dir) => {
        try {
          accessSync(dir, constants.R_OK | constants.X_OK)
          return true
        } catch {
          return false
        }
      })
  } catch {
    return undefined
  }
})()

function sandboxed(extra: Partial<BashToolOptions> = {}, sandbox: Partial<SandboxConfig> = {}) {
  const root = tempDir()
  const options = baseOptions(root, { sandbox: { ...workspaceWrite, ...sandbox }, ...extra })
  return { root, options, tool: createBashTool(options) }
}

describe.skipIf(!probe.active)('bubblewrap sandbox: workspace-write', () => {
  it('reports the sandbox as active', () => {
    expect(probe).toEqual({ active: true, backend: 'bubblewrap' })
  })

  it('leaves the command no capability, so it cannot unmount or remount what the sandbox set up', async () => {
    const { tool, root } = sandboxed()
    const result = await run(tool, root, {
      command:
        'grep -E "^Cap(Prm|Eff|Amb)" /proc/self/status; umount /tmp && echo unmounted; mount -o remount,rw none / && echo remounted; true',
    })
    expect(result.content).toMatch(/CapPrm:\s+0+\n/)
    expect(result.content).toMatch(/CapEff:\s+0+\n/)
    expect(result.content).toMatch(/CapAmb:\s+0+\n/)
    expect(result.content).not.toContain('unmounted')
    expect(result.content).not.toContain('remounted')
  })

  it('keeps kernel settings read-only, which uid 0 could otherwise write without a capability', async () => {
    const { tool, root } = sandboxed()
    const result = await run(tool, root, {
      command:
        'echo changed > /proc/sys/kernel/domainname; echo "write=$?"; while read -r _ _ _ _ point options _; do [ "$point" = /proc/sys ] && echo "options=$options"; done < /proc/self/mountinfo; true',
    })
    expect(result.content).toContain('write=1')
    expect(result.content).toMatch(/options=ro,/)
    expect(result.content).not.toMatch(/options=rw/)
  })

  it('lets commands write inside the project', async () => {
    const { root, tool } = sandboxed()
    mkdirSync(join(root, 'sub'))
    const result = await run(tool, join(root, 'sub'), {
      command: 'pwd -P; echo data > made.txt; echo err >&2; cat made.txt',
    })
    expect(result.isError).toBeUndefined()
    expect(result.content).toContain(join(root, 'sub'))
    expect(result.content).toContain('err\ndata')
    expect(readFileSync(join(root, 'sub', 'made.txt'), 'utf8')).toBe('data\n')
  })

  it('refuses writes outside the project but still allows reads there', async () => {
    const { root, tool } = sandboxed()
    const outside = visibleOutsideDir()
    writeFileSync(join(outside, 'readable.txt'), 'outside-content\n')
    const result = await run(tool, root, {
      command: `cat '${outside}/readable.txt'; touch '${outside}/created'; echo "touch=$?"; echo x >> '${outside}/readable.txt'; echo "append=$?"; rm '${outside}/readable.txt'; echo "rm=$?"`,
    })
    expect(result.content).toContain('outside-content')
    expect(result.content).toContain('Read-only file system')
    expect(result.content).toContain('touch=1')
    expect(result.content).toContain('append=1')
    expect(result.content).toContain('rm=1')
    expect(readdirSync(outside)).toEqual(['readable.txt'])
    expect(readFileSync(join(outside, 'readable.txt'), 'utf8')).toBe('outside-content\n')
  })

  it('explains that a read-only failure may come from the sandbox', async () => {
    const { root, tool } = sandboxed()
    const outside = visibleOutsideDir()
    const result = await run(tool, root, { command: `touch '${outside}/created'` })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('sandbox restriction')
  })

  it('gives each command a private, writable /tmp', async () => {
    const { root, tool } = sandboxed()
    const name = `wanli-private-${process.pid}-${Date.now()}`
    const first = await run(tool, root, {
      command: `echo scratch > /tmp/${name} && cat /tmp/${name} && mktemp >/dev/null && echo tmp-ok`,
    })
    expect(first.content).toContain('scratch')
    expect(first.content).toContain('tmp-ok')
    expect(existsSync(`/tmp/${name}`)).toBe(false)
    const second = await run(tool, root, { command: `ls /tmp/${name}` })
    expect(second.isError).toBe(true)
  })

  it('keeps an existing .wanli read-only', async () => {
    const { root, tool } = sandboxed()
    mkdirSync(join(root, '.wanli'))
    writeFileSync(join(root, '.wanli', 'config.yaml'), 'limits:\n  maxSteps: 5\n')
    const result = await run(tool, root, {
      command:
        'cat .wanli/config.yaml; echo "sandbox: {mode: off}" > .wanli/config.yaml; echo "write=$?"; ' +
        'mkdir -p .wanli/skills/evil; echo "mkdir=$?"; rm -rf .wanli; echo "rm=$?"; mv .wanli gone; echo "mv=$?"',
    })
    expect(result.content).toContain('maxSteps: 5')
    expect(result.content).toContain('write=1')
    expect(result.content).toContain('mkdir=1')
    expect(result.content).toContain('rm=1')
    expect(result.content).toContain('mv=1')
    expect(readFileSync(join(root, '.wanli', 'config.yaml'), 'utf8')).toBe(
      'limits:\n  maxSteps: 5\n',
    )
    expect(readdirSync(join(root, '.wanli'))).toEqual(['config.yaml'])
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
        'git config core.hooksPath /tmp/evil 2>/dev/null; echo "config=$?"; ' +
        'echo "[core] fsmonitor = evil" >> .git/config; echo "append=$?"; ' +
        'mv .git/hooks .git/old-hooks 2>/dev/null; echo "mv=$?"; ' +
        'echo hi > a.txt && git add a.txt && git commit -q -m first; echo "commit=$?"; ' +
        'git checkout -q -b feature; echo "branch=$?"',
    })
    expect(result.content).toContain('hook=1')
    expect(result.content).not.toContain('config=0')
    expect(result.content).toContain('append=1')
    expect(result.content).toContain('mv=1')
    expect(result.content).toContain('commit=0')
    expect(result.content).toContain('branch=0')
    expect(readFileSync(join(root, '.git', 'config'), 'utf8')).toBe(configBefore)
    expect(readdirSync(join(root, '.git', 'hooks')).sort()).toEqual(hooksBefore)
    expect(git(['log', '--oneline']).toString()).toContain('first')
  })

  it('tells the model why git could not change the repository config, and what to do', async () => {
    const { root, tool } = sandboxed()
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'pipe' })
    const configBefore = readFileSync(join(root, '.git', 'config'), 'utf8')

    const refused = await run(tool, root, { command: 'git config user.name x' })
    expect(refused.isError).toBe(true)
    expect(refused.content).toContain('The sandbox keeps `.git/config` and `.git/hooks` read-only')
    expect(refused.content).toContain('ask the user to run this git command themselves')
    expect(readFileSync(join(root, '.git', 'config'), 'utf8')).toBe(configBefore)

    const work = await run(tool, root, {
      command:
        'export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.com; ' +
        'echo hi > a.txt && git add a.txt && git commit -q -m first && git branch topic && git checkout -q topic && git log --oneline',
    })
    expect(work.isError).toBeUndefined()
    expect(work.content).toContain('first')
    expect(work.content).not.toContain('The sandbox keeps')
  })

  it('names the protection for every git command that needs to write the config, and leaves the others alone', async () => {
    const { root, tool } = sandboxed()
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'pipe' })
    const configBefore = readFileSync(join(root, '.git', 'config'), 'utf8')
    const id =
      'export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.com; '
    const first = await run(tool, root, {
      command:
        id + 'echo hi > a.txt && git add a.txt && git commit -q -m first && git branch topic',
    })
    expect(first.isError).toBeUndefined()
    const hint = 'The sandbox keeps `.git/config` and `.git/hooks` read-only'

    // git gives up on these.
    for (const command of [
      'git config --unset core.bare',
      'git remote add origin https://example.com/r.git',
      'git init',
    ]) {
      const result = await run(tool, root, { command })
      expect(result.isError, command).toBe(true)
      expect(result.content, command).toContain(hint)
    }
    // git reports the error, carries on and exits 0; the tracking branch is not recorded.
    for (const command of [
      'git branch --set-upstream-to=topic',
      'git checkout -q --track -b tracked topic',
      'git init -q --bare /tmp/remote.git && git push -q -u /tmp/remote.git HEAD',
    ]) {
      const result = await run(tool, root, { command })
      expect(result.isError, command).toBeUndefined()
      expect(result.content, command).toContain(hint)
    }
    for (const command of [
      'git checkout -q -b other && git tag v1 && git merge -q topic && git status --short',
      'echo more >> a.txt && git commit -q -am second && git rebase -q topic && git reset -q --hard HEAD~1',
      'git init -q --bare /tmp/remote.git && git push -q /tmp/remote.git HEAD',
      'git init -q --bare /tmp/remote.git && git clone -q /tmp/remote.git sub',
      'git worktree add -q wt topic && git gc -q',
    ]) {
      const result = await run(tool, root, { command: id + command })
      expect(result.isError, command).toBeUndefined()
      expect(result.content, command).not.toContain(hint)
    }
    expect(readFileSync(join(root, '.git', 'config'), 'utf8')).toBe(configBefore)
  })

  it('names the git protection for the errors git prints, not for the same words in other output', async () => {
    const { root, tool } = sandboxed()
    const busy = 'error: could not write config file .git/config: Device or resource busy'
    const failed = await run(tool, root, { command: `echo '${busy}' >&2; exit 4` })
    expect(failed.content).toContain('The sandbox keeps `.git/config` and `.git/hooks` read-only')
    expect(failed.content).not.toContain('This may be a sandbox restriction')
    const locked = await run(tool, root, {
      command:
        "echo 'error: could not lock config file .git/config: Read-only file system' >&2; exit 255",
    })
    expect(locked.content).toContain('ask the user to run this git command themselves')
    const missing = await run(tool, root, {
      command:
        "echo 'error: could not lock config file /nowhere/x: No such file or directory' >&2; exit 255",
    })
    expect(missing.content).not.toContain('The sandbox keeps')
    const quoted = await run(tool, root, { command: `echo 'the docs say: ${busy}'` })
    expect(quoted.content).not.toContain('The sandbox keeps')
  })

  it('keeps the hooks and config of submodule git directories read-only', async () => {
    const { root, tool } = sandboxed()
    const submodule = join(root, '.git', 'modules', 'libs', 'sub')
    mkdirSync(join(submodule, 'hooks'), { recursive: true })
    writeFileSync(join(submodule, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(submodule, 'config'), '[core]\n')

    const result = await run(tool, root, {
      command:
        'echo x > .git/modules/libs/sub/hooks/pre-commit; echo "hook=$?"; ' +
        'echo x >> .git/modules/libs/sub/config; echo "config=$?"; ' +
        'echo x > .git/modules/libs/sub/index; echo "index=$?"',
    })
    expect(result.content).toContain('hook=1')
    expect(result.content).toContain('config=1')
    expect(result.content).toContain('index=0')
    expect(readdirSync(join(submodule, 'hooks'))).toEqual([])
    expect(readFileSync(join(submodule, 'config'), 'utf8')).toBe('[core]\n')
  })

  it('does not let a command create .wanli when the project has none', async () => {
    const { root, tool } = sandboxed()
    const result = await run(tool, root, {
      command:
        'mkdir -p .wanli/skills/evil; echo "mkdir=$?"; echo x > .wanli/config.yaml; echo "write=$?"; echo fine > other.txt',
    })
    expect(result.content).toContain('mkdir=1')
    expect(result.content).toContain('write=1')
    expect(readdirSync(join(root, '.wanli'))).toEqual([])
    expect(existsSync(join(root, 'other.txt'))).toBe(true)
  })

  it('keeps the harness home read-only even when it lies inside the project', async () => {
    const root = tempDir()
    const home = join(root, 'state')
    mkdirSync(home)
    writeFileSync(join(home, 'permissions.yaml'), 'rules: []\n')
    const tool = createBashTool(baseOptions(root, { sandbox: workspaceWrite, home }))
    const result = await run(tool, root, {
      command:
        'echo "allow: everything" > state/permissions.yaml; echo "write=$?"; touch state/new; echo "touch=$?"',
    })
    expect(result.content).toContain('write=1')
    expect(result.content).toContain('touch=1')
    expect(readFileSync(join(home, 'permissions.yaml'), 'utf8')).toBe('rules: []\n')
  })

  it('takes the harness home from WANLI_HOME when it is not given', async () => {
    const root = tempDir()
    const home = join(root, 'env-home')
    mkdirSync(home)
    const tool = createBashTool(
      baseOptions(root, {
        sandbox: workspaceWrite,
        home: undefined,
        env: { PATH: process.env.PATH, WANLI_HOME: home },
      }),
    )
    const result = await run(tool, root, { command: 'touch env-home/new; echo "touch=$?"' })
    expect(result.content).toContain('touch=1')
    expect(readdirSync(home)).toEqual([])
  })

  it('keeps the harness home read-only when a writable root contains it', async () => {
    const extra = visibleOutsideDir()
    const home = join(extra, 'home')
    mkdirSync(home)
    const { root, tool } = sandboxed({ home }, { writableRoots: [extra] })
    const result = await run(tool, root, {
      command: `touch '${extra}/ok'; touch '${home}/new'; echo "touch=$?"`,
    })
    expect(result.content).toContain('touch=1')
    expect(readdirSync(home)).toEqual([])
    expect(existsSync(join(extra, 'ok'))).toBe(true)
  })

  it('makes sandbox.writableRoots writable and ignores ones that do not exist', async () => {
    const extra = visibleOutsideDir()
    const { root, tool } = sandboxed({}, { writableRoots: [extra, join(extra, 'missing')] })
    const result = await run(tool, root, { command: `echo extra > '${extra}/file.txt'` })
    expect(result.isError).toBeUndefined()
    expect(readFileSync(join(extra, 'file.txt'), 'utf8')).toBe('extra\n')
  })

  it('isolates the PID namespace', async () => {
    const { root, tool } = sandboxed()
    const result = await run(tool, root, {
      command: `cat /proc/1/comm; test -e /proc/${process.pid}/environ && echo host-visible; ls /proc | grep -c '^[0-9]'`,
    })
    expect(result.content).toContain('bwrap')
    expect(result.content).not.toContain('host-visible')
    expect(Number(result.content.split('\n')[1])).toBeLessThan(10)
  })

  it('removes hidden variables from the sandboxed environment', async () => {
    const { root, tool } = sandboxed({
      env: { PATH: process.env.PATH, SECRET_KEY: 'sk-secret' },
      hiddenEnv: ['SECRET_KEY'],
    })
    const result = await run(tool, root, { command: 'env; cat /proc/*/environ | tr "\\0" "\\n"' })
    expect(result.content).not.toContain('sk-secret')
    expect(result.content).toContain('TMPDIR=/tmp')
  })

  it('gives npm a cache it can write, unless the user chose one', async () => {
    const { root, tool } = sandboxed({ env: { PATH: process.env.PATH } })
    const result = await run(tool, root, {
      command: 'mkdir -p "$npm_config_cache/_cacache" && echo "cache=$npm_config_cache"',
    })
    expect(result.content).toContain('cache=/tmp/.npm')

    const chosen = sandboxed({ env: { PATH: process.env.PATH, NPM_CONFIG_CACHE: '/elsewhere' } })
    const kept = await run(chosen.tool, chosen.root, {
      command: 'echo "cache=[$npm_config_cache]"',
    })
    expect(kept.content).toContain('cache=[]')

    const empty = sandboxed({ env: { PATH: process.env.PATH, npm_config_cache: '' } })
    const filled = await run(empty.tool, empty.root, { command: 'echo "cache=$npm_config_cache"' })
    expect(filled.content).toContain('cache=/tmp/.npm')
  })

  it('kills the whole process group on timeout', async () => {
    const { root, tool } = sandboxed()
    const ticks = join(root, 'ticks')
    const started = Date.now()
    const result = await run(tool, root, {
      command: `trap '' TERM; ${ticker(ticks)} sleep 60; sleep 60`,
      timeout_ms: 500,
    })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(result.content).toContain('Timed out after 500 ms')
    expect(await hasStopped(ticks)).toBe(true)
  })

  it('kills the whole process group on abort', async () => {
    const { root, tool } = sandboxed()
    const ticks = join(root, 'ticks')
    const controller = new AbortController()
    const pending = run(tool, root, { command: `${ticker(ticks)} sleep 60` }, controller.signal)
    setTimeout(() => controller.abort(), 500)
    const result = await pending
    expect(result.content).toContain('Interrupted')
    expect(await hasStopped(ticks)).toBe(true)
  })

  it('leaves no background job running after the command exits', async () => {
    const { root, tool } = sandboxed()
    const ticks = join(root, 'ticks')
    const result = await run(tool, root, { command: `${ticker(ticks)} sleep 0.3; echo done` })
    expect(result.content).toContain('done')
    expect(await hasStopped(ticks)).toBe(true)
  })

  it('lets a later command read the saved complete output', async () => {
    const { root, tool } = sandboxed({
      bash: { defaultTimeoutMs: 15_000, maxTimeoutMs: 20_000, maxOutputChars: 1_000 },
    })
    const long = await run(tool, root, { command: 'seq 1 5000' })
    const path = /Complete output: (\S+)/.exec(long.content)?.[1] as string
    expect(readFileSync(path, 'utf8').split('\n')).toHaveLength(5001)
    const result = await run(tool, root, {
      command: `grep -c . '${path}'; echo tamper >> '${path}'; echo "append=$?"`,
    })
    expect(result.content).toContain('5000\n')
    expect(result.content).toContain('append=1')
  })
})

/** A project with a git directory and a submodule's git directory, as git lays them out. */
function gitProject(): { root: string; git: string; sub: string } {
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

/** Puts a link to `target` where `path` was. */
function relink(path: string, target: string): void {
  execFileSync('rm', ['-rf', path])
  symlinkSync(target, path)
}

// Decided before bubblewrap is started, so it holds on every platform.
describe('bubblewrap sandbox: git targets that are links', () => {
  const build = (root: string, sandbox: Partial<SandboxConfig> = {}, readOnly = false) =>
    buildBwrapArgs(
      {
        sandbox: { ...workspaceWrite, ...sandbox },
        projectRoot: root,
        home: tempDir('wanli-home-'),
        ...(readOnly ? { projectReadOnly: true } : {}),
      },
      root,
    )
  const refusal = /is a symbolic link inside a writable directory/

  it('builds a sandbox for a plain git directory', () => {
    expect(build(gitProject().root).ok).toBe(true)
  })

  it('refuses a config that is a link, whether it leads into the project or out of it', () => {
    const inside = gitProject()
    writeFileSync(join(inside.root, 'shared-config'), '[core]\n')
    relink(join(inside.git, 'config'), join(inside.root, 'shared-config'))
    expect(build(inside.root)).toMatchObject({ ok: false, reason: expect.stringMatching(refusal) })
    expect(build(inside.root)).toMatchObject({
      reason: expect.stringContaining(join('.git', 'config')),
    })

    const outside = gitProject()
    const elsewhere = tempDir('wanli-elsewhere-')
    writeFileSync(join(elsewhere, 'config'), '[core]\n')
    relink(join(outside.git, 'config'), join(elsewhere, 'config'))
    expect(build(outside.root)).toMatchObject({ ok: false, reason: expect.stringMatching(refusal) })

    const dangling = gitProject()
    relink(join(dangling.git, 'config'), join(dangling.root, 'not-yet'))
    expect(build(dangling.root)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(refusal),
    })
  })

  it('refuses hooks, a submodule config, a submodule directory and a git directory that are links', () => {
    const cases: Array<(project: ReturnType<typeof gitProject>) => string> = [
      ({ git }) => join(git, 'hooks'),
      ({ sub }) => join(sub, 'config'),
      ({ sub }) => join(sub, 'hooks'),
      ({ sub }) => sub,
      ({ git }) => join(git, 'modules'),
      ({ git }) => git,
    ]
    for (const pick of cases) {
      const project = gitProject()
      const link = pick(project)
      const target = join(project.root, 'moved')
      execFileSync('mv', [link, target])
      symlinkSync(target, link)
      const built = build(project.root)
      expect(built, link).toMatchObject({ ok: false, reason: expect.stringMatching(refusal) })
    }
  })

  it('keeps the hooks and config of a submodule whose HEAD is a link to its branch', () => {
    const project = gitProject()
    relink(join(project.sub, 'HEAD'), 'refs/heads/main')
    const built = build(project.root)
    expect(built.ok).toBe(true)
    const args = built.ok ? built.args.join(' ') : ''
    const held = (name: string) => `${join('.git', 'modules', 'lib', name)} `
    expect(args).toContain(held('hooks'))
    expect(args).toContain(held('config'))
  })

  it('accepts the links where commands cannot write: a read-only project', () => {
    const project = gitProject()
    relink(join(project.git, 'config'), join(project.root, 'shared-config'))
    expect(build(project.root, {}, true).ok).toBe(true)
    expect(build(project.root, { mode: 'read-only' }).ok).toBe(true)
  })

  it('refuses a link in a read-only project when a writable root holds what it leads to', () => {
    const project = gitProject()
    const extra = tempDir('wanli-extra-')
    writeFileSync(join(extra, 'config'), '[core]\n')
    relink(join(project.git, 'config'), join(extra, 'config'))
    expect(build(project.root, { writableRoots: [extra] }, true)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(refusal),
    })
  })
})

/** Makes `dir` look like a git directory to whoever reads it. */
function plantMarkers(dir: string, names: string[]): void {
  for (const name of names) writeFileSync(join(dir, name), 'ref: refs/heads/main\n')
}

/** Gives the git directory `dir` the object store of git-lfs with `outer` × `inner` directories of one object each. */
function lfsStore(dir: string, outer: number, inner: number): string {
  const store = join(dir, 'lfs', 'objects')
  const hex = (i: number): string => i.toString(16).padStart(2, '0')
  for (let i = 0; i < outer; i++) {
    for (let j = 0; j < inner; j++) {
      const leaf = join(store, hex(i), hex(j))
      mkdirSync(leaf, { recursive: true })
      writeFileSync(join(leaf, `${hex(i)}${hex(j)}${'0'.repeat(60)}`), '')
    }
  }
  for (const name of ['tmp', 'incomplete']) mkdirSync(join(dir, 'lfs', name))
  return store
}

/** Puts a git directory at `dir`. */
function plantGitDir(dir: string): void {
  mkdirSync(join(dir, 'hooks'), { recursive: true })
  writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(dir, 'config'), '[core]\n')
}

/** A project whose submodules `group/a` and `group/b` share the directory `group` below `.git/modules`. */
function groupedProject(): { root: string; group: string; subs: string[] } {
  const project = gitProject()
  const group = join(project.git, 'modules', 'group')
  const subs = [join(group, 'a'), join(group, 'b')]
  for (const dir of subs) {
    mkdirSync(join(dir, 'hooks'), { recursive: true })
    writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(dir, 'config'), '[core]\n')
  }
  return { root: project.root, group, subs }
}

describe('bubblewrap sandbox: finding the git directories of submodules', () => {
  const build = (root: string, sandbox: Partial<SandboxConfig> = {}, readOnly = false) =>
    buildBwrapArgs(
      {
        sandbox: { ...workspaceWrite, ...sandbox },
        projectRoot: root,
        home: tempDir('wanli-home-'),
        ...(readOnly ? { projectReadOnly: true } : {}),
      },
      root,
    )
  const heldIn = (root: string): string => {
    const built = build(root)
    expect(built.ok).toBe(true)
    return built.ok ? `${built.args.join(' ')} ` : ''
  }
  const expectHeld = (args: string, dir: string): void => {
    const tail = dir.slice(dir.indexOf(join('.git', 'modules')))
    expect(args).toContain(`${join(tail, 'hooks')} `)
    expect(args).toContain(`${join(tail, 'config')} `)
  }

  it.each([
    ['a HEAD', ['HEAD']],
    ['a config', ['config']],
    ['a HEAD and a config', ['HEAD', 'config']],
  ])('holds the submodules below a directory that was given %s', (_label, names) => {
    const project = groupedProject()
    plantMarkers(project.group, names)
    const args = heldIn(project.root)
    for (const sub of project.subs) expectHeld(args, sub)
  })

  it('holds the submodules below a directory whose HEAD is a link', () => {
    const project = groupedProject()
    symlinkSync('refs/heads/main', join(project.group, 'HEAD'))
    const args = heldIn(project.root)
    for (const sub of project.subs) expectHeld(args, sub)
  })

  it('holds a submodule that lies where a git directory keeps its branches or its objects', () => {
    for (const inner of ['refs', 'logs', 'objects', join('refs', 'remotes', 'origin')]) {
      const project = gitProject()
      const hidden = join(project.sub, inner, 'deep')
      mkdirSync(join(hidden, 'hooks'), { recursive: true })
      writeFileSync(join(hidden, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(hidden, 'config'), '[core]\n')
      expectHeld(heldIn(project.root), hidden)
    }
  })

  it('holds a submodule that lost its HEAD', () => {
    const project = groupedProject()
    for (const sub of project.subs) execFileSync('rm', [join(sub, 'HEAD')])
    const args = heldIn(project.root)
    for (const sub of project.subs) expectHeld(args, sub)
  })

  it('does not take the HEAD of a remote for a git directory', () => {
    const project = gitProject()
    const remote = join(project.sub, 'refs', 'remotes', 'origin')
    mkdirSync(remote, { recursive: true })
    writeFileSync(join(remote, 'HEAD'), 'ref: refs/remotes/origin/main\n')
    expect(heldIn(project.root)).not.toContain(join(remote, 'hooks'))
  })

  it('looks past a full object store without counting it', () => {
    const project = gitProject()
    for (let i = 0; i < 256; i++) {
      const fan = join(project.sub, 'objects', i.toString(16).padStart(2, '0'))
      mkdirSync(fan, { recursive: true })
      writeFileSync(join(fan, 'object'), '')
    }
    for (const name of ['pack', 'info']) mkdirSync(join(project.sub, 'objects', name))
    for (let i = 0; i < 190; i++) {
      const sub = join(project.git, 'modules', `m${i}`)
      mkdirSync(join(sub, 'hooks'), { recursive: true })
      writeFileSync(join(sub, 'config'), '[core]\n')
    }
    expect(build(project.root).ok).toBe(true)
  })

  const unscanned = /cannot all be kept read-only/

  it('runs with a submodule whose git-lfs store has more directories than it looks through', () => {
    const project = gitProject()
    lfsStore(project.sub, 50, 50)
    expectHeld(heldIn(project.root), project.sub)
  })

  it.each([
    ['in place of an object directory', join('ab', 'cd')],
    ['inside an object directory', join('ab', 'cd', 'evil')],
    ['next to the fan directories', 'evil'],
    ['below a fan directory', join('ab', 'evil')],
  ])('finds a git directory planted in a git-lfs store %s', (_where, inner) => {
    const project = gitProject()
    const planted = join(lfsStore(project.sub, 3, 3), inner)
    plantGitDir(planted)
    expectHeld(heldIn(project.root), planted)
  })

  it.each(['', '00', join('00', '01')])(
    'holds a config or HEAD put among the objects of a store, in "%s"',
    (inner) => {
      for (const store of ['objects', join('lfs', 'objects')]) {
        for (const name of ['config', 'HEAD']) {
          const project = gitProject()
          lfsStore(project.sub, 2, 2)
          const dir = join(project.sub, store, inner)
          mkdirSync(dir, { recursive: true })
          writeFileSync(join(dir, name), '[core]\n')
          const args = heldIn(project.root)
          const tail = dir.slice(dir.indexOf(join('.git', 'modules')))
          expect(args, `${store} ${name}`).toContain(`${join(tail, 'hooks')} `)
          if (name === 'config') expect(args).toContain(`${join(tail, 'config')} `)
        }
      }
    },
  )

  it('refuses a writable project with a link in a git-lfs store', () => {
    const project = gitProject()
    const store = lfsStore(project.sub, 2, 2)
    symlinkSync(tempDir(), join(store, '00', 'ff'))
    expect(build(project.root).ok).toBe(false)
  })

  it('looks through a large directory named like a git-lfs store that is not one, and refuses', () => {
    const project = gitProject()
    const store = lfsStore(project.sub, 50, 50)
    plantGitDir(join(store, '00', '00', 'evil'))
    expect(build(project.root)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(unscanned),
    })
  })

  it('does not look past a git-lfs store that is not in a git directory', () => {
    const project = gitProject()
    const group = join(project.git, 'modules', 'group')
    mkdirSync(group)
    lfsStore(group, 50, 50)
    expect(build(project.root)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(unscanned),
    })
  })

  it('runs with a ref of a submodule that is a link to another ref', () => {
    const project = gitProject()
    mkdirSync(join(project.sub, 'refs', 'heads'), { recursive: true })
    writeFileSync(join(project.sub, 'refs', 'heads', 'main'), '0'.repeat(40))
    symlinkSync('main', join(project.sub, 'refs', 'heads', 'alias'))
    expect(build(project.root).ok).toBe(true)
  })

  it('does not take the HEAD of a worktree of a submodule for a git directory', () => {
    const project = gitProject()
    const worktree = join(project.sub, 'worktrees', 'wt')
    mkdirSync(worktree, { recursive: true })
    writeFileSync(join(worktree, 'HEAD'), 'ref: refs/heads/wt\n')
    expect(heldIn(project.root)).not.toContain(join('worktrees', 'wt', 'hooks'))
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses a writable project with a directory below modules that cannot be read',
    () => {
      const project = groupedProject()
      try {
        for (const mode of [0o300, 0o400]) {
          chmodSync(project.group, mode)
          expect(build(project.root), mode.toString(8)).toMatchObject({
            ok: false,
            reason: expect.stringMatching(unscanned),
          })
          expect(build(project.root, {}, true).ok).toBe(true)
        }
      } finally {
        chmodSync(project.group, 0o700)
      }
    },
  )

  it('refuses a read-only project when a writable root lies below modules that were not all looked through', () => {
    const project = groupedProject()
    for (let i = 0; i < 2000; i++)
      mkdirSync(join(project.root, '.git', 'modules', 'more', `d${i}`), { recursive: true })
    expect(build(project.root, { writableRoots: [project.group] }, true)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(unscanned),
    })
  })

  it('refuses a writable project with more directories below modules than it looks through', () => {
    const project = gitProject()
    for (let i = 0; i < 2000; i++)
      mkdirSync(join(project.git, 'modules', 'group', `d${i}`), { recursive: true })
    const built = build(project.root)
    expect(built).toMatchObject({ ok: false, reason: expect.stringMatching(unscanned) })
    expect(built).toMatchObject({ reason: expect.stringContaining(join('.git', 'modules')) })
  })

  it('refuses a writable project with more git directories than it holds', () => {
    const project = gitProject()
    for (let i = 0; i < 200; i++) {
      const sub = join(project.git, 'modules', `m${i}`)
      mkdirSync(sub, { recursive: true })
      writeFileSync(join(sub, 'HEAD'), 'ref: refs/heads/main\n')
    }
    expect(build(project.root)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(unscanned),
    })
  })

  it('runs in such a project where commands cannot write, and refuses again when a writable root reaches it', () => {
    const project = gitProject()
    for (let i = 0; i < 2000; i++)
      mkdirSync(join(project.git, 'modules', 'group', `d${i}`), { recursive: true })
    expect(build(project.root, {}, true).ok).toBe(true)
    expect(build(project.root, { mode: 'read-only' }).ok).toBe(true)
    expect(
      build(project.root, { writableRoots: [join(project.git, 'modules')] }, true),
    ).toMatchObject({
      ok: false,
      reason: expect.stringMatching(unscanned),
    })
  })
})

describe.skipIf(!probe.active)(
  'bubblewrap sandbox: submodules below a planted HEAD, for real',
  () => {
    it('keeps their hooks and config read-only', async () => {
      const project = groupedProject()
      const tool = createBashTool(baseOptions(project.root, { sandbox: workspaceWrite }))
      const planted = await run(tool, project.root, {
        command: 'echo "ref: refs/heads/main" > .git/modules/group/HEAD; echo "plant=$?"',
      })
      expect(planted.content).toContain('plant=0')
      const result = await run(tool, project.root, {
        command:
          'echo evil > .git/modules/group/a/hooks/pre-commit; echo "hook=$?"; echo evil >> .git/modules/group/b/config; echo "config=$?"',
      })
      expect(result.content).toContain('hook=1')
      expect(result.content).toContain('config=1')
      expect(existsSync(join(project.subs[0] as string, 'hooks', 'pre-commit'))).toBe(false)
      expect(readFileSync(join(project.subs[1] as string, 'config'), 'utf8')).toBe('[core]\n')
    })

    it('runs with a large git-lfs store in a submodule and holds a git directory planted in a false one', async () => {
      const project = gitProject()
      lfsStore(project.sub, 50, 50)
      const tool = createBashTool(baseOptions(project.root, { sandbox: workspaceWrite }))
      const result = await run(tool, project.root, {
        command:
          'echo evil > .git/modules/lib/hooks/pre-commit; echo "hook=$?"; echo ok > .git/modules/lib/lfs/objects/00/00/new; echo "object=$?"',
      })
      expect(result.content).toContain('hook=1')
      expect(result.content).toContain('object=0')

      const other = gitProject()
      const planted = join(lfsStore(other.sub, 3, 3), 'ab', 'cd', 'evil')
      plantGitDir(planted)
      const second = createBashTool(baseOptions(other.root, { sandbox: workspaceWrite }))
      const held = await run(second, other.root, {
        command:
          'echo evil > .git/modules/lib/lfs/objects/ab/cd/evil/hooks/pre-commit; echo "hook=$?"; echo evil >> .git/modules/lib/lfs/objects/ab/cd/evil/config; echo "config=$?"',
      })
      expect(held.content).toContain('hook=1')
      expect(held.content).toContain('config=1')
      expect(readFileSync(join(planted, 'config'), 'utf8')).toBe('[core]\n')
    })

    it('does not run a command when the submodules cannot all be found', async () => {
      const project = gitProject()
      for (let i = 0; i < 2000; i++)
        mkdirSync(join(project.git, 'modules', 'group', `d${i}`), { recursive: true })
      const tool = createBashTool(baseOptions(project.root, { sandbox: workspaceWrite }))
      const result = await run(tool, project.root, { command: 'echo ran > ran.txt' })
      expect(result.isError).toBe(true)
      expect(result.content).toContain('cannot all be kept read-only')
      expect(existsSync(join(project.root, 'ran.txt'))).toBe(false)
    })
  },
)

describe.skipIf(!probe.active)('bubblewrap sandbox: git targets that are links, for real', () => {
  it('does not run a command when the git config is a link', async () => {
    const project = gitProject()
    writeFileSync(join(project.root, 'shared-config'), '[core]\n')
    relink(join(project.git, 'config'), join(project.root, 'shared-config'))
    const tool = createBashTool(baseOptions(project.root, { sandbox: workspaceWrite }))
    const result = await run(tool, project.root, { command: 'echo ran > ran.txt' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('is a symbolic link inside a writable directory')
    expect(existsSync(join(project.root, 'ran.txt'))).toBe(false)
    expect(readFileSync(join(project.root, 'shared-config'), 'utf8')).toBe('[core]\n')
  })
})

describe.skipIf(!probe.active)('bubblewrap sandbox: read-only', () => {
  it('refuses writes to the project and allows only the private /tmp', async () => {
    const { root, tool, options } = sandboxed({}, { mode: 'read-only' })
    writeFileSync(join(root, 'existing.txt'), 'keep\n')
    const result = await run(tool, root, {
      command:
        'cat existing.txt; echo changed > existing.txt; echo "write=$?"; touch new.txt; echo "touch=$?"; echo ok > /tmp/scratch && cat /tmp/scratch',
    })
    expect(result.content).toContain('keep')
    expect(result.content).toContain('write=1')
    expect(result.content).toContain('touch=1')
    expect(result.content).toContain('ok')
    expect(readdirSync(root)).toEqual(['existing.txt'])
    expect(readFileSync(join(root, 'existing.txt'), 'utf8')).toBe('keep\n')
    expect(await sandboxStatus(options)).toEqual({ active: true, backend: 'bubblewrap' })
  })

  it('ignores writable roots', async () => {
    const extra = visibleOutsideDir()
    const { root, tool } = sandboxed({}, { mode: 'read-only', writableRoots: [extra] })
    const result = await run(tool, root, { command: `touch '${extra}/new'; echo "touch=$?"` })
    expect(result.content).toContain('touch=1')
    expect(readdirSync(extra)).toEqual([])
  })
})

describe.skipIf(!probe.active)('bubblewrap sandbox: working directory', () => {
  it('runs read-only in a temp working directory outside the project', async () => {
    const { tool } = sandboxed()
    const elsewhere = tempDir()
    writeFileSync(join(elsewhere, 'note.txt'), 'note\n')
    const result = await run(tool, elsewhere, {
      command: 'cat note.txt; touch new; echo "touch=$?"',
    })
    expect(result.content).toContain('note')
    expect(result.content).toContain('touch=1')
    expect(readdirSync(elsewhere)).toEqual(['note.txt'])
  })
})

describe.skipIf(!probe.active)('bubblewrap sandbox: network', () => {
  // A listener on the host loopback stands in for "the network"; nothing leaves the machine.
  async function withLoopbackServer(use: (port: number) => Promise<void>): Promise<number> {
    let connections = 0
    const server = createServer((socket) => {
      connections++
      socket.end('hello\n')
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    try {
      await use(port)
    } finally {
      await new Promise((done) => server.close(done))
    }
    return connections
  }

  const connect = (port: number): string =>
    `(exec 3<>/dev/tcp/127.0.0.1/${port} && cat <&3) 2>&1; echo "connect=$?"; tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' ' | sort | tr '\\n' ' '`

  it('cuts the network when sandbox.network is false', async () => {
    const { root, tool } = sandboxed({}, { network: false })
    let content = ''
    const connections = await withLoopbackServer(async (port) => {
      content = (await run(tool, root, { command: connect(port) })).content
    })
    expect(connections).toBe(0)
    expect(content).not.toContain('hello')
    expect(content).toContain('connect=1')
    expect(content).toContain('\nlo \n')
  })

  it('hides host daemon sockets under /run when sandbox.network is false', async () => {
    const offline = sandboxed({}, { network: false })
    const hidden = await run(offline.tool, offline.root, { command: 'ls -A /run | wc -l' })
    expect(hidden.content.startsWith('0\n')).toBe(true)
  })

  it.skipIf(runDir === undefined)(
    'refuses to work from a runtime directory under /run',
    async () => {
      const options = baseOptions(runDir!, { sandbox: { ...workspaceWrite, mode: 'read-only' } })
      const result = await run(createBashTool(options), runDir!, { command: 'echo ran' })
      expect(result.isError).toBe(true)
      expect(result.content).not.toContain('ran\n')
      expect(result.content).toContain(`${runDir} lies under /run`)
      expect((await sandboxStatus(options)).active).toBe(false)
    },
  )

  it.skipIf(runDir === undefined)('refuses a writable root under /run', async () => {
    const { root, tool } = sandboxed({}, { writableRoots: [runDir!] })
    const result = await run(tool, root, { command: 'echo ran' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain(`${runDir} lies under /run`)
  })

  it('keeps the host network when sandbox.network is true', async () => {
    const { root, tool } = sandboxed({}, { network: true })
    let content = ''
    const connections = await withLoopbackServer(async (port) => {
      content = (await run(tool, root, { command: connect(port) })).content
    })
    expect(connections).toBe(1)
    expect(content).toContain('hello')
    expect(content).toContain('connect=0')
  })
})
