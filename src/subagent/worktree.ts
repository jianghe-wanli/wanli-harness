import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { errorMessage, HarnessError } from '../core/errors.ts'
import { isPathUnder } from '../core/paths.ts'

/** A subagent could not be given a worktree, or its changes could not be recorded. */
export class WorktreeError extends HarnessError {
  constructor(message: string, options?: ErrorOptions) {
    super('worktree_failed', message, options)
    this.name = 'WorktreeError'
  }
}

/** Records which process a worktree belongs to, in a lock file beside it. */
export interface WorktreeLeases {
  /** Takes the lock at `path`; rejects while a process that may still exist holds it. */
  take(path: string): Promise<{ release(): Promise<void> }>
  /** What the lock at `path` says, without changing it. */
  probe(
    path: string,
  ): Promise<{ state: 'none' } | { state: 'gone' } | { state: 'held'; by: string }>
}

export interface WorktreeHost {
  /** The project the worktrees are made from: the top of a git work tree. */
  projectRoot: string
  /** Where worktrees are created. Outside the project and outside `home`. */
  dir: string
  /** Harness state root, which no worktree may lie in. */
  home: string
  env?: Record<string, string | undefined>
  /** Environment variables git must not see, such as the model key. */
  hiddenEnv?: readonly string[]
  /**
   * With it, every worktree carries a record of the process that made it, so
   * that a leftover one can be told from one in use.
   */
  leases?: WorktreeLeases
  /** Program to run instead of `git`; for tests. */
  git?: string
}

/** Names of the subagent worktrees in `WorktreeHost.dir`, and the `<id>` of their `wanli/task-<id>` branches. */
export const WORKTREE_ID = /^[0-9a-f]{8}$/
export const BRANCH_PREFIX = 'wanli/task-'
export const COMMIT_TITLE_PREFIX = 'wanli subagent: '
export const AUTHOR_EMAIL = 'wanli@localhost'
export const SNAPSHOT_TITLE = 'wanli: workspace as a subagent started from it'

/** The file beside worktree `id` that records its owner. */
export function leasePath(dir: string, id: string): string {
  return join(dir, `${id}.lock`)
}

/** The throwaway index of worktree `id`. */
export function indexPath(dir: string, id: string): string {
  return join(dir, `${id}.index`)
}

/** What a subagent left in its worktree. */
export interface WorktreeChanges {
  /** Branch that holds the changes; absent when nothing changed. */
  branch?: string
  commit?: string
  /** `git diff --stat` of the changes. */
  stat?: string
  /** Things that went wrong while tidying up, for the caller to report. */
  problems: string[]
}

export interface Worktree {
  /** Absolute path of the worktree: the project root of the subagent. */
  readonly root: string
  /** The project's git directory, which commands in the worktree read. */
  readonly gitDir: string
  /** The directory in the worktree that stands for `cwd` of the project. */
  cwdFor(cwd: string): string
  /**
   * Records what changed in the worktree as a commit on a new branch and
   * removes the worktree. Throws `WorktreeError` when the changes could not
   * be recorded; the worktree is then left in place.
   */
  finish(description: string): Promise<WorktreeChanges>
}

const GIT_NULL = '/dev/null'
const TIMEOUT_MS = 300_000
const MAX_STAT_CHARS = 1_500
const MAX_STDERR_CHARS = 400

/** Nothing the worktree's files or the repository's hooks say may make git run a program. */
const SAFE_ARGS = ['-c', `core.hooksPath=${GIT_NULL}`, '-c', 'core.fsmonitor=false']

export interface GitOutput {
  ok: boolean
  stdout: string
  problem: string
}

export type RunGit = (args: string[], extraEnv?: Record<string, string>) => Promise<GitOutput>

