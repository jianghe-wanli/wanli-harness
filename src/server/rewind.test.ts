import { describe, expect, it } from 'vitest'
import { EMPTY_REPLY_REMINDER } from '../core/loop.ts'
import type { SessionEvent, SessionEventBody } from '../core/types.ts'
import { MemorySession } from '../testing/fakes.ts'
import { restoreProblem, turnPoints } from './rewind.ts'
import { fakeWorld, startServer, type FakeWorld, type Harness } from './testing.ts'

const user = (content: string): SessionEventBody => ({
  type: 'message',
  message: { role: 'user', content },
})
const assistant = (content: string): SessionEventBody => ({
  type: 'message',
  message: { role: 'assistant', content },
})
const turnStart = (id: string): SessionEventBody => ({
  type: 'checkpoint',
  id,
  turnStart: true,
  beforeTools: false,
})

async function log(bodies: SessionEventBody[]): Promise<readonly SessionEvent[]> {
  const session = new MemorySession()
  for (const body of bodies) await session.append(body)
  return session.events()
}

describe('turnPoints', () => {
  it('lists the turns a person started, with the fork point before each', async () => {
    const events = await log([
      { type: 'message', message: { role: 'system', content: 'system' } },
      turnStart('c1'),
      user('first'),
      assistant('one'),
      user('second'),
      assistant(''),
      user(EMPTY_REPLY_REMINDER),
      assistant('two'),
      { type: 'restore', checkpointSeq: 2, files: ['a.txt'] },
      user('The files were restored.'),
    ])
    expect(turnPoints(events)).toEqual([
      { index: 1, seq: 3, cut: 1, checkpointSeq: 2, input: 'first' },
      { index: 2, seq: 5, cut: 4, input: 'second' },
    ])
  })

  it('names the turns whose changes cannot be undone', async () => {
    const events = await log([turnStart('c1'), user('first'), user('second'), user('third')])
    expect(restoreProblem(events, 2)).toContain('turn 2, 3')
    expect(restoreProblem(events, 0)).toContain('turn 2, 3')
    expect(restoreProblem(events.slice(0, 2), 0)).toBeUndefined()
    expect(restoreProblem(events, 4)).toBeUndefined()
  })
})

/** A server whose open session has two turns with checkpoints (seq 2-4 and 5-7) and an `undo` that takes back the latest. */
async function twoTurns(spec: { undo?: 'fails' | 'none' } = {}): Promise<{
  server: Harness
  world: FakeWorld
  undone: number[]
}> {
  const undone: number[] = []
  const world = fakeWorld({
    undo: async (session) => {
      if (spec.undo === 'none') return undefined
      const target = [...session.events()]
        .reverse()
        .find(
          (event) =>
            event.type === 'checkpoint' && event.turnStart === true && !undone.includes(event.seq),
        )
      if (target === undefined) return undefined
      if (spec.undo === 'fails' && undone.length === 1) throw new Error('disk full')
      undone.push(target.seq)
      const files = [`turn-at-${target.seq}.txt`, 'shared.txt']
      await session.append({ type: 'restore', checkpointSeq: target.seq, files })
      await session.append(user('The files were restored.'))
      return { files }
    },
  })
  const server = startServer(world)
  await server.start()
  const session = world.store.sessions[0]
  if (session === undefined) throw new Error('no session')
  for (const body of [
    turnStart('c1'),
    user('first'),
    assistant('one'),
    turnStart('c2'),
    user('second'),
    assistant('two'),
  ]) {
    await session.append(body)
  }
  return { server, world, undone }
}

