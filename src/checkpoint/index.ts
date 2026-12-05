import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  appendFile,
  chmod,
  lstat,
  mkdir,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { HarnessError, errorMessage } from '../core/errors.ts'
import type { CheckpointSpan, Checkpointer } from '../core/types.ts'
import { SAFE_CONFIG, createGit, type Git, type GitResult } from './git.ts'

export interface CheckpointerOptions {
  /** Absolute project root whose files are recorded. */
  projectRoot: string
  /** Shadow git directory, outside the project. */
  storeDir: string
  onWarning?: (warning: string) => void
  /** Source of `PATH` for the git child process; defaults to `process.env`. Nothing else is passed on. */
  env?: Record<string, string | undefined>
  /** Git program to run; defaults to `git` found on `PATH`. */
  git?: string
  /** Files larger than this are left out of checkpoints. */
  maxFileBytes?: number
  /** A `save` that takes longer is given up and checkpoints stop for this process. */
  saveTimeoutMs?: number
  /** Loose objects in the shadow directory above which it is packed. */
  gcLooseObjects?: number
}

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024
const DEFAULT_SAVE_TIMEOUT_MS = 60_000
const DEFAULT_GC_LOOSE_OBJECTS = 2000
const RESTORE_TIMEOUT_MS = 10 * 60_000
/** New checkpoints between two looks at how many loose objects there are. */
const GC_CHECK_EVERY = 25
const KEEP_REF = 'refs/wanli/checkpoints'
const STATE_DIR = '.wanli'
const NAMED_IN_WARNING = 5
const STAT_BATCH = 256
const ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/**
 * Highest-precedence attributes: nothing a `.gitattributes` file of the
 * workspace says may run a filter or change the bytes that are stored.
 */
const ATTRIBUTES = '* -text -eol -crlf -filter -ident -working-tree-encoding\n'

class GitFailure extends Error {
  readonly timedOut: boolean

  constructor(message: string, timedOut = false) {
    super(message)
    this.timedOut = timedOut
  }
}

/**
 * Records the workspace in a git directory of its own, kept outside the
 * project, and restores from it. The project's `.git` is never opened.
 *
 * A checkpoint id is the hash of a git tree. It holds every file git would
 * call untracked-or-tracked under the project's `.gitignore` files, except
 * `.git` entries, the top-level `.wanli/`, files above the size limit and
 * files that cannot be read. Files of nested repositories are recorded like
 * any other file; their `.git` is not.
 */
