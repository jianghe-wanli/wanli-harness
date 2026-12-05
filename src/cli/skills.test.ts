import { describe, expect, it } from 'vitest'
import type { Skill } from '../app.ts'
import { completeSlash, parseSlash, skillHelpLines } from './skills.ts'
import { cli, type Cli } from './testkit.test.ts'

const skill = (name: string, more: Partial<Skill & { body: string }> = {}) => ({
  name,
  description: `Does ${name}.`,
  scope: 'user' as const,
  path: `/home/skills/${name}/SKILL.md`,
  userInvocable: true,
  body: `Instructions of ${name}: $ARGUMENTS`,
  ...more,
})

function userMessages(t: Cli): string[] {
  return (t.world.store.sessions[0]?.events() ?? []).flatMap((event) =>
    event.type === 'message' && event.message.role === 'user' ? [event.message.content] : [],
  )
}

describe('reading a slash command', () => {
  it('takes a name and the rest of the line', () => {
    expect(parseSlash('/review-pr  12  now ')).toEqual({
      name: 'review-pr',
      arg: '12  now',
      builtinShape: false,
    })
    expect(parseSlash('/undo')).toEqual({ name: 'undo', arg: '', builtinShape: true })
  })

  it.each(['/etc/hosts is wrong', '/ what', 'not /a command', '//x'])(
    'does not read %j as a command',
    (input) => {
      expect(parseSlash(input)).toBeUndefined()
    },
  )
})

describe('completion and help', () => {
  const skills = [skill('review', { argumentHint: '[pr]', scope: 'project' }), skill('exit')]

  it('completes built-ins and skills by prefix, and nothing after the name', () => {
    expect(completeSlash('/re', skills)).toEqual(['/resume ', '/review ', '/rewind '])
    expect(completeSlash('/review 1', skills)).toEqual([])
    expect(completeSlash('re', skills)).toEqual([])
  })

  it('never offers a skill under the name of a built-in', () => {
    expect(completeSlash('/ex', skills)).toEqual(['/exit ', '/export '])
    const lines = skillHelpLines(skills)
    expect(lines.join('\n')).toContain('/review [pr]')
    expect(lines.join('\n')).toContain('(project)')
    expect(lines.join('\n')).toContain('1 skill(s) share the name of a built-in')
  })

  it('adds nothing to /help when there are no skills', () => {
    expect(skillHelpLines([])).toEqual([])
  })
})

describe('running a skill in the interactive CLI', () => {
  it('sends the expanded skill as the logged user message', async () => {
    const t = cli({ steps: [{ text: 'reviewed' }], skills: [skill('review')] })
    expect(await t.run([], '/review PR 7\n/exit\n')).toBe(0)

    const [message] = userMessages(t)
    expect(message).toMatch(/^\/review PR 7\n\n\[Skill "review" run by the user as a command\./)
    expect(message).toMatch(/Instructions of review: PR 7$/)
    // What the model was sent is what the log holds.
    expect(t.world.llm.requests[0]?.messages.at(-1)).toMatchObject({ content: message })
    expect(t.out()).toContain('(skill review: user skill, instructions from')
  })

  it('lists skills in /help', async () => {
    const t = cli({ skills: [skill('review', { argumentHint: '[pr]' })] })
    expect(await t.run([], '/help\n/exit\n')).toBe(0)
    expect(t.out()).toContain('/review [pr]')
    expect(t.out()).toContain('Does review. (user)')
  })

  it('keeps built-in commands ahead of a skill of the same name', async () => {
    const t = cli({ skills: [skill('status')] })
    expect(await t.run([], '/status\n/exit\n')).toBe(0)
    expect(t.world.llm.requests).toHaveLength(0)
    expect(t.out()).toContain('session  none yet')
  })

  it('still reports an unknown command, and starts no turn', async () => {
    const t = cli({ skills: [skill('review')] })
    expect(await t.run([], '/reviw\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Unknown command /reviw')
    expect(t.world.llm.requests).toHaveLength(0)
  })

  it('carries the plan note after the skill', async () => {
    const t = cli({ steps: [{ text: 'a plan' }], skills: [skill('review')] })
    expect(await t.run([], '/plan\n/review\n/exit\n')).toBe(0)
    expect(userMessages(t)[0]).toMatch(/^\/review\n\n\[Skill "review"[\s\S]*\n\n\[Plan mode on\]\n/)
  })
})

describe('running a skill with -p', () => {
  it('expands a prompt that names a skill', async () => {
    const t = cli({ steps: [{ text: 'ok' }], skills: [skill('review')] })
    expect(await t.run(['-p', '/review PR 7'])).toBe(0)
    expect(userMessages(t)[0]).toMatch(/^\/review PR 7\n\n\[Skill "review"/)
    expect(t.err()).toContain('skill    review (user skill')
  })

  it('sends any other prompt as typed', async () => {
    const t = cli({ steps: [{ text: 'ok' }], skills: [skill('review')] })
    expect(await t.run(['-p', '/etc/hosts looks wrong'])).toBe(0)
    expect(userMessages(t)).toEqual(['/etc/hosts looks wrong'])
  })
})
