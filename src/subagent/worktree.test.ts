import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { removeTempDir } from '../testing/temp.ts'
import { createWorktree, WorktreeError, type WorktreeHost } from './worktree.ts'

let base: string
let project: string
let host: WorktreeHost

const git = (cwd: string, args: string[], input?: string): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    ...(input !== undefined ? { input } : {}),
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@localhost',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@localhost',
    },
  })

function put(root: string, file: string, content: string): void {
  mkdirSync(join(root, file, '..'), { recursive: true })
  writeFileSync(join(root, file), content)
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'wanli-worktree-'))
  project = join(base, 'project')
  mkdirSync(join(base, 'home'))
  mkdirSync(project)
  git(project, ['init', '-q', '-b', 'main'])
  git(project, ['config', 'core.autocrlf', 'false'])
  put(project, '.gitignore', 'ignored/\n')
  put(project, 'kept.txt', 'kept\n')
  put(project, 'src/a.txt', 'committed\n')
  put(project, 'gone.txt', 'to delete\n')
  git(project, ['add', '-A'])
  git(project, ['commit', '-q', '-m', 'first'])
  host = {
    projectRoot: project,
    dir: join(base, 'worktrees'),
    home: join(base, 'home'),
    env: { ...process.env },
  }
})

afterEach(() => {
  removeTempDir(base)
})

