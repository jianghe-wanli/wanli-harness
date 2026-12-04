import { spawnSync } from 'node:child_process'
import type { MemoryScope, MemoryStore } from '../app.ts'

export const MEMORY_HELP = [
  '/memory                          what is remembered: files, topics and how much of the budget they use',
  '/memory show [user|project] [topic]   print MEMORY.md or one topic',
  '/memory add [--user] <text>      add a line to the project MEMORY.md (--user: to yours, for every project)',
  '/memory edit [user|project] [topic]   open the file in $VISUAL or $EDITOR, or print its path',
  '/memory rm [user|project] <topic>     delete a topic',
  '/memory clear [--user]           delete all project memory (--user: all of yours)',
]

const NEW_SESSIONS = 'This session keeps the memory it started with; new sessions see the change.'

export interface MemoryCommandEnv {
  store: MemoryStore
  line(text: string): void
  /** Asks a yes/no question; resolves false when input is closed. */
  confirm(question: string): Promise<boolean>
  env: Record<string, string | undefined>
  /** Whether an editor can take over the terminal. */
  terminal: boolean
  /** Runs the editor on a file; for tests. Resolves the exit status, or an error text. */
  edit?: (editor: string, path: string) => number | string
}

interface Target {
  scope: MemoryScope
  topic?: string
}

function isScope(word: string | undefined): word is MemoryScope {
  return word === 'user' || word === 'project'
}

/** `[user|project] [topic]`; a bare topic is the project's, or the user's when only that exists. */
function target(store: MemoryStore, words: string[]): Target {
  const [first, second] = words
  if (words.length > 2 || (words.length === 2 && !isScope(first))) {
    throw new UsageError('Expected: [user|project] [topic]')
  }
  if (isScope(first))
    return second === undefined ? { scope: first } : { scope: first, topic: second }
  if (first === undefined) return { scope: 'project' }
  const inProject = store.read('project', first) !== undefined
  const scope = !inProject && store.read('user', first) !== undefined ? 'user' : 'project'
  return { scope, topic: first }
}

class UsageError extends Error {}

function name(where: Target): string {
  return where.topic === undefined
    ? `${where.scope} MEMORY.md`
    : `${where.scope} topic "${where.topic}"`
}

function runEditor(editor: string, path: string): number | string {
  // $EDITOR may carry arguments ("code -w"), so it goes through the shell. The path is our own and holds no quote.
  const result =
    process.platform === 'win32'
      ? spawnSync(`${editor} "${path}"`, { stdio: 'inherit', shell: true })
      : spawnSync(`${editor} "$1"`, ['wanli-memory', path], { stdio: 'inherit', shell: '/bin/sh' })
  if (result.error !== undefined) return result.error.message
  return result.status ?? 1
}

function overview(env: MemoryCommandEnv): void {
  const { store } = env
  let empty = true
  for (const scope of ['user', 'project'] as const) {
    const summary = store.summary(scope)
    const { budget } = summary
    env.line(`${scope} memory  ${summary.dir}`)
    if (summary.indexLines === 0 && summary.topics.length === 0) {
      env.line('  (empty)')
      continue
    }
    empty = false
    env.line(
      `  MEMORY.md  ${summary.indexLines}/${budget.lines} lines, about ${summary.indexTokens}/${budget.tokens} tokens`,
    )
    for (const topic of summary.topics) {
      env.line(`  topic ${topic.slug}  ${topic.bytes} bytes  ${topic.description}`)
    }
    for (const problem of store.problems(scope)) env.line(`  warning: MEMORY.md: ${problem}`)
  }
  if (empty) env.line('Nothing is remembered yet. Add a note with /memory add <text>.')
  env.line('Memory is read when a session starts. /help lists the /memory commands.')
}

function show(env: MemoryCommandEnv, words: string[]): void {
  const where = target(env.store, words)
  const content = env.store.read(where.scope, where.topic)
  if (content === undefined) {
    env.line(`The ${name(where)} does not exist.`)
    return
  }
  env.line(`${env.store.file(where.scope, where.topic)}`)
  for (const line of content.replace(/\n$/, '').split('\n')) env.line(line)
}

