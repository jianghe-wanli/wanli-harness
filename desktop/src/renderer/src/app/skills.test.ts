import { expect, test } from 'vitest'
import type { SessionEvent } from '../../../../../src/core/types.ts'
import { createFake } from '../preview/fake.ts'
import { PROJECTS, seed } from '../preview/scenarios.ts'
import { parseSkillInput, slashOptions, splitSkillCommand } from '../state/skills.ts'
import { Store } from './store.ts'

const T0 = Date.parse('2026-11-23T04:51:00Z')
const SKILLS: NonNullable<Parameters<typeof createFake>[0]['skills']> = [
  {
    name: 'review',
    description: '审查一个改动',
    scope: 'project',
    path: '/p/.wanli/skills/review/SKILL.md',
    argumentHint: '[pr]',
    body: 'Review $ARGUMENTS carefully.',
  },
  {
    name: 'broken',
    description: 'y',
    scope: 'project',
    path: '/p/b/SKILL.md',
    body: 'y',
    unreadable: 'Skill "broken" was not run: too large.',
  },
  { name: 'undo', description: 'x', scope: 'user', path: '/h/undo/SKILL.md', body: 'x' },
]

async function boot(skills = SKILLS) {
  let t = T0
  const now = (): number => t
  const fake = createFake({
    now,
    projects: PROJECTS,
    sessions: seed('new', T0),
    script: () => [{ do: 'say', text: 'ok', usage: { inputTokens: 1, outputTokens: 1 } }],
    pace: 0,
    elapse: (ms) => (t += ms),
    skills,
  })
  const store = new Store(fake.api, now)
  await store.init()
  return { store, ...fake }
}

const users = (events: SessionEvent[]): string[] =>
  events.flatMap((e) =>
    e.type === 'message' && e.message.role === 'user' ? [e.message.content] : [],
  )

test('a skill typed as a command is expanded by the kernel and sent as the turn', async () => {
  const { store } = await boot()
  await store.send('/review PR 7')
  const live = store.current()
  if (!live) throw new Error('no session')
  const [message] = users(live.state.log)
  expect(message).toMatch(/^\/review PR 7\n\n\[Skill "review" run by the user as a command\./)
  expect(message).toMatch(/Review PR 7 carefully\.$/)
  // The conversation shows what was typed, marked as a skill run.
  expect(live.state.view.turns[0]).toMatchObject({ user: '/review PR 7', skill: 'review' })
  expect(store.state.skills[live.summary.meta.id]?.map((s) => s.name)).toContain('review')
})

test('a slash line that names no skill is sent as typed', async () => {
  const { store, control } = await boot()
  await store.send('/etc/hosts looks wrong')
  await store.send('/nope now')
  const live = store.current()
  if (!live) throw new Error('no session')
  expect(users(live.state.log)).toEqual(['/etc/hosts looks wrong', '/nope now'])
  expect(control.calls.some((call) => call.method === 'skill/expand')).toBe(false)
})

test('a skill that cannot be read starts no turn', async () => {
  const { store, control } = await boot()
  await store.send('hello')
  const original = control.calls.length
  await expect(store.send('/broken')).rejects.toThrow()
  expect(control.calls.slice(original).some((call) => call.method === 'turn/run')).toBe(false)
  expect(store.state.toast).toContain('没有运行技能')
})

test('the composer offers built-ins and skills, never a skill under a built-in name', () => {
  expect(slashOptions('/', SKILLS).map((o) => o.cmd)).toEqual([
    '/compact',
    '/undo',
    '/plan',
    '/go',
    '/review',
    '/broken',
  ])
  expect(slashOptions('/re', SKILLS)).toEqual([
    { cmd: '/review', about: '审查一个改动', skill: { scope: 'project', hint: '[pr]' } },
  ])
  expect(slashOptions('/review ', SKILLS)).toEqual([])
  expect(parseSkillInput('/undo')).toBeUndefined()
  expect(parseSkillInput('/review  a b ')).toEqual({ name: 'review', args: 'a b' })
})

test('only a message that begins with the typed command and the header is a skill run', () => {
  const quoted = 'see\n\n[Skill "x" run by the user as a command. y]\n\nbody'
  expect(splitSkillCommand(quoted)).toEqual({ text: quoted })
})

test('a skill name typed in full comes before a longer command it begins', () => {
  const comp = [
    { name: 'comp', description: 'c', scope: 'user' as const, path: '/s/comp/SKILL.md' },
  ]
  expect(slashOptions('/comp', comp).map((o) => o.cmd)).toEqual(['/comp', '/compact'])
  expect(slashOptions('/co', comp).map((o) => o.cmd)).toEqual(['/compact', '/comp'])
})
