import { lstatSync, type Stats } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { samePath } from '../core/paths.ts'
import { allPathForms, isUnder, pathForms } from './paths.ts'

/** The tool whose requests may reach the memory directories. */
export const MEMORY_TOOL = 'memory'

export type MemoryPlace = 'user' | 'project'

/** The two directories the memory tool owns, both below the harness state directory. */
export type MemoryDirs = Record<MemoryPlace, string>

const INDEX_FILE = 'MEMORY.md'
const TOPICS_DIR = 'topics'
const TOPIC_FILE = /^[a-z0-9][a-z0-9-]{0,63}\.md$/

type Entry = Stats | 'missing' | 'unknown'

function entry(path: string): Entry {
  try {
    return lstatSync(path)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown'
  }
}

function plainDirectory(path: string): string | undefined {
  const stats = entry(path)
  if (stats === 'missing') return undefined
  if (stats === 'unknown') return `${path} cannot be inspected`
  if (stats.isSymbolicLink()) return `${path} is a symbolic link`
  return stats.isDirectory() ? undefined : `${path} is not a directory`
}

/**
 * Whether `path` is a memory file: `MEMORY.md` or `topics/<name>.md` directly
 * in one of the memory directories, spelled exactly, with no link anywhere
 * between the directory and the file. Anything else is a problem, so the
 * caller can refuse: this is the only way past the `harness-home` floor.
 */
export function memoryPlace(
  dirs: MemoryDirs,
  path: string,
  userHome: string,
  projectRoot: string,
): { place: MemoryPlace } | { problem: string } {
  if (typeof path !== 'string' || path === '' || path.includes('\0') || !isAbsolute(path)) {
    return { problem: 'the path is not an absolute path' }
  }
  if (resolve(path) !== path) return { problem: 'the path is not in its plain form' }
  for (const place of ['user', 'project'] as const) {
    const dir = resolve(dirs[place])
    const parent = dirname(path)
    const name = path.slice(parent.length + 1)
    const inTopics = samePath(parent, join(dir, TOPICS_DIR))
    if (!(samePath(parent, dir) && name === INDEX_FILE) && !(inTopics && TOPIC_FILE.test(name))) {
      continue
    }
    const linked = plainDirectory(dir) ?? (inTopics ? plainDirectory(parent) : undefined)
    if (linked !== undefined) return { problem: linked }
    const stats = entry(path)
    if (stats === 'unknown') return { problem: `${path} cannot be inspected` }
    if (stats !== 'missing' && (stats.isSymbolicLink() || !stats.isFile())) {
      return { problem: `${path} is not a regular file` }
    }
    // Belt and braces: wherever the path really leads, it must still be below the directory.
    const roots = pathForms(dir)
    const forms = allPathForms(path, userHome, projectRoot)
    if (!forms.every((form) => roots.some((root) => isUnder(form, root)))) {
      return { problem: 'the path leads out of the memory directory' }
    }
    return { place }
  }
  return { problem: 'the path is not a Markdown file of a memory directory' }
}
