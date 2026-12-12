import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  openWorktreeJanitor,
  type LeftoverFate,
  type Leftovers,
  type PruneReport,
  type WorktreeJanitor,
} from '../app.ts'
import { UsageError } from './args.ts'
import { oneLine, visible } from './style.ts'

export const WORKTREES_HELP = `Usage: wanli worktrees [list] [--cwd <dir>]
       wanli worktrees prune [--force] [--cwd <dir>]

A subagent that runs with "worktree: true" works in a git worktree under
<WANLI_HOME>-worktrees/<project> (default ~/.wanli-worktrees/) and leaves its
changes on a branch wanli/task-<id>. The worktree is removed when the subagent
ends; one whose process was killed stays, and the branches stay until you
delete them.

  list    Shows the worktrees and wanli/task-* branches of this project and
          what prune would do with each. Changes nothing.
  prune   Removes worktrees whose process is gone and whose content is on
          their wanli/task-* branch or unchanged, and deletes wanli/task-*
          branches whose commit is also on another branch, on a tag or in HEAD.

      --force   With prune: also remove worktrees with changes recorded
                nowhere or with no record of their process, and delete
                wanli/task-* branches whose commit is nowhere else. A branch
                applied with "git apply" counts as nowhere else.

Never removed, with or without --force: anything that is not a subagent
worktree in that directory or a wanli/task-<id> branch whose last commit a
subagent run made; a branch that is checked out; a worktree you locked. While
a running wanli holds one of the worktrees, prune removes nothing at all.

In an interactive session: /worktrees and /worktrees prune [--force].
Neither starts an MCP server or needs a model key.
`

const FATE: Record<LeftoverFate, string> = {
  remove: 'prune removes it',
  force: 'kept by prune, removed by prune --force',
  keep: 'never removed by prune',
  'in-use': 'in use, prune refuses to run',
}

/** Paths, branch names and commit titles come from the repository: nothing of theirs is acted on by the terminal. */
function shown(text: string): string {
  return visible(oneLine(text, 300))
}

export function leftoverLines(found: Leftovers): string[] {
  if (found.worktrees.length === 0 && found.branches.length === 0) {
    return [`No subagent worktrees in ${shown(found.dir)} and no wanli/task-* branches.`]
  }
  const lines: string[] = []
  if (found.worktrees.length > 0) {
    lines.push(`Subagent worktrees in ${shown(found.dir)}:`)
    for (const item of found.worktrees) {
      lines.push(`  ${item.id}  ${FATE[item.fate]}: ${shown(item.state)}`)
    }
  }
  if (found.branches.length > 0) {
    lines.push('Branches:')
    for (const branch of found.branches) {
      lines.push(
        `  ${branch.name}  ${branch.commit.slice(0, 12)}  ${shown(branch.subject)}`,
        `      ${FATE[branch.fate]}: ${shown(branch.state)}`,
      )
    }
  }
  return lines
}

export function pruneLines(report: PruneReport, force: boolean): string[] {
  if (report.refused !== undefined) return [shown(report.refused)]
  const lines: string[] = []
  for (const what of report.removed) lines.push(`removed ${shown(what)}`)
  for (const kept of report.kept) lines.push(`kept    ${shown(kept.what)}: ${shown(kept.why)}`)
  for (const problem of report.problems) lines.push(`failed  ${shown(problem)}`)
  if (lines.length === 0) lines.push('Nothing to prune.')
  if (!force && report.kept.length > 0) {
    lines.push('prune --force also removes what is only on a wanli/task-* branch or in a worktree.')
  }
  return lines
}

function parse(words: readonly string[], usage: string): { prune: boolean; force: boolean } {
  let action: string | undefined
  let force = false
  for (const word of words) {
    if (word === '--force') force = true
    else if (action === undefined && (word === 'list' || word === 'prune')) action = word
    else throw new UsageError(`${usage} (got "${word}")`)
  }
  if (force && action !== 'prune') throw new UsageError(`--force goes with prune. ${usage}`)
  return { prune: action === 'prune', force }
}

/** Runs `list` or `prune`; resolves `false` when prune refused or something could not be removed. */
async function act(
  words: readonly string[],
  usage: string,
  janitor: WorktreeJanitor,
  line: (text: string) => void,
): Promise<boolean> {
  const { prune, force } = parse(words, usage)
  if (!prune) {
    for (const text of leftoverLines(await janitor.list())) line(text)
    return true
  }
  const report = await janitor.prune({ force })
  for (const text of pruneLines(report, force)) line(text)
  return report.refused === undefined && report.problems.length === 0
}

/** `/worktrees [prune [--force]]`. */
export async function worktreesCommand(
  arg: string,
  janitor: WorktreeJanitor,
  line: (text: string) => void,
): Promise<void> {
  try {
    await act(
      arg.split(/\s+/).filter(Boolean),
      'Usage: /worktrees [prune [--force]]',
      janitor,
      line,
    )
  } catch (error) {
    line(shown(error instanceof Error ? error.message : String(error)))
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export interface WorktreesIO {
  cwd: string
  env: Record<string, string | undefined>
  stdout: { write(text: string): unknown }
}

/** `wanli worktrees [list|prune]`. */
export async function runWorktrees(argv: readonly string[], io: WorktreesIO): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    io.stdout.write(WORKTREES_HELP)
    return 0
  }
  const words: string[] = []
  let cwd = io.cwd
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i] ?? ''
    if (word === '--cwd') {
      const value = argv[(i += 1)]
      if (value === undefined) throw new UsageError('--cwd needs a directory')
      cwd = resolve(io.cwd, value)
    } else {
      words.push(word)
    }
  }
  if (!isDirectory(cwd)) throw new UsageError(`--cwd: ${cwd} is not a directory`)
  const janitor = openWorktreeJanitor({ cwd, env: io.env })
  const ok = await act(
    words,
    'Usage: wanli worktrees [list|prune [--force]] [--cwd <dir>]',
    janitor,
    (text) => io.stdout.write(`${text}\n`),
  )
  return ok ? 0 : 1
}