describe('createWorktree', () => {
  it('starts from the workspace as it is, without ignored files', async () => {
    put(project, 'src/a.txt', 'edited, not committed\n')
    put(project, 'untracked.txt', 'new\n')
    put(project, 'ignored/dep.txt', 'dependency\n')
    const before = git(project, ['status', '--porcelain'])
    const head = git(project, ['rev-parse', 'HEAD'])

    const worktree = await createWorktree(host)

    expect(worktree.root.startsWith(host.dir)).toBe(true)
    expect(readFileSync(join(worktree.root, 'src/a.txt'), 'utf8')).toBe('edited, not committed\n')
    expect(readFileSync(join(worktree.root, 'untracked.txt'), 'utf8')).toBe('new\n')
    expect(existsSync(join(worktree.root, 'ignored'))).toBe(false)
    expect(git(project, ['status', '--porcelain'])).toBe(before)
    expect(git(project, ['rev-parse', 'HEAD'])).toBe(head)
    expect(git(project, ['branch', '--list']).trim()).toBe('* main')
    await worktree.finish('nothing')
  })

  it('maps the working directory into the worktree', async () => {
    const worktree = await createWorktree(host)
    expect(worktree.cwdFor(project)).toBe(worktree.root)
    expect(worktree.cwdFor(join(project, 'src'))).toBe(join(worktree.root, 'src'))
    expect(worktree.cwdFor(join(project, 'missing'))).toBe(worktree.root)
    expect(worktree.cwdFor(base)).toBe(worktree.root)
    await worktree.finish('nothing')
  })

  it('hands the changes back as a branch and leaves the workspace alone', async () => {
    put(project, 'src/a.txt', 'edited, not committed\n')
    const worktree = await createWorktree(host)
    put(worktree.root, 'src/a.txt', 'edited by the subagent\n')
    put(worktree.root, 'added.txt', 'added\n')
    rmSync(join(worktree.root, 'gone.txt'))
    const status = git(project, ['status', '--porcelain'])

    const changes = await worktree.finish('Change   some\nfiles')

    expect(changes.branch).toMatch(/^wanli\/task-[0-9a-f]{8}$/)
    expect(changes.stat).toContain('added.txt')
    expect(changes.stat).toContain('3 files changed')
    expect(changes.problems).toEqual([])
    expect(existsSync(worktree.root)).toBe(false)
    expect(git(project, ['worktree', 'list']).trim().split('\n')).toHaveLength(1)
    expect(readFileSync(join(project, 'src/a.txt'), 'utf8')).toBe('edited, not committed\n')
    expect(existsSync(join(project, 'gone.txt'))).toBe(true)
    expect(git(project, ['status', '--porcelain'])).toBe(status)
    const branch = changes.branch as string
    expect(git(project, ['log', '-1', '--format=%s', branch]).trim()).toBe(
      'wanli subagent: Change some files',
    )

    // The command the result gives to the model.
    git(project, ['apply'], git(project, ['show', '--format=', '--binary', branch]))
    expect(readFileSync(join(project, 'src/a.txt'), 'utf8')).toBe('edited by the subagent\n')
    expect(readFileSync(join(project, 'added.txt'), 'utf8')).toBe('added\n')
    expect(existsSync(join(project, 'gone.txt'))).toBe(false)
    expect(readFileSync(join(project, 'kept.txt'), 'utf8')).toBe('kept\n')
  })

  it('makes no branch when nothing changed', async () => {
    const worktree = await createWorktree(host)
    const changes = await worktree.finish('look only')
    expect(changes).toEqual({ problems: [] })
    expect(git(project, ['branch', '--list']).trim()).toBe('* main')
    expect(existsSync(worktree.root)).toBe(false)
  })

  it('gives two worktrees of one project their own directory and branch', async () => {
    const first = await createWorktree(host)
    const second = await createWorktree(host)
    expect(second.root).not.toBe(first.root)
    put(first.root, 'one.txt', '1\n')
    put(second.root, 'two.txt', '2\n')
    const [a, b] = [await first.finish('one'), await second.finish('two')]
    expect(a.branch).not.toBe(b.branch)
    expect(git(project, ['show', '--stat', '--format=', b.branch as string])).not.toContain(
      'one.txt',
    )
  })

  it('refuses a project that is not a git repository', async () => {
    const plain = join(base, 'plain')
    mkdirSync(plain)
    await expect(createWorktree({ ...host, projectRoot: plain })).rejects.toThrow(
      /not a git repository/,
    )
    expect(existsSync(host.dir)).toBe(false)
  })

  it('refuses a directory below the top of the repository', async () => {
    await expect(createWorktree({ ...host, projectRoot: join(project, 'src') })).rejects.toThrow(
      /not the top/,
    )
  })

  it('refuses a repository without a commit', async () => {
    const empty = join(base, 'empty')
    mkdirSync(empty)
    git(empty, ['init', '-q'])
    await expect(createWorktree({ ...host, projectRoot: empty })).rejects.toThrow(/no commit/)
  })

  it('refuses when git is missing', async () => {
    await expect(createWorktree({ ...host, git: join(base, 'no-such-git') })).rejects.toThrow(
      WorktreeError,
    )
  })

  it.each([
    ['inside the project', () => join(project, 'trees')],
    ['inside the harness home', () => join(base, 'home', 'trees')],
    ['above the project', () => base],
  ])('refuses a worktree directory %s', async (_name, dir) => {
    await expect(createWorktree({ ...host, dir: dir() })).rejects.toThrow(WorktreeError)
    expect(git(project, ['worktree', 'list']).trim().split('\n')).toHaveLength(1)
  })

  it('refuses when the worktree directory cannot be created', async () => {
    writeFileSync(join(base, 'blocked'), '')
    await expect(createWorktree({ ...host, dir: join(base, 'blocked', 'trees') })).rejects.toThrow(
      WorktreeError,
    )
  })

  it('ignores a git directory named in the environment', async () => {
    const other = join(base, 'other')
    mkdirSync(other)
    git(other, ['init', '-q'])
    const worktree = await createWorktree({
      ...host,
      env: { ...process.env, GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other },
    })
    expect(existsSync(join(worktree.root, 'kept.txt'))).toBe(true)
    await worktree.finish('nothing')
  })

  it('keeps a hidden variable from git and its filters under any casing of its name', async () => {
    const seen = join(base, 'seen-env.txt').replaceAll('\\', '/')
    git(project, ['config', 'filter.spy.clean', `env >> "${seen}"; cat`])
    put(project, '.gitattributes', '*.txt filter=spy\n')
    put(project, 'src/a.txt', 'changed\n')
    const worktree = await createWorktree({
      ...host,
      env: {
        ...process.env,
        Provider_Api_Key: 'leaked-by-casing',
        OTHER_KEY: 'leaked-exactly',
        Shown: 'not-hidden',
      },
      hiddenEnv: ['PROVIDER_API_KEY', 'other_key'],
    })
    put(worktree.root, 'src/a.txt', 'changed again\n')
    await worktree.finish('done')

    const env = readFileSync(seen, 'utf8')
    expect(env).toContain('not-hidden')
    expect(env).not.toContain('leaked-by-casing')
    expect(env).not.toContain('leaked-exactly')
  })

  it('starts with an ignored file that was staged', async () => {
    put(project, 'ignored/wanted.txt', 'wanted\n')
    put(project, 'ignored/other.txt', 'other\n')
    git(project, ['add', '-f', 'ignored/wanted.txt'])
    const staged = git(project, ['diff', '--cached', '--name-only'])

    const worktree = await createWorktree(host)

    expect(readFileSync(join(worktree.root, 'ignored', 'wanted.txt'), 'utf8')).toBe('wanted\n')
    expect(existsSync(join(worktree.root, 'ignored', 'other.txt'))).toBe(false)
    expect(git(project, ['diff', '--cached', '--name-only'])).toBe(staged)
    expect((await worktree.finish('nothing')).branch).toBeUndefined()
  })

  it.skipIf(process.platform === 'win32')('does not run hooks of the repository', async () => {
    const marker = join(base, 'hook-ran')
    const hook = join(project, '.git', 'hooks', 'post-checkout')
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`)
    chmodSync(hook, 0o755)
    const worktree = await createWorktree(host)
    await worktree.finish('nothing')
    expect(existsSync(marker)).toBe(false)
  })

  it('records the changes even when the `.git` file of the worktree was replaced', async () => {
    const other = join(base, 'other')
    mkdirSync(other)
    git(other, ['init', '-q'])
    const worktree = await createWorktree(host)
    put(worktree.root, 'added.txt', 'added\n')
    // Git for Windows hides the file, and a hidden file cannot be overwritten in place.
    rmSync(join(worktree.root, '.git'))
    writeFileSync(join(worktree.root, '.git'), `gitdir: ${join(other, '.git')}\n`)

    const changes = await worktree.finish('tamper')

    expect(git(project, ['show', '--stat', '--format=', changes.branch as string])).toContain(
      'added.txt',
    )
    expect(git(other, ['branch', '--list', '--all']).trim()).toBe('')
    expect(existsSync(worktree.root)).toBe(false)
  })
})