function add(env: MemoryCommandEnv, arg: string): void {
  const user = /^--user(?:\s+|$)/.test(arg)
  const text = user ? arg.replace(/^--user\s*/, '') : arg
  if (text.trim() === '') throw new UsageError('Expected: /memory add [--user] <text>')
  const scope: MemoryScope = user ? 'user' : 'project'
  const change = env.store.planAdd(scope, text)
  env.store.write(scope, undefined, change.after)
  env.line(`Added to the ${scope} MEMORY.md. ${NEW_SESSIONS}`)
}

function edit(env: MemoryCommandEnv, words: string[]): void {
  const where = target(env.store, words)
  const path = env.store.prepare(where.scope, where.topic)
  const editor = (env.env['VISUAL'] ?? '').trim() || (env.env['EDITOR'] ?? '').trim()
  if (editor === '' || !env.terminal) {
    env.line(`Edit this file in your editor: ${path}`)
    env.line(editor === '' ? 'Set $VISUAL or $EDITOR to open it from here.' : NEW_SESSIONS)
    return
  }
  const outcome = (env.edit ?? runEditor)(editor, path)
  if (outcome !== 0) {
    const why = typeof outcome === 'string' ? outcome : `it exited with status ${outcome}`
    env.line(`The editor did not finish cleanly (${why}). The file is at ${path}`)
  }
  const problems = env.store.problems(where.scope, where.topic)
  for (const problem of problems) env.line(`warning: the ${name(where)}: ${problem}`)
  if (problems.length > 0) {
    env.line(
      'The file was kept as you saved it; what is over a budget is cut when a session starts.',
    )
  }
  env.line(NEW_SESSIONS)
}

function remove(env: MemoryCommandEnv, words: string[]): void {
  const where = target(env.store, words)
  if (where.topic === undefined) throw new UsageError('Expected: /memory rm [user|project] <topic>')
  env.line(
    env.store.remove(where.scope, where.topic)
      ? `Deleted the ${name(where)}. ${NEW_SESSIONS}`
      : `The ${name(where)} does not exist.`,
  )
}

async function clear(env: MemoryCommandEnv, arg: string): Promise<void> {
  if (arg !== '' && arg !== '--user') throw new UsageError('Expected: /memory clear [--user]')
  const scope: MemoryScope = arg === '--user' ? 'user' : 'project'
  const summary = env.store.summary(scope)
  const files = summary.topics.length + (summary.indexLines > 0 ? 1 : 0)
  if (files === 0 && env.store.read(scope) === undefined) {
    env.line(`The ${scope} memory is already empty.`)
    return
  }
  const what =
    scope === 'user'
      ? 'ALL your user memory (it applies to every project)'
      : 'all memory of this project'
  if (
    !(await env.confirm(`Delete ${what}: MEMORY.md and ${summary.topics.length} topics? [y/N] `))
  ) {
    env.line('Nothing was deleted.')
    return
  }
  const removed = env.store.clear(scope)
  env.line(
    `Deleted ${removed} ${removed === 1 ? 'file' : 'files'} of the ${scope} memory. ${NEW_SESSIONS}`,
  )
}

/** The `/memory` commands: the user's own way to see and change memory, with no model in between. */
export async function memoryCommand(arg: string, env: MemoryCommandEnv): Promise<void> {
  const [sub = '', ...rest] = arg.split(/\s+/).filter((word) => word !== '')
  const tail = arg.slice(sub.length).trim()
  try {
    if (sub === '') overview(env)
    else if (sub === 'show') show(env, rest)
    else if (sub === 'add') add(env, tail)
    else if (sub === 'edit') edit(env, rest)
    else if (sub === 'rm') remove(env, rest)
    else if (sub === 'clear') await clear(env, tail)
    else throw new UsageError(`Unknown /memory command "${sub}".`)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    env.line(error.message)
    for (const line of MEMORY_HELP) env.line(`  ${line}`)
  }
}