export function createCheckpointer(options: CheckpointerOptions): Checkpointer {
  const projectRoot = resolve(options.projectRoot)
  const storeDir = resolve(options.storeDir)
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const saveTimeoutMs = options.saveTimeoutMs ?? DEFAULT_SAVE_TIMEOUT_MS
  const gcLooseObjects = options.gcLooseObjects ?? DEFAULT_GC_LOOSE_OBJECTS
  const git = createGit({
    program: options.git ?? 'git',
    gitDir: storeDir,
    workTree: projectRoot,
    env: options.env ?? process.env,
  })

  /** Never recorded, whatever the workspace's ignore files say. */
  const alwaysExcluded = [STATE_DIR]
  const storeInProject = relative(projectRoot, storeDir)
  if (storeInProject === '') {
    alwaysExcluded.push('.')
  } else if (!storeInProject.startsWith('..') && !isAbsolute(storeInProject)) {
    alwaysExcluded.push(storeInProject.split(sep).join('/'))
  }
  const fixedPathspec = ['.', ...alwaysExcluded.map((path) => `:(exclude,literal)${path}`)]

  const warned = new Set<string>()
  const warn = (warning: string): void => {
    if (warned.has(warning)) return
    warned.add(warning)
    try {
      options.onWarning?.(warning)
    } catch {
      // A failing warning sink must not turn into a failing save.
    }
  }
  const skippedReported = new Set<string>()

  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task)
    queue = next.catch(() => undefined)
    return next
  }

  let ready = false
  /** Why checkpoints stopped for this process. */
  let disabled: string | undefined
  /** Tree of the newest commit that keeps checkpoints from being collected. */
  let keptTree: string | undefined
  let keptCommit: string | undefined
  let sinceGcCheck = GC_CHECK_EVERY

  const must = async (
    args: string[],
    runOptions: Parameters<Git['run']>[1] & { deadline?: number } = {},
  ): Promise<string> => {
    const { deadline, ...rest } = runOptions
    const timeoutMs = deadline !== undefined ? Math.max(1, deadline - Date.now()) : undefined
    let result = await git.run(args, { ...rest, ...(timeoutMs !== undefined ? { timeoutMs } : {}) })
    if (isLockFailure(result) && (await clearStaleLock())) {
      result = await git.run(args, { ...rest, ...(timeoutMs !== undefined ? { timeoutMs } : {}) })
    }
    if (result.spawnError !== undefined) {
      throw new GitFailure(`git could not be started (${errorMessage(result.spawnError)})`)
    }
    if (result.timedOut) {
      await rm(join(storeDir, 'index.lock'), { force: true }).catch(() => undefined)
      throw new GitFailure(`git ${args[0] ?? ''} took too long`, true)
    }
    if (result.code !== 0) {
      throw new GitFailure(`git ${args[0] ?? ''} failed: ${firstLines(result.stderr)}`)
    }
    return result.stdout
  }

  /** A lock left by a process that died would otherwise block every later checkpoint. */
  const clearStaleLock = async (): Promise<boolean> => {
    const lock = join(storeDir, 'index.lock')
    try {
      const info = await stat(lock)
      if (Date.now() - info.mtimeMs < 2 * Math.max(saveTimeoutMs, 30_000)) return false
      await rm(lock, { force: true })
      return true
    } catch {
      return false
    }
  }

  const init = async (deadline: number): Promise<void> => {
    if (ready) return
    await mkdir(storeDir, { recursive: true, mode: 0o700 })
    // Objects are readable copies of files that may be private in the workspace.
    await chmod(storeDir, 0o700)
    if (!(await exists(join(storeDir, 'HEAD')))) {
      await must(['init', '--quiet', '--bare', '--template=', storeDir], {
        workTree: null,
        deadline,
      })
      const lines = SAFE_CONFIG.map(([key, value]) => {
        const dot = key.indexOf('.')
        return `[${key.slice(0, dot)}]\n\t${key.slice(dot + 1)} = ${JSON.stringify(value)}\n`
      })
      await appendFile(join(storeDir, 'config'), lines.join(''))
    }
    await mkdir(join(storeDir, 'info'), { recursive: true })
    await writeFile(join(storeDir, 'info', 'attributes'), ATTRIBUTES)
    await writeFile(join(storeDir, 'info', 'exclude'), '')
    const kept = await git.run(['rev-parse', '--verify', '--quiet', KEEP_REF], {
      timeoutMs: Math.max(1, deadline - Date.now()),
    })
    if (kept.timedOut) throw new GitFailure('git rev-parse took too long', true)
    if (kept.code === 0) {
      keptCommit = kept.stdout.trim()
      keptTree = (
        await must(['rev-parse', '--verify', `${keptCommit}^{tree}`], { deadline })
      ).trim()
    }
    ready = true
  }

  /** Files of a repository nested at `dir`, as that repository's own ignore files select them. */
  const nestedFiles = async (
    dir: string,
    deadline?: number,
  ): Promise<{ repos: string[]; files: string[] }> => {
    const files: string[] = []
    const repos: string[] = []
    const pending = [dir]
    while (pending.length > 0) {
      const current = pending.pop() as string
      repos.push(current)
      const out = await must(['ls-files', '-z', '--others', '--exclude-standard'], {
        workTree: join(projectRoot, display(current).split('/').join(sep)),
        // Never written: a file that does not exist reads as an empty index.
        indexFile: join(storeDir, 'wanli-empty-index'),
        ...(deadline !== undefined ? { deadline } : {}),
      })
      for (const entry of splitZ(out)) {
        if (entry.endsWith('/')) pending.push(`${current}/${entry.slice(0, -1)}`)
        else files.push(`${current}/${entry}`)
      }
    }
    return { repos, files }
  }

  /**
   * Makes the index of the shadow directory match the workspace and returns
   * the tree. Paths are git paths as latin1 strings.
   */
  const stage = async (deadline?: number): Promise<string> => {
    const timed = deadline !== undefined ? { deadline } : {}
    const listed = splitZ(
      await must(
        ['ls-files', '-z', '--others', '--modified', '--exclude-standard', '--', ...fixedPathspec],
        timed,
      ),
    )
    const candidates = new Set<string>()
    const repos: string[] = []
    const nested: string[] = []
    for (const entry of listed) {
      if (!entry.endsWith('/')) {
        candidates.add(entry)
        continue
      }
      // A directory with a `.git` and no recorded file: git would store it as a submodule link.
      const found = await nestedFiles(entry.slice(0, -1), deadline)
      repos.push(...found.repos)
      for (const file of found.files) {
        candidates.add(file)
        nested.push(file)
      }
    }

    const skip = new Set<string>()
    const tooLarge: string[] = []
    const nowDirs: string[] = []
    const measure = async (paths: readonly string[]): Promise<void> => {
      for (let start = 0; start < paths.length; start += STAT_BATCH) {
        const batch = paths.slice(start, start + STAT_BATCH)
        const infos = await Promise.all(batch.map((path) => lstatOrUndefined(absolute(path))))
        infos.forEach((info, i) => {
          if (info !== undefined && info.isFile() && info.size > maxFileBytes) {
            skip.add(batch[i] as string)
            tooLarge.push(batch[i] as string)
          } else if (info !== undefined && info.isDirectory()) {
            nowDirs.push(batch[i] as string)
          }
        })
      }
    }
    await measure([...candidates])
    // A recorded file that is a directory now. Should it be a repository, git would
    // store it as a submodule link unless its files are recorded one by one.
    if (nowDirs.length > 0) {
      await must(['update-index', '--force-remove', '-z', '--stdin'], {
        input: joinZ(nowDirs),
        ...timed,
      })
      for (const dir of nowDirs) {
        candidates.delete(dir)
        if (!(await exists(Buffer.concat([absolute(dir), Buffer.from(`${sep}.git`)])))) continue
        const found = await nestedFiles(dir, deadline)
        repos.push(...found.repos)
        for (const file of found.files) {
          candidates.add(file)
          nested.push(file)
        }
        await measure(found.files)
      }
    }

    const addAll = async (): Promise<void> => {
      const recordable = nested.filter((path) => !skip.has(path))
      if (recordable.length > 0) {
        await must(['update-index', '--add', '--remove', '-z', '--stdin'], {
          input: joinZ(recordable),
          ...timed,
        })
      }
      // Git takes a repository as a plain directory only once a file below it is recorded.
      const occupied = new Set<string>()
      for (const path of recordable) {
        for (let cut = path.lastIndexOf('/'); cut > 0; cut = path.lastIndexOf('/', cut - 1)) {
          const dir = path.slice(0, cut)
          if (occupied.has(dir)) break
          occupied.add(dir)
        }
      }
      const excluded = [...skip, ...repos.filter((dir) => !occupied.has(dir))]
      await must(['add', '--all', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        input: joinZ([...fixedPathspec, ...excluded.map((path) => `:(exclude,literal)${path}`)]),
        ...timed,
      })
    }

    const unreadable: string[] = []
    if (candidates.size > 0) {
      try {
        await addAll()
      } catch (error) {
        if (error instanceof GitFailure && error.timedOut) throw error
        // Most likely a file that cannot be read; leave those out and try once more.
        for (const path of candidates) {
          if (skip.has(path)) continue
          const info = await lstatOrUndefined(absolute(path))
          if (info === undefined || !info.isFile()) continue
          if (!(await readable(absolute(path)))) {
            skip.add(path)
            unreadable.push(path)
          }
        }
        if (unreadable.length === 0) throw error
        await addAll()
      }
    }

    // Recorded earlier, and now ignored or skipped: no longer part of the workspace as recorded.
    const ignoredNow = splitZ(
      await must(['ls-files', '-z', '--cached', '--ignored', '--exclude-standard'], timed),
    )
    const drop = [...ignoredNow, ...skip]
    if (drop.length > 0) {
      await must(['update-index', '--force-remove', '-z', '--stdin'], {
        input: joinZ(drop),
        ...timed,
      })
    }
    reportSkipped(tooLarge, `larger than ${formatBytes(maxFileBytes)}`)
    reportSkipped(unreadable, 'that cannot be read')
    return (await must(['write-tree'], timed)).trim()
  }

  const reportSkipped = (paths: string[], why: string): void => {
    const fresh = paths.filter((path) => !skippedReported.has(path))
    if (fresh.length === 0) return
    for (const path of fresh) skippedReported.add(path)
    const named = fresh.slice(0, NAMED_IN_WARNING).map(display).join(', ')
    const more = fresh.length - Math.min(fresh.length, NAMED_IN_WARNING)
    warn(
      `Checkpoints leave out ${fresh.length === 1 ? 'a file' : 'files'} ${why}; undo will not restore ${
        fresh.length === 1 ? 'it' : 'them'
      }: ${named}${more > 0 ? ` and ${more} more` : ''}`,
    )
  }

  /** Keeps `tree` reachable, so that packing the shadow directory never drops a checkpoint. */
  const keep = async (tree: string, deadline?: number): Promise<void> => {
    if (tree === keptTree) return
    const timed = deadline !== undefined ? { deadline } : {}
    // Another process may have moved the ref; building on a stale parent would orphan its checkpoints.
    for (let attempt = 0; ; attempt++) {
      const current = await git.run(['rev-parse', '--verify', '--quiet', KEEP_REF], {
        timeoutMs: deadline !== undefined ? Math.max(1, deadline - Date.now()) : RESTORE_TIMEOUT_MS,
      })
      if (current.timedOut) throw new GitFailure('git rev-parse took too long', true)
      const parent = current.code === 0 ? current.stdout.trim() : undefined
      const commit = (
        await must(
          [
            'commit-tree',
            tree,
            ...(parent !== undefined ? ['-p', parent] : []),
            '-m',
            'checkpoint',
          ],
          timed,
        )
      ).trim()
      try {
        // An empty old value means: only if the ref does not exist yet.
        await must(['update-ref', KEEP_REF, commit, parent ?? ''], timed)
      } catch (error) {
        if (attempt < 3 && !(error instanceof GitFailure && error.timedOut)) continue
        throw error
      }
      keptCommit = commit
      break
    }
    keptTree = tree
    sinceGcCheck += 1
  }

  /** Packs loose objects now and then. Every checkpoint stays; packing only makes them smaller. */
  const maybeGc = async (): Promise<void> => {
    if (sinceGcCheck < GC_CHECK_EVERY) return
    sinceGcCheck = 0
    const counted = await git.run(['count-objects'])
    const loose = Number.parseInt(counted.stdout, 10)
    if (counted.code !== 0 || !(loose > gcLooseObjects)) return
    await git.run(['gc', '--quiet'], { detached: true })
  }

  /** A buffer, because a file name need not be valid UTF-8. */
  const absolute = (gitPath: string): Buffer =>
    Buffer.concat([Buffer.from(projectRoot + sep), Buffer.from(gitPath, 'latin1')])

  const save = async (): Promise<string | undefined> => {
    if (disabled !== undefined) return undefined
    try {
      const deadline = Date.now() + saveTimeoutMs
      await init(deadline)
      const tree = await stage(deadline)
      const isNew = tree !== keptTree
      await keep(tree, deadline)
      if (isNew) void serial(maybeGc)
      return tree
    } catch (error) {
      if (error instanceof GitFailure && error.timedOut) {
        disabled = `Checkpoints are off for this run: recording the workspace took longer than ${Math.round(
          saveTimeoutMs / 1000,
        )}s. Undo is not available.`
        warn(disabled)
      } else {
        warn(`Checkpoint not taken, undo may be unavailable: ${errorMessage(error)}`)
      }
      return undefined
    }
  }

  const mustBeCheckpoint = async (id: string): Promise<void> => {
    if (!ID_PATTERN.test(id)) throw failed(`"${id}" is not a checkpoint id.`)
    const type = await git.run(['cat-file', '-t', id], { timeoutMs: RESTORE_TIMEOUT_MS })
    if (type.spawnError !== undefined) {
      throw new GitFailure(`git could not be started (${errorMessage(type.spawnError)})`)
    }
    if (type.code !== 0 || type.stdout.trim() !== 'tree') {
      throw failed(`Checkpoint ${id} does not exist for this project.`)
    }
  }

  const restore = (id: string): Promise<string[]> =>
    restoring('all', async () => {
      await mustBeCheckpoint(id)
      return id
    })

  /**
   * Takes back what the spans changed and keeps what was changed since: a file
   * nobody touched after a span goes back as it was before it, a file changed
   * since is merged line by line, and a change that cannot be merged refuses
   * the whole revert before anything is written.
   */
  const revert = (spans: readonly CheckpointSpan[]): Promise<string[]> =>
    restoring('differing', async (current, deadline) => {
      for (const span of spans) {
        await mustBeCheckpoint(span.from)
        if (span.to !== undefined) await mustBeCheckpoint(span.to)
      }
      const raw = (from: string, to: string): Promise<RawChange[]> =>
        must(['diff-tree', '-r', '-z', '--no-renames', '--raw', '--no-abbrev', from, to], {
          deadline,
        }).then(parseRaw)
      /** For each path a span changed, what the workspace is to hold instead of what it holds. */
      const result = new Map<string, Entry>()
      const conflicts = new Map<string, string>()
      const mergeDir = join(storeDir, `wanli-merge-${randomUUID()}`)
      let merged = 0
      const mergeContent = async (
        now: Entry,
        after: Entry,
        before: Entry,
      ): Promise<string | undefined> => {
        if (merged === 0) await mkdir(mergeDir, { recursive: true, mode: 0o700 })
        merged += 1
        const names: string[] = []
        for (const [label, entry] of [
          ['now', now],
          ['after', after],
          ['before', before],
        ] as const) {
          const name = join(mergeDir, `${merged}-${label}`)
          const blob = await must(['cat-file', 'blob', entry.object], { workTree: null, deadline })
          await writeFile(name, Buffer.from(blob, 'latin1'), { mode: 0o600 })
          names.push(name)
        }
        const run = await git.run(['merge-file', '-p', '-q', ...names], {
          workTree: null,
          timeoutMs: Math.max(1, deadline - Date.now()),
        })
        if (run.spawnError !== undefined) {
          throw new GitFailure(`git could not be started (${errorMessage(run.spawnError)})`)
        }
        if (run.timedOut) throw new GitFailure('git merge-file took too long', true)
        // Above zero: that many conflicts, or a file git does not merge (binary).
        if (run.code !== 0) return undefined
        return (
          await must(['hash-object', '-w', '--stdin'], {
            workTree: null,
            input: run.stdout,
            deadline,
          })
        ).trim()
      }
      /** `now` without the change from `before` to `after`; a string says why that cannot be worked out. */
      const without = async (now: Entry, after: Entry, before: Entry): Promise<Entry | string> => {
        if (sameEntry(now, after)) return before
        if (sameEntry(now, before)) return now
        if (isAbsent(before)) {
          return isAbsent(now)
            ? 'the turn made it; it was removed and made again since'
            : 'the turn made it and it was changed since'
        }
        if (isAbsent(after)) return 'the turn removed it and it was made again since'
        if (isAbsent(now)) return 'the turn changed it and it was removed since'
        if (!isRegular(now) || !isRegular(after) || !isRegular(before)) {
          return 'a symbolic link cannot be merged'
        }
        const mode = now.mode === after.mode ? before.mode : now.mode
        if (after.object === before.object || now.object === before.object) {
          return { mode, object: now.object }
        }
        if (now.object === after.object) return { mode, object: before.object }
        const object = await mergeContent(now, after, before)
        return object !== undefined
          ? { mode, object }
          : 'it was changed since in the same lines, or is not text'
      }
      try {
        // Newest first: each span is taken out of what is left once the later ones are out.
        for (const span of [...spans].reverse()) {
          const since =
            span.to !== undefined
              ? new Map((await raw(span.to, current)).map((change) => [change.path, change.new]))
              : undefined
          for (const change of await raw(span.from, span.to ?? current)) {
            if (conflicts.has(change.path)) continue
            const now = result.get(change.path) ?? since?.get(change.path) ?? change.new
            const next = await without(now, change.new, change.old)
            if (typeof next === 'string') conflicts.set(change.path, next)
            else result.set(change.path, next)
          }
        }
      } finally {
        if (merged > 0) await rm(mergeDir, { recursive: true, force: true }).catch(() => undefined)
      }
      if (conflicts.size > 0) {
        const named = [...conflicts]
          .slice(0, NAMED_IN_WARNING)
          .map(([path, why]) => `${display(path)} (${why})`)
          .join('; ')
        const more = conflicts.size - Math.min(conflicts.size, NAMED_IN_WARNING)
        throw failed(
          `Cannot undo: ${conflicts.size === 1 ? 'a file was' : `${conflicts.size} files were`} changed after the turn in a way that does not merge with taking the turn's changes back: ${named}${
            more > 0 ? ` and ${more} more` : ''
          }. Nothing was changed. Take the turn's changes out of ${
            conflicts.size === 1 ? 'that file' : 'those files'
          } by hand, or put ${conflicts.size === 1 ? 'it' : 'them'} back as the turn left ${
            conflicts.size === 1 ? 'it' : 'them'
          }, then undo again.`,
        )
      }
      let entries = ''
      for (const [path, entry] of result) {
        entries += `${isAbsent(entry) ? '0' : entry.mode} ${entry.object}\t${path}\0`
      }
      if (entries === '') return current
      // Worked out in an index of its own: the real one has to keep saying what is in the workspace.
      // Its name is this call's alone: another session may be undoing in this store right now.
      const indexFile = join(storeDir, `wanli-revert-index-${randomUUID()}`)
      let tree: string
      try {
        await must(['read-tree', current], { indexFile, deadline })
        await must(['update-index', '-z', '--index-info'], { indexFile, input: entries, deadline })
        tree = (await must(['write-tree'], { indexFile, deadline })).trim()
      } finally {
        await rm(indexFile, { force: true }).catch(() => undefined)
        await rm(`${indexFile}.lock`, { force: true }).catch(() => undefined)
      }
      // Git makes room for a file by dropping what lies below its name, and the other way round.
      const dropped = (await raw(current, tree)).find((change) => {
        const planned = result.get(change.path)
        return planned === undefined || !sameEntry(change.new, planned)
      })
      if (dropped !== undefined) {
        throw failed(
          `Cannot undo: ${display(dropped.path)} was made after the turn and is in the way of a file to put back. Move it away and undo again.`,
        )
      }
      return tree
    })

  /**
   * Makes the workspace match the tree `target` resolves to, given the tree of
   * the workspace as it is, and returns the paths that changed. `all` also
   * rewrites a file that changed since that tree was taken; `differing` writes
   * only where the two trees differ and gives up when such a file has changed.
   */
  const restoring = async (
    scope: 'all' | 'differing',
    target: (current: string, deadline: number) => Promise<string>,
  ): Promise<string[]> => {
    try {
      const deadline = Date.now() + RESTORE_TIMEOUT_MS
      await init(deadline)
      const current = await stage(deadline)
      const id = await target(current, deadline)
      if (current === id) return []
      const changes = parseNameStatus(
        await must(['diff-tree', '-r', '-z', '--no-renames', '--name-status', current, id], {
          deadline,
        }),
      )
      await refuseToDestroyUnrecorded(changes)
      const modes = new Map<string, number>()
      for (const change of changes) {
        if (change.status !== 'M') continue
        const info = await lstatOrUndefined(absolute(change.path))
        if (info !== undefined && info.isFile()) modes.set(change.path, info.mode & 0o777)
      }
      await must(
        scope === 'all'
          ? ['read-tree', '--reset', '-u', id]
          : ['read-tree', '-m', '-u', current, id],
        { deadline },
      )
      // Git keeps only the executable bit; a rewritten file keeps the other bits it had.
      for (const [path, before] of modes) {
        const info = await lstatOrUndefined(absolute(path))
        if (info === undefined || !info.isFile()) continue
        const executable = (info.mode & 0o100) !== 0
        const wanted = (before & 0o666) | (executable ? (before & 0o444) >> 2 : 0)
        if (wanted !== (info.mode & 0o777)) await chmod(absolute(path), wanted)
      }
      return [...new Set(changes.map((change) => display(change.path)))]
    } catch (error) {
      if (error instanceof HarnessError) throw error
      throw failed(`The workspace could not be restored: ${errorMessage(error)}`, error)
    }
  }

  /**
   * Git replaces whatever stands where a recorded file has to go. Files the
   * checkpoint knows nothing about (ignored, skipped) would be lost that way,
   * so such a restore is refused before anything is changed.
   */
  const refuseToDestroyUnrecorded = async (changes: readonly Change[]): Promise<void> => {
    const leaving = new Set(
      changes.filter((change) => change.status !== 'A').map((change) => change.path),
    )
    const checkedDirs = new Set<string>()
    for (const change of changes) {
      if (change.status === 'D') continue
      const parts = change.path.split('/')
      for (let depth = 1; depth < parts.length; depth++) {
        const dir = parts.slice(0, depth).join('/')
        if (checkedDirs.has(dir)) continue
        checkedDirs.add(dir)
        const info = await lstatOrUndefined(absolute(dir))
        if (info === undefined) break
        if (!info.isDirectory() && !leaving.has(dir)) {
          throw failed(
            `Cannot restore ${display(change.path)}: ${display(dir)} is in the way and is not part of any checkpoint. Move it away and undo again.`,
          )
        }
      }
      const info = await lstatOrUndefined(absolute(change.path))
      if (info === undefined || !info.isDirectory()) continue
      const unrecorded = await firstUnrecorded(change.path, leaving)
      if (unrecorded !== undefined) {
        throw failed(
          `Cannot restore ${display(change.path)}: a directory of that name holds ${display(
            unrecorded,
          )}, which is not part of any checkpoint. Move it away and undo again.`,
        )
      }
    }
  }

  /** First entry below directory `dir` that is not a recorded file about to be removed. */
  const firstUnrecorded = async (
    dir: string,
    leaving: ReadonlySet<string>,
  ): Promise<string | undefined> => {
    const pending = [dir]
    while (pending.length > 0) {
      const current = pending.pop() as string
      const entries = await readdir(absolute(current), { encoding: 'latin1', withFileTypes: true })
      for (const entry of entries) {
        const path = `${current}/${entry.name}`
        if (entry.isDirectory()) pending.push(path)
        else if (!leaving.has(path)) return path
      }
    }
    return undefined
  }

  return {
    save: () => serial(save),
    restore: (id) => serial(() => restore(id)),
    revert: (spans) => serial(() => revert(spans)),
  }
}

