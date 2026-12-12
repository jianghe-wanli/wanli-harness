import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { removeTempDir } from '../testing/temp.ts'
import { createWorktreeJanitor, type WorktreeJanitor } from './leftovers.ts'
import { createWorktree, type WorktreeHost, type WorktreeLeases } from './worktree.ts'

let base: string
let project: string
let host: WorktreeHost
let janitor: WorktreeJanitor
/** Lock path -> who holds it: `live` is a running process, `gone` one that was killed. */
let holders: Map<string, 'live' | 'gone'>

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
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
  }).trim()

const leases: WorktreeLeases = {
  async take(path) {
    if (holders.get(path) === 'live') throw new Error('held by a running process')
    holders.set(path, 'live')
    writeFileSync(path, 'lock')
    return {
      async release() {
        holders.delete(path)
        rmSync(path, { force: true })
      },
    }
  },
  async probe(path) {
    const holder = holders.get(path)
    if (holder === undefined) return { state: 'none' }
    return holder === 'live' ? { state: 'held', by: 'process 42' } : { state: 'gone' }
  },
}

/** A worktree as a killed process leaves it: never finished, its owner gone. */
async function abandoned(edit?: (root: string) => void): Promise<{ id: string; root: string }> {
  const worktree = await createWorktree(host)
  edit?.(worktree.root)
  for (const path of holders.keys()) holders.set(path, 'gone')
  return { id: worktree.root.slice(-8), root: worktree.root }
}

/** A finished run that changed a file: its branch name. */
async function finished(text = 'changed\n'): Promise<string> {
  const worktree = await createWorktree(host)
  writeFileSync(join(worktree.root, 'a.txt'), text)
  const { branch } = await worktree.finish('change a')
  if (branch === undefined) throw new Error('no branch')
  return branch
}

const branches = (): string[] =>
  git(project, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n')

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'wanli-leftovers-'))
  project = join(base, 'project')
  mkdirSync(join(base, 'home'))
  mkdirSync(project)
  git(project, ['init', '-q', '-b', 'main'])
  git(project, ['config', 'core.autocrlf', 'false'])
  writeFileSync(join(project, 'a.txt'), 'first\n')
  git(project, ['add', '-A'])
  git(project, ['commit', '-q', '-m', 'first'])
  holders = new Map()
  host = {
    projectRoot: project,
    dir: join(base, 'worktrees'),
    home: join(base, 'home'),
    env: { ...process.env },
    leases,
  }
  janitor = createWorktreeJanitor(host)
})

afterEach(() => {
  removeTempDir(base)
})

