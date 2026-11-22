import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { errorMessage } from '../core/errors.ts'
import { readCapped } from './files.ts'

export interface Skill {
  name: string
  description: string
  /** Absolute path of the skill's `SKILL.md`. */
  path: string
  scope: 'user' | 'project'
}

export interface SkillDiscovery {
  /** Sorted by name. */
  skills: Skill[]
  warnings: string[]
}

export interface SkillDiscoveryOptions {
  projectRoot: string
  home: string
  maxSkills: number
}

const SKILL_FILE = 'SKILL.md'
const FRONTMATTER_READ_BYTES = 64 * 1024
const MAX_NAME_CHARS = 64
const MAX_DESCRIPTION_CHARS = 1024
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * Finds skills in the user and project skill directories. Later sources win on
 * a name clash: user, then `<project>/.agents/skills`, then
 * `<project>/.wanli/skills`.
 */
export async function discoverSkills(options: SkillDiscoveryOptions): Promise<SkillDiscovery> {
  const { projectRoot, home } = options
  const sources = [
    { dir: join(home, 'skills'), scope: 'user' as const },
    { dir: join(projectRoot, '.agents', 'skills'), scope: 'project' as const },
    { dir: join(projectRoot, '.wanli', 'skills'), scope: 'project' as const },
  ]
  const warnings: string[] = []
  const byName = new Map<string, Skill>()

  for (const source of sources) {
    const found = new Map<string, Skill>()
    for (const entry of await listSkillDirs(source.dir, warnings)) {
      const path = join(source.dir, entry, SKILL_FILE)
      const confineTo = source.scope === 'project' ? projectRoot : undefined
      const outcome = await readCapped(path, FRONTMATTER_READ_BYTES, confineTo)
      if (outcome.kind === 'absent') continue
      if (outcome.kind === 'skipped') {
        warnings.push(`Skill ${outcome.warning}`)
        continue
      }
      const parsed = parseSkillHeader(outcome.file.content)
      if ('problem' in parsed) {
        warnings.push(`Skill ${path}: skipped, ${parsed.problem}`)
        continue
      }
      const earlier = found.get(parsed.name)
      if (earlier !== undefined) {
        warnings.push(
          `Skill ${path}: skipped, the name "${parsed.name}" is already used by ${earlier.path}`,
        )
        continue
      }
      found.set(parsed.name, { ...parsed, path, scope: source.scope })
    }
    for (const skill of found.values()) {
      const shadowed = byName.get(skill.name)
      if (shadowed !== undefined && shadowed.scope === skill.scope) {
        warnings.push(`Skill ${shadowed.path}: overridden by ${skill.path}`)
      }
      byName.set(skill.name, skill)
    }
  }

  let skills = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
  if (skills.length > options.maxSkills) {
    warnings.push(
      `Found ${skills.length} skills; only the first ${options.maxSkills} by name are listed`,
    )
    skills = skills.slice(0, options.maxSkills)
  }
  return { skills, warnings }
}

async function listSkillDirs(dir: string, warnings: string[]): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      warnings.push(`Skills directory ${dir}: skipped, ${errorMessage(error)}`)
    }
    return []
  }
}

/** Extracts `name` and `description` from the YAML frontmatter of a `SKILL.md`. */
export function parseSkillHeader(
  text: string,
): { name: string; description: string } | { problem: string } {
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text)
  if (match === null) return { problem: 'no YAML frontmatter delimited by "---" lines' }

  let data: unknown
  try {
    data = parseYaml(match[1] ?? '')
  } catch (error) {
    return { problem: `invalid YAML frontmatter (${firstLine(errorMessage(error))})` }
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { problem: 'frontmatter must be a mapping with "name" and "description"' }
  }
  const { name, description } = data as Record<string, unknown>

  if (typeof name !== 'string' || name.trim() === '') {
    return { problem: 'frontmatter "name" must be a non-empty string' }
  }
  const cleanName = name.trim()
  if (cleanName.length > MAX_NAME_CHARS || !NAME_PATTERN.test(cleanName)) {
    return {
      problem: `frontmatter "name" must be at most ${MAX_NAME_CHARS} letters, digits, ".", "_" or "-"`,
    }
  }
  if (typeof description !== 'string' || description.trim() === '') {
    return { problem: 'frontmatter "description" must be a non-empty string' }
  }
  let cleanDescription = description.replace(/\s+/g, ' ').trim()
  if (cleanDescription.length > MAX_DESCRIPTION_CHARS) {
    cleanDescription = `${cleanDescription.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`
  }
  return { name: cleanName, description: cleanDescription }
}

function firstLine(text: string): string {
  return text.split('\n', 1)[0] ?? text
}
