import { lstat, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { errorMessage } from '../core/errors.ts'
import { realpathExisting, samePath } from '../core/paths.ts'
import {
  AUTHOR_EMAIL,
  BRANCH_PREFIX,
  COMMIT_TITLE_PREFIX,
  SNAPSHOT_TITLE,
  WORKTREE_ID,
  WorktreeError,
  indexPath,
  leasePath,
  need,
  openRepository,
  treeOf,
  type RunGit,
  type WorktreeHost,
} from './worktree.ts'

/**
 * What `prune` does with a leftover: `remove` it, remove it only with
 * `force`, `keep` it whatever is asked, or refuse to prune at all because it
 * is `in-use`.
 */
export type LeftoverFate = 'remove' | 'force' | 'keep' | 'in-use'

export interface LeftoverWorktree {
  id: string
  path: string
  fate: LeftoverFate
  /** Why it has that fate, as a phrase. */
  state: string
}

export interface LeftoverBranch {
  name: string
  commit: string
  /** First line of the commit message at its tip. */
  subject: string
  fate: LeftoverFate
  state: string
}

export interface Leftovers {
  /** The directory the project's subagent worktrees are made in. */
  dir: string
  worktrees: LeftoverWorktree[]
  branches: LeftoverBranch[]
}

export interface PruneReport {
  /** Set when nothing was removed because a worktree is in use. */
  refused?: string
  /** Paths of removed worktrees and names of deleted branches, each with the commit a branch pointed at. */
  removed: string[]
  kept: { what: string; why: string }[]
  /** Removals that were tried and failed. */
  problems: string[]
}

/** Lists and removes what subagent worktrees left behind for one project. */
export interface WorktreeJanitor {
  /** Changes nothing. Throws `WorktreeError` when the project is not a git repository. */
  list(): Promise<Leftovers>
  /**
   * Removes the leftovers that are safe to remove; with `force` also those
   * whose content exists nowhere else. Removes nothing while a worktree is in use.
   */
  prune(options?: { force?: boolean }): Promise<PruneReport>
}

interface Registered {
  path: string
  head?: string
  branch?: string
  locked: boolean
}

const BRANCH_REF = /^refs\/heads\/wanli\/task-[0-9a-f]{8}$/

function parseWorktreeList(output: string): Registered[] {
  const all: Registered[] = []
  let current: Registered | undefined
  for (const line of output.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), locked: false }
      all.push(current)
    } else if (current === undefined) {
      continue
    } else if (line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim()
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).trim()
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.locked = true
    }
  }
  return all
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory()
  } catch {
    return false
  }
}

/** Whether `ref`-reachable history other than the task branches holds `commit`. `undefined`: git could not say. */
async function reachableElsewhere(run: RunGit, commit: string): Promise<boolean | undefined> {
  const refs = await run(['for-each-ref', '--contains', commit, '--format=%(refname)'])
  if (!refs.ok) return undefined
  // Branches, tags and remote branches only: a stash or a note made on the commit does not keep its result.
  const keeps = (ref: string): boolean =>
    /^refs\/(heads|tags|remotes)\//.test(ref) && !BRANCH_REF.test(ref)
  if (refs.stdout.split('\n').some((ref) => keeps(ref.trim()))) return true
  const head = await run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  if (!head.ok) return false
  const base = await run(['merge-base', head.stdout.trim(), commit])
  return base.ok && base.stdout.trim() === commit
}

interface Survey extends Leftovers {
  run: RunGit
  registered: Map<string, Registered>
}

