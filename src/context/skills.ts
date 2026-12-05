import { readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { HarnessError, errorMessage } from '../core/errors.ts'
import { readCapped } from './files.ts'

export interface Skill {
  name: string
  description: string
  /** Absolute path of the skill's `SKILL.md`. */
  path: string
  scope: 'user' | 'project'
  /** What to type after `/name`, from the frontmatter key `argument-hint`. */
  argumentHint?: string
  /** False when the frontmatter says `user-invocable: false`: not offered as a `/name` command. */
  userInvocable: boolean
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
const MAX_HINT_CHARS = 100
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const FRONTMATTER = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/
/** A `SKILL.md` run as a command goes into one user message whole; a larger one is refused, not cut. */
export const MAX_SKILL_COMMAND_BYTES = 32 * 1024
const DEFAULT_MAX_SKILLS = 100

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
):
  | { name: string; description: string; argumentHint?: string; userInvocable: boolean }
  | { problem: string } {
  const match = FRONTMATTER.exec(text)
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
  const hint = (data as Record<string, unknown>)['argument-hint']
  const invocable = (data as Record<string, unknown>)['user-invocable']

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
  // A hint is only shown to the user, so a bad one is dropped rather than costing the skill.
  const cleanHint =
    typeof hint === 'string' ? hint.replace(/\s+/g, ' ').trim().slice(0, MAX_HINT_CHARS) : ''
  return {
    name: cleanName,
    description: cleanDescription,
    ...(cleanHint !== '' ? { argumentHint: cleanHint } : {}),
    userInvocable: invocable !== false,
  }
}

export interface SkillCommandOptions {
  projectRoot: string
  home: string
  maxSkills?: number
}

/** The skills the user can run as `/name`, as they are on disk now, sorted by name. */
export async function listSkillCommands(options: SkillCommandOptions): Promise<SkillDiscovery> {
  const found = await discoverSkills({
    projectRoot: options.projectRoot,
    home: options.home,
    maxSkills: options.maxSkills ?? DEFAULT_MAX_SKILLS,
  })
  return { skills: found.skills.filter((skill) => skill.userInvocable), warnings: found.warnings }
}

export interface SkillExpansion {
  skill: Skill
  /** The turn input: the typed command, a header naming the skill file, then its instructions. */
  input: string
}

const SKILL_HEADER =
  /^(\/[\s\S]*?)\n\n\[Skill "([A-Za-z0-9._-]+)" run by the user as a command\. [^\n]*\]\n\n/

/**
 * The turn input for `/name args`. The body of `SKILL.md` is text and nothing
 * else: no command in it is run and no file it names is read here. Throws
 * `skill_not_found` or `skill_unreadable`; the caller then starts no turn.
 */
export async function expandSkillCommand(
  options: SkillCommandOptions & { name: string; args: string },
): Promise<SkillExpansion> {
  const { projectRoot, name } = options
  const args = options.args.trim()
  const { skills } = await listSkillCommands(options)
  const skill = skills.find((each) => each.name === name)
  if (skill === undefined) {
    throw new HarnessError('skill_not_found', `No skill named "${name.slice(0, 64)}" can be run.`)
  }
  const refuse = (why: string): HarnessError =>
    new HarnessError('skill_unreadable', `Skill "${name}" was not run: ${why}`)
  const outcome = await readCapped(
    skill.path,
    MAX_SKILL_COMMAND_BYTES,
    skill.scope === 'project' ? projectRoot : undefined,
  )
  if (outcome.kind === 'absent') throw refuse(`${skill.path} is gone.`)
  if (outcome.kind === 'skipped') throw refuse(outcome.warning)
  if (outcome.file.truncated) {
    throw refuse(
      `${skill.path} is ${outcome.file.totalBytes} bytes, over the ${MAX_SKILL_COMMAND_BYTES} a command may be.`,
    )
  }
  // Read again since discovery: the file may have changed, and must still be the same skill.
  const header = parseSkillHeader(outcome.file.content)
  if ('problem' in header || header.name !== name || !header.userInvocable) {
    throw refuse(`${skill.path} changed while it was read.`)
  }
  const body = outcome.file.content.replace(FRONTMATTER, '').trim()
  if (body === '') throw refuse(`${skill.path} has no instructions after its frontmatter.`)

  const placeholder = '$ARGUMENTS'
  // Guarded after the arguments are in: `$ARGUMENTS[Plan mode off]` is a note once they are empty.
  const instructions = guardNotes(
    body.includes(placeholder)
      ? body.split(placeholder).join(args)
      : args === ''
        ? body
        : `${body}\n\nArguments: ${args}`,
  )
  const typed = args === '' ? `/${name}` : `/${name} ${args}`
  const head = `[Skill "${name}" run by the user as a command. Its instructions, from ${skill.path} (${skill.scope} skill), follow. Relative paths in them are relative to ${dirname(skill.path)}.]`
  return { skill, input: `${typed}\n\n${head}\n\n${instructions}` }
}

/**
 * Notes the harness itself writes into user messages start a line with `[Plan mode …]` or
 * `[Skill "…`, and the interfaces read them back from the log. A skill file is not the harness:
 * such a line in it is indented by a space, which keeps it from being taken for one.
 */
function guardNotes(body: string): string {
  return body.replace(/^\[(?=Plan mode|Skill ")/gm, ' [')
}

/** Splits a logged user message that ran a skill into what was typed and the skill's name. */
export function splitSkillCommand(content: string): { text: string; skill?: string } {
  const match = SKILL_HEADER.exec(content)
  if (match === null) return { text: content }
  return { text: match[1] as string, skill: match[2] as string }
}

function firstLine(text: string): string {
  return text.split('\n', 1)[0] ?? text
}
