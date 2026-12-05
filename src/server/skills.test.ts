import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ClientMethods } from '../core/protocol.ts'
import { fakeWorld, startServer, type Harness } from './testing.ts'

const INIT = { protocolVersion: 1, client: { name: 'test', version: '0' } }
const SKILLS = [
  {
    name: 'deploy',
    description: 'Deploys.',
    scope: 'project' as const,
    path: '/p/.wanli/skills/deploy/SKILL.md',
    argumentHint: '[env]',
    userInvocable: true,
    body: 'Deploy to $ARGUMENTS.',
  },
]

type Expanded = ClientMethods['skill/expand']['result']

describe('skill requests', () => {
  let server: Harness
  let world: ReturnType<typeof fakeWorld>

  beforeEach(async () => {
    world = fakeWorld({ skills: SKILLS, steps: [{ text: 'done' }] })
    server = startServer(world)
    await server.request('initialize', INIT)
  })

  afterEach(async () => {
    server.disconnect()
    await server.exit
  })

  it('needs initialize, but no open session', async () => {
    const early = startServer(fakeWorld({ skills: SKILLS }))
    expect((await early.failure('skill/list', {})).code).toBe('not_initialized')
    early.disconnect()
    await early.exit

    expect(await server.request('skill/list', {})).toEqual({
      skills: [
        {
          name: 'deploy',
          description: 'Deploys.',
          scope: 'project',
          path: '/p/.wanli/skills/deploy/SKILL.md',
          argumentHint: '[env]',
        },
      ],
    })
  })

  it('expands a skill to the input of a turn without starting one', async () => {
    const expanded = (await server.request('skill/expand', {
      name: 'deploy',
      arguments: 'staging',
    })) as Expanded
    expect(expanded.skill).toMatchObject({ name: 'deploy', scope: 'project' })
    expect(expanded.input).toMatch(/^\/deploy staging\n\n\[Skill "deploy" run by the user/)
    expect(expanded.input).toMatch(/Deploy to staging\.$/)
    expect(world.store.sessions).toHaveLength(0)
    expect(world.llm.requests).toHaveLength(0)
  })

  it('logs the expanded input as the user message of the turn that sends it', async () => {
    const { input } = (await server.request('skill/expand', { name: 'deploy' })) as Expanded
    await server.request('session/open', {})
    await server.request('turn/run', { input })
    const logged = world.store.sessions[0]
      ?.events()
      .flatMap((event) =>
        event.type === 'message' && event.message.role === 'user' ? [event.message.content] : [],
      )
    expect(logged).toEqual([input])
    expect(world.llm.requests[0]?.messages.at(-1)).toMatchObject({ role: 'user', content: input })
  })

  it('reports an unknown skill by its code', async () => {
    expect((await server.failure('skill/expand', { name: 'nope' })).code).toBe('skill_not_found')
  })

  it.each([
    ['skill/list', { extra: 1 }],
    ['skill/expand', {}],
    ['skill/expand', { name: '../deploy' }],
    ['skill/expand', { name: 'deploy', arguments: 7 }],
    ['skill/expand', { name: 'deploy', arguments: 'x'.repeat(100_001) }],
    ['skill/expand', { name: 'deploy', path: '/etc/passwd' }],
  ])('rejects %s with %j', async (method, params) => {
    expect((await server.failure(method, params)).code).toBe('invalid_params')
  })
})