async function survey(host: WorktreeHost): Promise<Survey> {
  const { run, dir } = await openRepository(host)
  const real = (path: string): string => {
    try {
      return realpathExisting(path)
    } catch {
      return path
    }
  }
  const realDir = real(dir)
  const inDir = (path: string): string | undefined => {
    const id = basename(path)
    if (!WORKTREE_ID.test(id)) return undefined
    const parent = resolve(dirname(path))
    return samePath(parent, dir) || samePath(real(parent), realDir) ? id : undefined
  }

  const listed = parseWorktreeList(await need(run, ['worktree', 'list', '--porcelain']))
  const registered = new Map<string, Registered>()
  for (const entry of listed) {
    const id = inDir(entry.path)
    if (id !== undefined) registered.set(id, entry)
  }

  const ids = new Set(registered.keys())
  const files = new Set<string>()
  const dirKind = await lstat(dir).catch(() => undefined)
  if (dirKind !== undefined && !dirKind.isDirectory()) {
    // Through a link the entries could not be told from missing ones, and git would remove what was never looked at.
    throw new WorktreeError(`${dir} is not a directory of its own (a link?)`)
  }
  if (dirKind !== undefined) {
    for (const name of await readdir(dir)) {
      files.add(name)
      const id = /^([0-9a-f]{8})(?:\.lock|\.index|\.index\.lock)?$/.exec(name)?.[1]
      if (id !== undefined) ids.add(id)
    }
  }

  const branchLines = (
    await need(run, [
      'for-each-ref',
      '--format=%(refname) %(objectname) %(authoremail) %(subject)',
      'refs/heads/wanli/',
    ])
  )
    .split('\n')
    .filter((line) => line !== '')
  const branchTips = new Map<string, string>()
  const branches: LeftoverBranch[] = []
  for (const line of branchLines) {
    const match = /^(\S+) ([0-9a-f]+) <([^>]*)> ?(.*)$/.exec(line)
    if (match === null) continue
    const [, ref = '', commit = '', email = '', subject = ''] = match
    if (!BRANCH_REF.test(ref)) continue
    const name = ref.slice('refs/heads/'.length)
    branchTips.set(name, commit)
    const checkedOut = listed.find((entry) => entry.branch === ref)
    let fate: LeftoverFate
    let state: string
    if (checkedOut !== undefined) {
      fate = 'keep'
      state = `checked out in ${checkedOut.path}`
    } else if (email !== AUTHOR_EMAIL || !subject.startsWith(COMMIT_TITLE_PREFIX)) {
      fate = 'keep'
      state = 'its last commit was not made by a subagent run'
    } else {
      const reachable = await reachableElsewhere(run, commit)
      if (reachable === true) {
        fate = 'remove'
        state = 'its commit is also on another branch, tag or HEAD'
      } else {
        fate = 'force'
        state =
          reachable === undefined
            ? 'git could not say whether its commit is anywhere else'
            : 'its commit is on no other branch or tag'
      }
    }
    branches.push({ name, commit, subject, fate, state })
  }

  const worktrees: LeftoverWorktree[] = []
  for (const id of [...ids].sort()) {
    const path = join(dir, id)
    const entry = registered.get(id)
    const onDisk = files.has(id)
    const isDir = onDisk && (await isRealDirectory(path))
    const owner =
      host.leases === undefined
        ? ({ state: 'none' } as const)
        : await host.leases.probe(leasePath(dir, id)).catch(
            (error: unknown) =>
              ({
                state: 'held',
                by: `an owner record that cannot be read (${errorMessage(error)})`,
              }) as const,
          )
    let fate: LeftoverFate
    let state: string
    if (owner.state === 'held') {
      fate = 'in-use'
      state = `in use by ${owner.by}`
    } else if (onDisk && !isDir) {
      fate = 'keep'
      state = 'not a directory'
    } else if (entry?.locked === true) {
      fate = 'keep'
      state = 'locked with git worktree lock'
    } else if (!isDir && entry === undefined) {
      fate = 'remove'
      state = 'only bookkeeping files are left'
    } else if (!isDir) {
      fate = 'remove'
      state = 'its directory is gone, git still lists it'
    } else if (owner.state === 'none') {
      fate = 'force'
      state = 'no record of the process that made it; it may be in use by an older wanli'
    } else if (entry === undefined) {
      fate = 'force'
      state = 'its process is gone; git no longer lists it, so its changes cannot be compared'
    } else {
      const changes = await unrecorded(
        run,
        host,
        dir,
        id,
        entry,
        branchTips.get(BRANCH_PREFIX + id),
      )
      fate = changes === undefined ? 'remove' : 'force'
      state = `its process is gone; ${changes ?? 'nothing in it would be lost'}`
    }
    worktrees.push({ id, path, fate, state })
  }
  return { dir, worktrees, branches, run, registered }
}

