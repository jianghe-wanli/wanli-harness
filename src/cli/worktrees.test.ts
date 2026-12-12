import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolvePaths } from '../core/config.ts'
import { removeTempDir } from '../testing/temp.ts'
import { main } from './index.ts'
import { worktreesCommand } from './worktrees.ts'
import { openWorktreeJanitor } from '../app.ts'

let root: string
let cwd: string
let env: Record<string, string | undefined>
let worktrees: string

const git = (args: string[], author = 't'): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: author,
      GIT_AUTHOR_EMAIL: `${author}@localhost`,
      GIT_COMMITTER_NAME: author,
      GIT_COMMITTER_EMAIL: `${author}@localhost`,
    },
  }).trim()

async function wanli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const code = await main(['worktrees', ...argv], { stdout, stderr, env, cwd })
  return { code, out: String(stdout.read() ?? ''), err: String(stderr.read() ?? '') }
}

/** A result branch as a subagent run leaves it. */
function resultBranch(id: string): string {
  const tree = git(['rev-parse', 'HEAD^{tree}'])
  const commit = git(['commit-tree', tree, '-p', 'HEAD', '-m', 'wanli subagent: tidy up'], 'wanli')
  git(['branch', `wanli/task-${id}`, commit])
  return commit
}

/** A worktree as a killed run leaves it, owned by process `pid`. */
function leftover(id: string, pid: number | undefined): string {
  const path = join(worktrees, id)
  mkdirSync(worktrees, { recursive: true })
  git(['worktree', 'add', '-q', '--detach', path])
  if (pid !== undefined) {
    writeFileSync(
      join(worktrees, `${id}.lock`),
      JSON.stringify({
        pid,
        host: hostname(),
        acquiredAt: '2026-01-01T00:00:00Z',
        token: 'b'.repeat(32),
      }),
    )
  }
  return path
}

function deadPid(): number {
  const child = execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], {
    encoding: 'utf8',
  })
  return Number(child.trim())
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wanli-worktrees-cli-'))
  cwd = join(root, 'project')
  mkdirSync(cwd)
  env = { ...process.env, WANLI_HOME: join(root, 'home') }
  git(['init', '-q', '-b', 'main'])
  git(['config', 'core.autocrlf', 'false'])
  writeFileSync(join(cwd, 'a.txt'), 'a\n')
  git(['add', '-A'])
  git(['commit', '-q', '-m', 'first'])
  const paths = resolvePaths({ cwd, env })
  worktrees = join(`${paths.home}-worktrees`, basename(paths.projectStateDir))
})

afterEach(() => {
  removeTempDir(root)
})