interface Change {
  status: string
  path: string
}

function failed(message: string, cause?: unknown): HarnessError {
  return new HarnessError('checkpoint_failed', message, cause !== undefined ? { cause } : undefined)
}

/** A path in a tree: mode `000000` when it is not there. */
interface Entry {
  mode: string
  object: string
}

interface RawChange {
  /** The path on the left-hand side. */
  old: Entry
  /** The path on the right-hand side. */
  new: Entry
  path: string
}

function parseRaw(out: string): RawChange[] {
  const fields = splitZ(out)
  const changes: RawChange[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, mode, oldObject, object] = (fields[i] as string).slice(1).split(' ')
    if (oldMode === undefined || mode === undefined) continue
    if (oldObject === undefined || object === undefined) continue
    changes.push({
      old: { mode: oldMode, object: oldObject },
      new: { mode, object },
      path: fields[i + 1] as string,
    })
  }
  return changes
}

function isAbsent(entry: Entry): boolean {
  return entry.mode === '000000'
}

function isRegular(entry: Entry): boolean {
  return entry.mode === '100644' || entry.mode === '100755'
}

function sameEntry(a: Entry, b: Entry): boolean {
  return a.mode === b.mode && (isAbsent(a) || a.object === b.object)
}

function parseNameStatus(out: string): Change[] {
  const fields = splitZ(out)
  const changes: Change[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    changes.push({ status: (fields[i] as string).charAt(0), path: fields[i + 1] as string })
  }
  return changes
}

function isLockFailure(result: GitResult): boolean {
  return result.code !== 0 && result.stderr.includes('index.lock')
}

function splitZ(out: string): string[] {
  return out.split('\0').filter((entry) => entry !== '')
}

function joinZ(entries: readonly string[]): string {
  return entries.map((entry) => `${entry}\0`).join('')
}

function display(gitPath: string): string {
  return Buffer.from(gitPath, 'latin1').toString('utf8')
}

function firstLines(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return lines.slice(0, 3).join('; ') || 'no error output'
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${bytes} bytes`
}

async function exists(path: string | Buffer): Promise<boolean> {
  return (await lstatOrUndefined(path)) !== undefined
}

async function lstatOrUndefined(path: string | Buffer) {
  try {
    return await lstat(path)
  } catch {
    return undefined
  }
}

async function readable(path: string | Buffer): Promise<boolean> {
  try {
    await access(path, constants.R_OK)
    return true
  } catch {
    return false
  }
}