/** Why removing the worktree would lose something, or `undefined` when it would not. */
async function unrecorded(
  run: RunGit,
  host: WorktreeHost,
  dir: string,
  id: string,
  entry: Registered,
  branchTip: string | undefined,
): Promise<string | undefined> {
  const { head } = entry
  if (head === undefined || !/^[0-9a-f]{40,64}$/.test(head)) return 'its commit is unknown'
  try {
    // Not through the worktree's own `.git` file, which the subagent could have rewritten.
    const gitDir = resolve(
      resolve(host.projectRoot),
      await need(run, ['rev-parse', '--git-common-dir']),
    )
    // Listing changes nothing: what `git add` writes goes to a throwaway object directory beside the repository's.
    const objects = resolve(
      resolve(host.projectRoot),
      await need(run, ['rev-parse', '--git-path', 'objects']),
    )
    const scratch = await mkdtemp(join(dir, `${id}.objects-`))
    const location = {
      GIT_DIR: gitDir,
      GIT_WORK_TREE: join(dir, id),
      GIT_OBJECT_DIRECTORY: scratch,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate(objects),
    }
    let tree: string
    let staged: boolean
    try {
      tree = await treeOf(run, `${indexPath(dir, id)}.prune`, head, location)
      // What was staged and then deleted or changed on disk is in the worktree's own index only.
      const index = await ownIndex(gitDir, join(dir, id), id)
      const same = async (commit: string): Promise<boolean> =>
        index !== undefined &&
        (await run(['diff-index', '--cached', '--quiet', commit], { ...location, ...index })).ok
      staged = !(
        (await same(tree)) ||
        (await same(head)) ||
        (branchTip !== undefined && (await same(branchTip)))
      )
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
    if (staged) return 'it holds staged changes that are recorded on no branch'
    if (branchTip !== undefined) {
      if (tree === (await need(run, ['rev-parse', `${branchTip}^{tree}`]))) return undefined
    }
    if (tree !== (await need(run, ['rev-parse', `${head}^{tree}`]))) {
      return branchTip === undefined
        ? 'it holds changes that are recorded on no branch'
        : `it holds changes that differ from ${BRANCH_PREFIX}${id}`
    }
    const made = await need(run, ['log', '-1', '--format=%ae %s', head])
    if (made === `${AUTHOR_EMAIL} ${SNAPSHOT_TITLE}`) return undefined
    return (await reachableElsewhere(run, head)) === true
      ? undefined
      : 'it is at a commit that is on no branch'
  } catch (error) {
    return `its changes could not be compared (${errorMessage(error)})`
  }
}

/** One entry of GIT_ALTERNATE_OBJECT_DIRECTORIES: quoted when git would otherwise split or unquote it. */
function alternate(path: string): string {
  if (!path.includes(delimiter) && !path.startsWith('"') && !path.includes('\n')) return path
  const escaped = path.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
  return `"${escaped}"`
}

/** Where git keeps the index of the worktree at `root`, found without reading the worktree's `.git` file. */
async function ownIndex(
  gitDir: string,
  root: string,
  id: string,
): Promise<Record<string, string> | undefined> {
  const admin = join(gitDir, 'worktrees', id)
  try {
    // Relative with `worktree.useRelativePaths`.
    const points = resolve(admin, (await readFile(join(admin, 'gitdir'), 'utf8')).trim())
    if (!samePath(realpathExisting(dirname(points)), realpathExisting(root))) return undefined
  } catch {
    return undefined
  }
  return { GIT_DIR: admin, GIT_INDEX_FILE: join(admin, 'index') }
}

async function removeWorktree(
  run: RunGit,
  host: WorktreeHost,
  dir: string,
  item: LeftoverWorktree,
  isRegistered: boolean,
): Promise<string | undefined> {
  let lease: { release(): Promise<void> } | undefined
  try {
    lease = await host.leases?.take(leasePath(dir, item.id))
  } catch (error) {
    return `${item.path} was not removed: it is now in use (${errorMessage(error)})`
  }
  let removed = false
  try {
    if (isRegistered) {
      // Never `git worktree prune`: it would also drop the user's own worktrees whose directories are away.
      const gone = await run(['worktree', 'remove', '--force', item.path])
      if (!gone.ok) return `${item.path} was not removed (${gone.problem})`
    }
    if (await isRealDirectory(item.path)) {
      await rm(item.path, { recursive: true, force: true, maxRetries: 3 })
    }
    for (const file of [indexPath(dir, item.id), `${indexPath(dir, item.id)}.lock`]) {
      await rm(file, { force: true })
    }
    removed = true
    return undefined
  } catch (error) {
    return `${item.path} was not removed (${errorMessage(error)})`
  } finally {
    if (lease !== undefined) {
      await lease.release().catch(() => undefined)
    } else if (removed) {
      await rm(leasePath(dir, item.id), { force: true }).catch(() => undefined)
    }
  }
}

export function createWorktreeJanitor(host: WorktreeHost): WorktreeJanitor {
  return {
    async list() {
      const { dir, worktrees, branches } = await survey(host)
      return { dir, worktrees, branches }
    },
    async prune(options = {}) {
      const force = options.force === true
      const report: PruneReport = { removed: [], kept: [], problems: [] }
      const first = await survey(host)
      const busy = first.worktrees.filter((item) => item.fate === 'in-use')
      if (busy.length > 0) {
        report.refused = `Nothing was removed: ${busy
          .map((item) => `${item.path} is ${item.state}`)
          .join('; ')}. End that session first, then prune again.`
        return report
      }
      for (const item of first.worktrees) {
        if (item.fate === 'keep' || (item.fate === 'force' && !force)) {
          report.kept.push({ what: item.path, why: item.state })
          continue
        }
        const problem = await removeWorktree(
          first.run,
          host,
          first.dir,
          item,
          first.registered.has(item.id),
        )
        if (problem === undefined) report.removed.push(item.path)
        else report.problems.push(problem)
      }
      // Read again: a branch that was checked out in a removed worktree is free now, and one that moved is judged as it is.
      const second = await survey(host)
      for (const branch of second.branches) {
        if (branch.fate !== 'remove' && !(branch.fate === 'force' && force)) {
          report.kept.push({ what: branch.name, why: branch.state })
          continue
        }
        // Only if it still points at the commit that was judged.
        const deleted = await second.run([
          'update-ref',
          '-d',
          `refs/heads/${branch.name}`,
          branch.commit,
        ])
        if (deleted.ok) report.removed.push(`${branch.name} (was ${branch.commit.slice(0, 12)})`)
        else report.problems.push(`${branch.name} was not deleted (${deleted.problem})`)
      }
      return report
    },
  }
}