describe('wanli worktrees', () => {
  it('lists nothing in a fresh project, as list and as the bare command', async () => {
    for (const argv of [[], ['list']]) {
      const { code, out } = await wanli(...argv)
      expect(code).toBe(0)
      expect(out).toMatch(/^No subagent worktrees in .* and no wanli\/task-\* branches\.\n$/)
    }
    expect((await wanli('prune')).out).toBe('Nothing to prune.\n')
  })

  it('lists a branch and keeps it until prune --force', async () => {
    const commit = resultBranch('0123abcd')
    const listed = await wanli('list')
    expect(listed.out).toContain(
      `wanli/task-0123abcd  ${commit.slice(0, 12)}  wanli subagent: tidy up`,
    )
    expect(listed.out).toContain('kept by prune, removed by prune --force')

    const kept = await wanli('prune')
    expect(kept.code).toBe(0)
    expect(kept.out).toMatch(/^kept {4}wanli\/task-0123abcd: /)
    expect(kept.out).toContain('prune --force also removes')
    expect(git(['branch', '--list', 'wanli/*'])).toContain('wanli/task-0123abcd')

    const forced = await wanli('prune', '--force')
    expect(forced.out).toBe(`removed wanli/task-0123abcd (was ${commit.slice(0, 12)})\n`)
    expect(git(['branch', '--list', 'wanli/*'])).toBe('')
  })

  it('removes the worktree of a process that is gone', async () => {
    const path = leftover('0a0a0a0a', deadPid())
    expect((await wanli('list')).out).toContain('0a0a0a0a  prune removes it')
    const { code, out } = await wanli('prune')
    expect(code).toBe(0)
    expect(out).toBe(`removed ${path}\n`)
    expect(existsSync(path)).toBe(false)
    expect(existsSync(join(worktrees, '0a0a0a0a.lock'))).toBe(false)
  })

  it('refuses to prune, with exit code 1, while a running process holds a worktree', async () => {
    const held = leftover('0b0b0b0b', process.ppid)
    const dead = leftover('0c0c0c0c', deadPid())
    resultBranch('0d0d0d0d')
    expect((await wanli('list')).out).toContain('0b0b0b0b  in use, prune refuses to run')
    const { code, out } = await wanli('prune', '--force')
    expect(code).toBe(1)
    expect(out).toMatch(/^Nothing was removed: .*0b0b0b0b is in use by /)
    expect(existsSync(held)).toBe(true)
    expect(existsSync(dead)).toBe(true)
    expect(git(['branch', '--list', 'wanli/*'])).toContain('wanli/task-0d0d0d0d')
  })

  it('keeps a worktree with no owner record unless forced', async () => {
    const path = leftover('0e0e0e0e', undefined)
    expect((await wanli('prune')).out).toMatch(/^kept {4}.*0e0e0e0e: no record of the process/)
    expect(existsSync(path)).toBe(true)
    expect((await wanli('prune', '--force')).out).toBe(`removed ${path}\n`)
  })

  it('takes the project from --cwd', async () => {
    resultBranch('0123abcd')
    const stdout = new PassThrough()
    const code = await main(['worktrees', '--cwd', cwd], { stdout, env, cwd: root })
    expect(code).toBe(0)
    expect(String(stdout.read())).toContain('wanli/task-0123abcd')
  })

  it('fails outside a git repository and on arguments it does not know', async () => {
    const plain = join(root, 'plain')
    mkdirSync(plain)
    const outside = await wanli('--cwd', plain)
    expect(outside.code).toBe(1)
    expect(outside.err).toContain('not a git repository')

    const missing = await wanli('prune', '--force', '--cwd', join(cwd, 'no-such-dir'))
    expect(missing.code).toBe(2)
    expect(missing.err).toContain('is not a directory')

    for (const argv of [
      ['remove'],
      ['list', '--force'],
      ['--force'],
      ['prune', 'now'],
      ['--cwd'],
    ]) {
      const { code, err } = await wanli(...argv)
      expect(code, argv.join(' ')).toBe(2)
      expect(err).not.toBe('')
    }
    expect((await wanli('--help')).out).toContain('Usage: wanli worktrees')
  })

  it('shows control characters of a branch title as text', async () => {
    const tree = git(['rev-parse', 'HEAD^{tree}'])
    const commit = git(
      ['commit-tree', tree, '-p', 'HEAD', '-m', 'wanli subagent: \u001b[2Jgone'],
      'wanli',
    )
    git(['branch', 'wanli/task-0f0f0f0f', commit])
    expect((await wanli()).out).not.toContain('\u001b')
  })
})

describe('/worktrees', () => {
  const run = async (arg: string): Promise<string[]> => {
    const lines: string[] = []
    await worktreesCommand(arg, openWorktreeJanitor({ cwd, env }), (text) => lines.push(text))
    return lines
  }

  it('lists, prunes and forces like the command', async () => {
    resultBranch('0123abcd')
    expect((await run('')).join('\n')).toContain('wanli/task-0123abcd')
    expect((await run('prune'))[0]).toMatch(/^kept /)
    expect((await run('prune --force'))[0]).toMatch(/^removed wanli\/task-0123abcd/)
    expect(await run('list')).toEqual([expect.stringMatching(/^No subagent worktrees/)])
  })

  it('answers a wrong argument with its usage instead of throwing', async () => {
    expect(await run('delete')).toEqual(['Usage: /worktrees [prune [--force]] (got "delete")'])
  })
})
