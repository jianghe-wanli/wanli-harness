import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import picomatch from 'picomatch'
import { throwIfAborted } from './common.ts'
import { leadsToNetwork, pathKey, samePath } from '../../core/paths.ts'
import { isInside } from './paths.ts'

interface IgnoreRule {
  negated: boolean
  dirOnly: boolean
  matches: (relPath: string) => boolean
}

interface IgnoreFile {
  /** Directory holding the `.gitignore`; rules match paths relative to it. */
  base: string
  rules: IgnoreRule[]
}

/** Parses `.gitignore` text into rules, in file order. */
export function parseGitignore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.replace(/(?<!\\)\s+$/, '')
    if (line === '' || line.startsWith('#')) continue
    const negated = line.startsWith('!')
    if (negated) line = line.slice(1)
    if (line.startsWith('\\#') || line.startsWith('\\!')) line = line.slice(1)
    const dirOnly = line.endsWith('/')
    if (dirOnly) line = line.slice(0, -1)
    if (line === '') continue
    const anchored = line.includes('/')
    if (line.startsWith('/')) line = line.slice(1)
    const glob = anchored ? line : `**/${line}`
    try {
      const matches = picomatch(glob, { dot: true, noextglob: true, nobrace: true })
      rules.push({ negated, dirOnly, matches })
    } catch {
      // Git skips patterns it cannot parse; a broken ignore line must not stop a search.
    }
  }
  return rules
}

async function loadIgnoreFile(dir: string): Promise<IgnoreFile | undefined> {
  let text: string
  try {
    // A `.gitignore` that links to a share is not opened; its directory was approved, the share was not.
    if (leadsToNetwork(join(dir, '.gitignore'))) return undefined
    text = await readFile(join(dir, '.gitignore'), 'utf8')
  } catch {
    return undefined
  }
  const rules = parseGitignore(text)
  return rules.length === 0 ? undefined : { base: dir, rules }
}

function isIgnored(files: IgnoreFile[], absPath: string, isDirectory: boolean): boolean {
  let ignored = false
  for (const file of files) {
    const relPath = relative(file.base, absPath).split(sep).join('/')
    for (const rule of file.rules) {
      if (rule.dirOnly && !isDirectory) continue
      if (rule.matches(relPath)) ignored = !rule.negated
    }
  }
  return ignored
}

export interface WalkOptions {
  /** Absolute directory to walk. */
  root: string
  /** `.gitignore` files are honoured from here down when `root` is inside it. */
  projectRoot: string
  includeHidden: boolean
  /** Yield symlinks as entries; they are never followed. */
  includeSymlinks: boolean
  signal: AbortSignal
  maxEntries: number
}

export interface WalkEntry {
  path: string
  /** Relative to the walk root, with `/` separators. */
  rel: string
}

export interface WalkState {
  /** Set when the walk stopped at `maxEntries`. */
  truncated: boolean
}

/**
 * Yields files under `root` in path order, skipping `.git`, ignored paths and,
 * unless asked, hidden entries. Unreadable directories are skipped.
 */
export async function* walkFiles(
  options: WalkOptions,
  state: WalkState,
): AsyncGenerator<WalkEntry> {
  const ancestors: string[] = []
  if (isInside(options.projectRoot, options.root)) {
    for (let dir = options.root; ; dir = dirname(dir)) {
      ancestors.unshift(dir)
      if (samePath(dir, options.projectRoot) || dir === dirname(dir)) break
    }
  } else {
    ancestors.push(options.root)
  }
  const inherited: IgnoreFile[] = []
  for (const dir of ancestors.slice(0, -1)) {
    const file = await loadIgnoreFile(dir)
    if (file !== undefined) inherited.push(file)
  }

  let seen = 0
  async function* visit(dir: string, parents: IgnoreFile[]): AsyncGenerator<WalkEntry> {
    throwIfAborted(options.signal)
    const own = await loadIgnoreFile(dir)
    const ignores = own === undefined ? parents : [...parents, own]
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (state.truncated) return
      if (pathKey(entry.name) === '.git') continue
      if (!options.includeHidden && entry.name.startsWith('.')) continue
      const path = join(dir, entry.name)
      const isDirectory = entry.isDirectory()
      if (isIgnored(ignores, path, isDirectory)) continue
      if (isDirectory) {
        yield* visit(path, ignores)
        continue
      }
      if (!entry.isFile() && !(options.includeSymlinks && entry.isSymbolicLink())) continue
      seen += 1
      if (seen > options.maxEntries) {
        state.truncated = true
        return
      }
      yield { path, rel: relative(options.root, path).split(sep).join('/') }
    }
  }
  yield* visit(options.root, inherited)
}