export function gitRunner(host: WorktreeHost): RunGit {
  // Windows reads a variable under any casing, so a hidden name is hidden under all of them.
  const hidden = new Set((host.hiddenEnv ?? []).map((name) => name.toUpperCase()))
  const base: Record<string, string> = {}
  for (const [name, value] of Object.entries(host.env ?? process.env)) {
    const upper = name.toUpperCase()
    // An inherited GIT_DIR or GIT_INDEX_FILE would point git at another repository.
    if (value === undefined || hidden.has(upper) || upper.startsWith('GIT_')) continue
    base[name] = value
  }
  Object.assign(base, {
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'wanli',
    GIT_AUTHOR_EMAIL: AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: 'wanli',
    GIT_COMMITTER_EMAIL: AUTHOR_EMAIL,
    LC_ALL: 'C',
  })
  return (args, extraEnv) =>
    new Promise((done) => {
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let settled = false
      let timedOut = false
      const finish = (code: number | null, error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const said = Buffer.concat(stderr).toString('utf8').trim().slice(0, MAX_STDERR_CHARS)
        done({
          ok: code === 0,
          stdout: Buffer.concat(stdout).toString('utf8'),
          problem:
            error !== undefined
              ? `git could not be run (${errorMessage(error)})`
              : timedOut
                ? `git ${args[0]} took too long`
                : `git ${args[0]} failed${said !== '' ? `: ${said}` : ` with exit code ${code}`}`,
        })
      }
      const child = spawn(host.git ?? 'git', [...SAFE_ARGS, ...args], {
        cwd: host.projectRoot,
        env: { ...base, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, TIMEOUT_MS)
      child.on('error', (error) => finish(null, error))
      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
      child.on('close', (code) => finish(code))
    })
}

export async function need(
  run: RunGit,
  args: string[],
  env?: Record<string, string>,
): Promise<string> {
  const result = await run(args, env)
  if (!result.ok) throw new WorktreeError(result.problem)
  return result.stdout.trim()
}

/** The tree of everything in `workTree` that git would track, written through a throwaway index. */
export async function treeOf(
  run: RunGit,
  indexFile: string,
  from: string,
  location: Record<string, string>,
): Promise<string> {
  const env = { ...location, GIT_INDEX_FILE: indexFile }
  try {
    await need(run, ['read-tree', from], env)
    await need(run, ['add', '-A'], env)
    return await need(run, ['write-tree'], env)
  } finally {
    await rm(indexFile, { force: true })
    await rm(`${indexFile}.lock`, { force: true })
  }
}

/** The host with its paths checked: `dir` apart from the project and the harness home, the project the top of a git work tree. */
export async function openRepository(
  host: WorktreeHost,
): Promise<{ run: RunGit; projectRoot: string; dir: string }> {
  const projectRoot = resolve(host.projectRoot)
  const dir = resolve(host.dir)
  if (isPathUnder(dir, projectRoot) || isPathUnder(dir, resolve(host.home))) {
    throw new WorktreeError(`the worktree directory ${dir} lies inside the project or ${host.home}`)
  }
  if (isPathUnder(projectRoot, dir)) {
    throw new WorktreeError(`the project lies inside the worktree directory ${dir}`)
  }
  const run = gitRunner({ ...host, projectRoot })

  const top = await run(['rev-parse', '--show-cdup'])
  if (!top.ok) throw new WorktreeError(`the project is not a git repository (${top.problem})`)
  if (top.stdout.trim() !== '') {
    throw new WorktreeError('the project root is not the top of a git work tree')
  }
  return { run, projectRoot, dir }
}

/**
 * Makes a git worktree of the project as it is now: tracked files with their
 * uncommitted changes and untracked files that are not ignored. The project's
 * index, `HEAD` and branches are not touched. Throws `WorktreeError` when the
 * project is not a git repository or the worktree cannot be made.
 */
export async function createWorktree(host: WorktreeHost): Promise<Worktree> {
  const { run, projectRoot, dir } = await openRepository(host)
  const head = await run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  if (!head.ok) throw new WorktreeError('the git repository has no commit yet')
  const gitDir = resolve(projectRoot, await need(run, ['rev-parse', '--git-common-dir']))

  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new WorktreeError(`${dir} could not be created (${errorMessage(error)})`, {
      cause: error,
    })
  }
  const id = randomBytes(4).toString('hex')
  const root = join(dir, id)
  const indexFile = indexPath(dir, id)
  // Taken before the worktree exists: from its first moment it is known to be in use.
  let lease: { release(): Promise<void> } | undefined
  try {
    lease = await host.leases?.take(leasePath(dir, id))
  } catch (error) {
    throw new WorktreeError(`the worktree could not be marked as in use (${errorMessage(error)})`, {
      cause: error,
    })
  }
  const release = async (): Promise<void> => {
    await lease?.release().catch(() => undefined)
  }
  try {
    return await makeWorktree(
      run,
      { projectRoot, gitDir, root, id, indexFile, headCommit: head.stdout.trim() },
      release,
    )
  } catch (error) {
    await release()
    throw error
  }
}

interface Making {
  projectRoot: string
  gitDir: string
  root: string
  id: string
  indexFile: string
  headCommit: string
}

async function makeWorktree(
  run: RunGit,
  { projectRoot, gitDir, root, id, indexFile, headCommit }: Making,
  release: () => Promise<void>,
): Promise<Worktree> {
  // What is staged decides what counts as tracked: a file added with `git add -f` is ignored and still wanted.
  const staged = await run(['write-tree'])
  const tree = await treeOf(run, indexFile, staged.ok ? staged.stdout.trim() : headCommit, {})
  const base =
    tree === (await need(run, ['rev-parse', `${headCommit}^{tree}`]))
      ? headCommit
      : await need(run, ['commit-tree', tree, '-p', headCommit, '-m', SNAPSHOT_TITLE])

  const added = await run(['worktree', 'add', '--detach', root, base])
  if (!added.ok) {
    await rm(root, { recursive: true, force: true })
    await run(['worktree', 'remove', '--force', root])
    throw new WorktreeError(added.problem)
  }
  // Read now, while nothing untrusted has run in the worktree: its `.git` file is not looked at again.
  const ownGitDir = resolve(
    root,
    await need(run, ['-C', root, 'rev-parse', '--git-dir']).catch(async (error: unknown) => {
      await remove(run, root)
      throw error
    }),
  )

  return {
    root,
    gitDir,
    cwdFor(cwd) {
      if (!isPathUnder(resolve(cwd), projectRoot)) return root
      const mapped = join(root, relative(projectRoot, resolve(cwd)))
      try {
        return statSync(mapped).isDirectory() ? mapped : root
      } catch {
        return root
      }
    },
    async finish(description) {
      try {
        return await record(description)
      } finally {
        // Also when the changes could not be recorded: the worktree stays, and is nobody's any more.
        await release()
      }
    },
  }

  async function record(description: string): Promise<WorktreeChanges> {
    const changed = await treeOf(run, indexFile, base, {
      GIT_DIR: ownGitDir,
      GIT_WORK_TREE: root,
    })
    const changes: WorktreeChanges = { problems: [] }
    if (changed !== (await need(run, ['rev-parse', `${base}^{tree}`]))) {
      const title = description.replace(/\s+/g, ' ').trim().slice(0, 100)
      const commit = await need(run, [
        'commit-tree',
        changed,
        '-p',
        base,
        '-m',
        `${COMMIT_TITLE_PREFIX}${title}`,
      ])
      const branch = `${BRANCH_PREFIX}${id}`
      await need(run, ['branch', '--no-track', branch, commit])
      changes.branch = branch
      changes.commit = commit
      const stat = await run([
        '-c',
        'core.quotePath=false',
        'diff',
        '--stat',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        base,
        commit,
      ])
      if (stat.ok) changes.stat = clipStat(stat.stdout.trimEnd())
      else changes.problems.push(stat.problem)
    }
    const problem = await remove(run, root)
    if (problem !== undefined) changes.problems.push(problem)
    return changes
  }
}

async function remove(run: RunGit, root: string): Promise<string | undefined> {
  const removed = await run(['worktree', 'remove', '--force', root])
  if (removed.ok && !existsSync(root)) return undefined
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  } catch (error) {
    return `The worktree ${root} could not be removed (${errorMessage(error)}).`
  }
  // Not `git worktree prune`: it would also drop the user's own worktrees whose directories are away.
  if (removed.ok) return undefined
  const dropped = await run(['worktree', 'remove', '--force', root])
  return dropped.ok ? undefined : `The worktree ${root} is still registered (${dropped.problem}).`
}

function clipStat(stat: string): string {
  if (stat.length <= MAX_STAT_CHARS) return stat
  const lines = stat.split('\n')
  const summary = lines.pop() ?? ''
  const kept: string[] = []
  let used = summary.length
  for (const line of lines) {
    if (used + line.length + 1 > MAX_STAT_CHARS - 40) break
    kept.push(line)
    used += line.length + 1
  }
  return [...kept, ` ... ${lines.length - kept.length} more files ...`, summary].join('\n')
}