describe('worktree leftovers', () => {
  it('finds nothing in a project no subagent worked in, and prunes nothing', async () => {
    expect(await janitor.list()).toEqual({ dir: host.dir, worktrees: [], branches: [] })
    expect(await janitor.prune({ force: true })).toEqual({ removed: [], kept: [], problems: [] })
  })

  it('refuses a project that is not a git repository', async () => {
    const plain = join(base, 'plain')
    mkdirSync(plain)
    await expect(createWorktreeJanitor({ ...host, projectRoot: plain }).list()).rejects.toThrow(
      /not a git repository/,
    )
  })

  it('a finished run leaves no worktree and no owner record', async () => {
    await finished()
    expect((await janitor.list()).worktrees).toEqual([])
    expect(readdirSync(host.dir)).toEqual([])
  })

  it('removes the unchanged worktree of a killed run', async () => {
    const { id, root } = await abandoned()
    const [item] = (await janitor.list()).worktrees
    expect(item).toMatchObject({ id, path: root, fate: 'remove' })
    expect(existsSync(root)).toBe(true)

    const report = await janitor.prune()
    expect(report).toEqual({ removed: [root], kept: [], problems: [] })
    expect(existsSync(root)).toBe(false)
    expect(readdirSync(host.dir)).toEqual([])
    expect(git(project, ['worktree', 'list'])).not.toContain(id)
  })

  it('keeps a killed run’s worktree with changes recorded nowhere, unless forced', async () => {
    const { root } = await abandoned((dir) => writeFileSync(join(dir, 'new.txt'), 'work\n'))
    expect((await janitor.list()).worktrees[0]).toMatchObject({
      fate: 'force',
      state: expect.stringMatching(/recorded on no branch/),
    })
    const kept = await janitor.prune()
    expect(kept.removed).toEqual([])
    expect(kept.kept).toEqual([{ what: root, why: expect.stringMatching(/recorded on no branch/) }])
    expect(existsSync(join(root, 'new.txt'))).toBe(true)

    expect((await janitor.prune({ force: true })).removed).toEqual([root])
    expect(existsSync(root)).toBe(false)
  })

  it('counts changes that are already on the worktree’s branch as recorded', async () => {
    const { id, root } = await abandoned((dir) => writeFileSync(join(dir, 'a.txt'), 'changed\n'))
    const base = git(root, ['rev-parse', 'HEAD'])
    writeFileSync(join(project, 'a.txt'), 'changed\n')
    git(project, ['add', 'a.txt'])
    const recorded = execFileSync(
      'git',
      ['commit-tree', git(project, ['write-tree']), '-p', base, '-m', 'wanli subagent: x'],
      {
        cwd: project,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'wanli',
          GIT_AUTHOR_EMAIL: 'wanli@localhost',
          GIT_COMMITTER_NAME: 'wanli',
          GIT_COMMITTER_EMAIL: 'wanli@localhost',
        },
      },
    ).trim()
    git(project, ['branch', `wanli/task-${id}`, recorded])
    expect((await janitor.list()).worktrees[0]).toMatchObject({ fate: 'remove' })
  })

  it('removes nothing at all while a running process holds a worktree', async () => {
    const dead = await abandoned()
    const live = await createWorktree(host)
    const branch = await finished()
    git(project, ['merge', '-q', '--ff-only', branch])

    const found = await janitor.list()
    expect(found.worktrees.find((item) => item.path === live.root)).toMatchObject({
      fate: 'in-use',
      state: 'in use by process 42',
    })
    const report = await janitor.prune({ force: true })
    expect(report.refused).toMatch(/Nothing was removed.*in use by process 42/)
    expect(report.removed).toEqual([])
    expect(existsSync(dead.root)).toBe(true)
    expect(existsSync(live.root)).toBe(true)
    expect(branches()).toContain(branch)

    await live.finish('done')
    expect((await janitor.prune()).refused).toBeUndefined()
    expect(existsSync(dead.root)).toBe(false)
  })

  it('treats a worktree with no owner record as possibly in use: kept unless forced', async () => {
    const { root, id } = await abandoned()
    holders.clear()
    rmSync(join(host.dir, `${id}.lock`))
    expect((await janitor.list()).worktrees[0]).toMatchObject({ fate: 'force' })
    expect((await janitor.prune()).removed).toEqual([])
    expect((await janitor.prune({ force: true })).removed).toEqual([root])
    expect(readdirSync(host.dir)).toEqual([])
  })

  it('does not remove a worktree that a process took between the listing and the removal', async () => {
    const { root, id } = await abandoned()
    const racing: WorktreeLeases = {
      probe: leases.probe,
      take: async () => {
        throw new Error('held by a running process')
      },
    }
    const report = await createWorktreeJanitor({ ...host, leases: racing }).prune()
    expect(report.removed).toEqual([])
    expect(report.problems.join()).toContain('now in use')
    expect(existsSync(root)).toBe(true)
    expect(git(project, ['worktree', 'list'])).toContain(id)
  })

  it('removes a worktree whose directory is gone but which git still lists', async () => {
    const { root, id } = await abandoned()
    rmSync(root, { recursive: true })
    expect((await janitor.list()).worktrees[0]).toMatchObject({ id, fate: 'remove' })
    await janitor.prune()
    expect(git(project, ['worktree', 'list'])).not.toContain(id)
  })

  it('keeps a branch whose commit is nowhere else, and deletes it when forced', async () => {
    const branch = await finished()
    const [item] = (await janitor.list()).branches
    expect(item).toMatchObject({
      name: branch,
      subject: 'wanli subagent: change a',
      fate: 'force',
    })
    const kept = await janitor.prune()
    expect(kept.removed).toEqual([])
    expect(kept.kept).toEqual([{ what: branch, why: expect.stringMatching(/no other branch/) }])
    expect(branches()).toContain(branch)

    const forced = await janitor.prune({ force: true })
    expect(forced.removed).toEqual([`${branch} (was ${item?.commit.slice(0, 12)})`])
    expect(branches()).toEqual(['main'])
  })

  it('a branch applied with git apply still counts as nowhere else', async () => {
    const branch = await finished()
    writeFileSync(join(project, 'a.txt'), 'changed\n')
    git(project, ['commit', '-q', '-am', 'applied'])
    expect((await janitor.list()).branches[0]).toMatchObject({ fate: 'force' })
    expect(branches()).toContain(branch)
  })

  it.each([
    [
      'merged into the current branch',
      (b: string) => git(project, ['merge', '-q', '--ff-only', b]),
    ],
    ['on another branch', (b: string) => git(project, ['branch', 'mine', b])],
    ['tagged', (b: string) => git(project, ['tag', 'v1', b])],
  ])('deletes a branch whose commit is %s', async (_name, keepElsewhere) => {
    const branch = await finished()
    const commit = git(project, ['rev-parse', branch])
    keepElsewhere(branch)
    expect((await janitor.list()).branches[0]).toMatchObject({ fate: 'remove' })
    await janitor.prune()
    expect(branches()).not.toContain(branch)
    expect(git(project, ['cat-file', '-t', commit])).toBe('commit')
  })

  it('keeps a worktree whose only change is staged and gone from disk', async () => {
    const { root } = await abandoned((dir) => {
      const before = readFileSync(join(dir, 'a.txt'))
      writeFileSync(join(dir, 'a.txt'), 'staged only\n')
      git(dir, ['add', 'a.txt'])
      writeFileSync(join(dir, 'a.txt'), before)
    })
    expect((await janitor.list()).worktrees[0]).toMatchObject({
      fate: 'force',
      state: expect.stringContaining('staged changes'),
    })
    expect((await janitor.prune()).removed).toEqual([])
    expect(existsSync(root)).toBe(true)
    expect((await janitor.prune({ force: true })).removed).toContain(root)
  })

  it.skipIf(process.platform === 'win32')(
    'compares a worktree of a project whose path holds a colon',
    async () => {
      const odd = join(base, 'pro:ject')
      mkdirSync(odd)
      git(odd, ['init', '-q', '-b', 'main'])
      writeFileSync(join(odd, 'a.txt'), 'first\n')
      git(odd, ['add', '-A'])
      git(odd, ['commit', '-q', '-m', 'first'])
      const oddHost = { ...host, projectRoot: odd, dir: join(base, 'odd-worktrees') }
      await createWorktree(oddHost)
      for (const path of holders.keys()) holders.set(path, 'gone')
      const found = await createWorktreeJanitor(oddHost).list()
      expect(found.worktrees[0]).toMatchObject({ fate: 'remove' })
    },
  )

  it('reads the index of a worktree that git links by relative path', async () => {
    git(project, ['config', 'worktree.useRelativePaths', 'true'])
    const { id } = await abandoned()
    const pointer = readFileSync(join(project, '.git', 'worktrees', id, 'gitdir'), 'utf8')
    expect(isAbsolute(pointer.trim())).toBe(false)
    const [found] = (await janitor.list()).worktrees
    expect([found?.fate, found?.state]).toEqual(['remove', expect.any(String)])
  })

  it('does not count a stash made on the branch as elsewhere', async () => {
    const branch = await finished()
    git(project, ['checkout', '-q', branch])
    writeFileSync(join(project, 'a.txt'), 'more\n')
    git(project, ['stash'])
    git(project, ['checkout', '-q', 'main'])
    expect((await janitor.list()).branches[0]).toMatchObject({ fate: 'force' })
  })

  it('listing a worktree with changes writes nothing to the repository', async () => {
    await abandoned((dir) => writeFileSync(join(dir, 'new.txt'), 'only in the worktree\n'))
    const objects = (): string => git(project, ['count-objects', '-v'])
    const before = objects()
    expect((await janitor.list()).worktrees[0]).toMatchObject({ fate: 'force' })
    expect(objects()).toBe(before)
    expect(readdirSync(host.dir).filter((name) => name.includes('.objects'))).toEqual([])
  })

  it('refuses a worktree directory that is a link', async ({ skip }) => {
    const { root } = await abandoned((dir) => writeFileSync(join(dir, 'new.txt'), 'work\n'))
    const link = join(base, 'link')
    try {
      symlinkSync(host.dir, link, 'dir')
    } catch {
      skip()
    }
    const linked = createWorktreeJanitor({ ...host, dir: link })
    await expect(linked.list()).rejects.toThrow(/not a directory of its own/)
    await expect(linked.prune({ force: true })).rejects.toThrow(/not a directory of its own/)
    expect(existsSync(join(root, 'new.txt'))).toBe(true)
  })

  it('does not count another task branch as elsewhere', async () => {
    const branch = await finished()
    git(project, ['branch', 'wanli/task-00000000', branch])
    expect((await janitor.list()).branches.map((item) => item.fate)).toEqual(['force', 'force'])
  })

  it('never deletes a task branch the user committed to, even when forced', async () => {
    const branch = await finished()
    git(project, ['checkout', '-q', branch])
    writeFileSync(join(project, 'mine.txt'), 'mine\n')
    git(project, ['add', '-A'])
    git(project, ['commit', '-q', '-m', 'my own work'])
    expect((await janitor.list()).branches[0]).toMatchObject({
      fate: 'keep',
      state: expect.stringMatching(/checked out/),
    })
    git(project, ['checkout', '-q', 'main'])
    expect((await janitor.list()).branches[0]).toMatchObject({
      fate: 'keep',
      state: expect.stringMatching(/not made by a subagent/),
    })
    expect((await janitor.prune({ force: true })).removed).toEqual([])
    expect(branches()).toContain(branch)
  })

  it('never touches the user’s own branches and worktrees, even when forced', async () => {
    const mine = join(base, 'mine')
    git(project, ['worktree', 'add', '-q', '-b', 'feature', mine])
    const away = join(base, 'away')
    git(project, ['worktree', 'add', '-q', '-b', 'wanli/task-notes', away])
    rmSync(away, { recursive: true })
    git(project, ['branch', 'wanli/other'])
    mkdirSync(join(host.dir, 'notes'), { recursive: true })
    writeFileSync(join(host.dir, 'README'), 'mine\n')
    await abandoned()
    await finished()

    await janitor.prune({ force: true })
    expect(existsSync(join(mine, 'a.txt'))).toBe(true)
    expect(branches()).toEqual(['feature', 'main', 'wanli/other', 'wanli/task-notes'])
    // The worktree whose directory is away stays registered: no `git worktree prune`.
    expect(git(project, ['worktree', 'list'])).toContain('away')
    expect(readdirSync(host.dir).sort()).toEqual(['README', 'notes'])
  })

  it('keeps a worktree in the directory that the user locked', async () => {
    const { root } = await abandoned()
    git(project, ['worktree', 'lock', root])
    expect((await janitor.list()).worktrees[0]).toMatchObject({ fate: 'keep' })
    expect((await janitor.prune({ force: true })).removed).toEqual([])
    expect(existsSync(root)).toBe(true)
  })

  it('leaves the other projects’ worktrees alone', async () => {
    const other = join(base, 'other')
    mkdirSync(other)
    git(other, ['init', '-q', '-b', 'main'])
    writeFileSync(join(other, 'b.txt'), 'b\n')
    git(other, ['add', '-A'])
    git(other, ['commit', '-q', '-m', 'first'])
    const theirs = await createWorktree({ ...host, projectRoot: other, dir: join(base, 'wt2') })
    for (const path of holders.keys()) holders.set(path, 'gone')
    await janitor.prune({ force: true })
    expect(existsSync(theirs.root)).toBe(true)
  })

  it('a worktree is marked in use from before it exists until it is finished', async () => {
    const seen: string[] = []
    const watching: WorktreeLeases = {
      probe: leases.probe,
      take: async (path) => {
        seen.push(`take ${existsSync(path.replace(/\.lock$/, ''))}`)
        const lease = await leases.take(path)
        return {
          release: async () => {
            seen.push(`release ${existsSync(path.replace(/\.lock$/, ''))}`)
            await lease.release()
          },
        }
      },
    }
    const worktree = await createWorktree({ ...host, leases: watching })
    expect((await janitor.list()).worktrees[0]).toMatchObject({ fate: 'in-use' })
    await worktree.finish('nothing')
    expect(seen).toEqual(['take false', 'release false'])
  })

  it('does not make a worktree that cannot be marked as in use', async () => {
    const failing: WorktreeLeases = {
      probe: leases.probe,
      take: async () => {
        throw new Error('disk full')
      },
    }
    await expect(createWorktree({ ...host, leases: failing })).rejects.toThrow(
      /could not be marked as in use \(disk full\)/,
    )
    expect(git(project, ['worktree', 'list']).split('\n')).toHaveLength(1)
  })
})
