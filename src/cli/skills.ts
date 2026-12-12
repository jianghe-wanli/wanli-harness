import type { Skill } from '../app.ts'

/** The commands of the interactive CLI itself. A skill of the same name is never run as a command. */
export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
  'help',
  'new',
  'resume',
  'compact',
  'todos',
  'undo',
  'plan',
  'go',
  'rewind',
  'fork',
  'status',
  'mcp',
  'jobs',
  'memory',
  'export',
  'worktrees',
  'exit',
  'quit',
])

export interface SlashInput {
  /** Without the slash. */
  name: string
  arg: string
  /** True for `/word`: the shape of a built-in, which is never sent to the model as a message. */
  builtinShape: boolean
}

/**
 * Reads `/name args`. A path such as `/etc/hosts is wrong` is not a command:
 * the name ends at the first whitespace and holds no slash.
 */
export function parseSlash(input: string): SlashInput | undefined {
  const match = /^\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\s+([\s\S]*))?$/.exec(input.trim())
  if (match === null) return undefined
  const name = match[1] as string
  return { name, arg: (match[2] ?? '').trim(), builtinShape: /^[a-z]+$/.test(name) }
}

/** The skills that `/name` reaches: those no built-in command hides. */
export function invocable(skills: readonly Skill[]): Skill[] {
  return skills.filter((skill) => !BUILTIN_COMMANDS.has(skill.name))
}

/** The lines `/help` adds for skills; none when there are none. */
export function skillHelpLines(skills: readonly Skill[]): string[] {
  const shown = invocable(skills)
  const hidden = skills.length - shown.length
  const lines: string[] = []
  if (shown.length > 0)
    lines.push('', 'Skills (each runs as a message, under the same permissions):')
  for (const skill of shown) {
    const head = `/${skill.name}${skill.argumentHint === undefined ? '' : ` ${skill.argumentHint}`}`
    const description = skill.description.replace(/\s+/g, ' ')
    const short = description.length > 100 ? `${description.slice(0, 99)}…` : description
    lines.push(`${head.padEnd(14)} ${short} (${skill.scope})`)
  }
  if (hidden > 0) {
    lines.push(`(${hidden} skill(s) share the name of a built-in command and cannot be run as one)`)
  }
  return lines
}

/** Tab completion of a command name; nothing once the name is followed by a space. */
export function completeSlash(line: string, skills: readonly Skill[]): string[] {
  if (!/^\/\S*$/.test(line)) return []
  const names = [...BUILTIN_COMMANDS, ...invocable(skills).map((skill) => skill.name)]
  return names
    .map((name) => `/${name}`)
    .filter((command) => command.startsWith(line))
    .sort()
    .map((command) => `${command} `)
}