describe('session/fork', () => {
  it('copies the log up to the point into a new session and leaves the open one alone', async () => {
    const { server, world, undone } = await twoTurns()
    const before = structuredClone(world.store.sessions[0]?.events())
    const result = (await server.request('session/fork', { uptoSeq: 4 })) as {
      session: { meta: { id: string; parentId?: string }; title: string }
      files: null
    }
    expect(result.files).toBeNull()
    expect(result.session.meta.parentId).toBe(world.store.sessions[0]?.meta.id)
    expect(result.session.title).toBe('first')
    expect(world.store.sessions[1]?.events().map((event) => event.seq)).toEqual([1, 2, 3, 4])
    expect(world.store.sessions[1]?.closed).toBe(true)
    expect(world.store.sessions[0]?.events()).toEqual(before)
    expect(undone).toEqual([])
    server.disconnect()
    await server.exit
  })

  it('forks everything without a point', async () => {
    const { server, world } = await twoTurns()
    await server.request('session/fork', {})
    expect(world.store.sessions[1]?.events()).toHaveLength(7)
    server.disconnect()
    await server.exit
  })

  it('undoes every later turn, newest first, before forking a rewind', async () => {
    const { server, world, undone } = await twoTurns()
    const before = structuredClone(world.store.sessions[0]?.events())
    const result = (await server.request('session/fork', { uptoSeq: 1, restoreFiles: true })) as {
      files: string[]
    }
    expect(undone).toEqual([5, 2])
    expect(result.files).toEqual(['shared.txt', 'turn-at-2.txt', 'turn-at-5.txt'])
    expect(world.store.sessions[1]?.events().map((event) => event.seq)).toEqual([1])
    // The open session only grew: its earlier events are as they were.
    const after = world.store.sessions[0]?.events() ?? []
    expect(after.slice(0, 7)).toEqual(before)
    expect(after.slice(7).map((event) => event.type)).toEqual([
      'restore',
      'message',
      'restore',
      'message',
    ])
    const lines = server.lines.map((line) => line.method ?? 'response')
    expect(lines.at(-1)).toBe('response')
    expect(lines.at(-2)).toBe('session/appended')
    server.disconnect()
    await server.exit
  })

  it('keeps the turns before the point when rewinding', async () => {
    const { server, undone } = await twoTurns()
    await server.request('session/fork', { uptoSeq: 4, restoreFiles: true })
    expect(undone).toEqual([5])
    server.disconnect()
    await server.exit
  })

  it('refuses a rewind, changing nothing, when a later turn has no checkpoint', async () => {
    const { server, world, undone } = await twoTurns()
    await world.store.sessions[0]?.append(user('third'))
    const error = await server.failure('session/fork', { uptoSeq: 4, restoreFiles: true })
    expect(error.code).toBe('rewind_unavailable')
    expect(error.message).toContain('turn 3')
    expect(undone).toEqual([])
    expect(world.store.sessions).toHaveLength(1)
    expect(await server.request('session/fork', { uptoSeq: 4 })).toMatchObject({ files: null })
    server.disconnect()
    await server.exit
  })

  it('refuses a rewind when checkpoints are off', async () => {
    const world = fakeWorld({ config: (config) => void (config.checkpoints.enabled = false) })
    const server = startServer(world)
    await server.start()
    const error = await server.failure('session/fork', { uptoSeq: 0, restoreFiles: true })
    expect(error).toMatchObject({ code: 'rewind_unavailable' })
    expect(error.message).toContain('turned off')
    expect(world.store.sessions).toHaveLength(1)
    server.disconnect()
    await server.exit
  })

  it('creates no session when a restore fails part-way or does nothing', async () => {
    for (const undo of ['fails', 'none'] as const) {
      const { server, world } = await twoTurns({ undo })
      const error = await server.failure('session/fork', { uptoSeq: 1, restoreFiles: true })
      expect(error.code).toBe(undo === 'fails' ? 'internal' : 'rewind_unavailable')
      expect(world.store.sessions).toHaveLength(1)
      server.disconnect()
      await server.exit
    }
  })

  it('validates its parameters and needs an open session', async () => {
    const server = startServer(fakeWorld())
    await server.request('initialize', { protocolVersion: 1, client: { name: 't', version: '0' } })
    expect((await server.failure('session/fork', {})).code).toBe('no_session')
    await server.request('session/open', {})
    for (const params of [
      { uptoSeq: -1 },
      { uptoSeq: 1.5 },
      { uptoSeq: '1' },
      { restoreFiles: 'yes' },
      { restoreFiles: true },
    ]) {
      expect((await server.failure('session/fork', params)).code).toBe('invalid_params')
    }
    server.disconnect()
    await server.exit
  })
})
