/**
 * Skills run as `/name` commands. The kernel builds the message (`skill/expand`);
 * this file only reads what the person typed and reads a logged message back.
 * `splitSkillCommand` mirrors the one in `src/context/skills.ts`.
 */

/** The commands the composer handles itself; a skill of the same name is not offered or run. */
export const BUILTIN = [
  { cmd: '/compact', about: '把较早的对话压缩成摘要' },
  { cmd: '/undo', about: '撤销上一回合的文件改动' },
  { cmd: '/plan', about: '计划模式：只读调查，先给出计划' },
  { cmd: '/go', about: '批准计划，回到原来的权限模式并执行' },
]

const BUILTIN_NAMES: ReadonlySet<string> = new Set(BUILTIN.map((each) => each.cmd.slice(1)))

/** Reads `/name args`; a path such as `/etc/hosts` and a built-in command are not skill commands. */
export function parseSkillInput(input: string): { name: string; args: string } | undefined {
  const match = /^\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\s+([\s\S]*))?$/.exec(input.trim())
  if (match === null) return undefined
  const name = match[1] as string
  if (BUILTIN_NAMES.has(name)) return undefined
  return { name, args: (match[2] ?? '').trim() }
}

export interface SlashOption {
  cmd: string
  about: string
  /** Set for a skill: where it comes from, and what to type after it. */
  skill?: { scope: 'user' | 'project'; hint?: string }
}

/** What the composer offers while a command name is being typed. */
export function slashOptions(
  text: string,
  skills: readonly {
    name: string
    description: string
    scope: 'user' | 'project'
    argumentHint?: string
  }[],
): SlashOption[] {
  if (!text.startsWith('/') || /\s/.test(text)) return []
  const options: SlashOption[] = [
    ...BUILTIN,
    ...skills
      .filter((skill) => !BUILTIN_NAMES.has(skill.name))
      .map((skill) => ({
        cmd: `/${skill.name}`,
        about: skill.description,
        skill: {
          scope: skill.scope,
          ...(skill.argumentHint !== undefined ? { hint: skill.argumentHint } : {}),
        },
      })),
  ]
  const matching = options.filter((option) => option.cmd.startsWith(text))
  // A name typed in full comes first, so Enter runs it and not a longer command it begins.
  return [...matching.filter((o) => o.cmd === text), ...matching.filter((o) => o.cmd !== text)]
}

const SKILL_HEADER =
  /^(\/[\s\S]*?)\n\n\[Skill "([A-Za-z0-9._-]+)" run by the user as a command\. [^\n]*\]\n\n/

/** Splits a logged user message that ran a skill into what was typed and the skill's name. */
export function splitSkillCommand(content: string): { text: string; skill?: string } {
  const match = SKILL_HEADER.exec(content)
  if (match === null) return { text: content }
  return { text: match[1] as string, skill: match[2] as string }
}
