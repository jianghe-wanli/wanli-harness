import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createApp, TODO_NOTE_HEAD } from '../app.ts'
import { EMPTY_REPLY_REMINDER, UNANSWERED_NOTE } from '../core/loop.ts'
import type { SessionEvent, SessionEventBody } from '../core/types.ts'
import { MemorySession, ScriptedLLM, type ScriptedStep } from '../testing/fakes.ts'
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
      user(UNANSWERED_NOTE),
      { type: 'restore', checkpointSeq: 2, files: ['a.txt'] },
      user('The user undid the file changes of your last turn: the files it changed are back.'),
    ])
    expect(turnPoints(events)).toEqual([
      { index: 1, seq: 3, cut: 1, checkpointSeq: 2, input: 'first' },
      { index: 2, seq: 5, cut: 4, input: 'second' },
    ])
  })

  it('does not count the todo list the harness repeats after a compaction', async () => {
    const note = `${TODO_NOTE_HEAD} Older history was summarised.`
    const events = await log([
      user('first'),
      { type: 'compaction', summary: 's', firstKeptSeq: 1, tokensBefore: 1 },
      user(note),
      assistant('one'),
      user(note),
    ])
    expect(turnPoints(events).map((turn) => turn.input)).toEqual(['first', note])
  })

  it('counts a prompt typed right after an undo that put no file back', async () => {
    const events = await log([
      { type: 'message', message: { role: 'system', content: 'system' } },
      turnStart('c1'),
      user('first'),
      assistant('one'),
      { type: 'restore', checkpointSeq: 1, files: [] },
      user('typed with no checkpoint'),
      assistant('two'),
    ])
    expect(turnPoints(events).map((t) => t.input)).toEqual(['first', 'typed with no checkpoint'])
    expect(restoreProblem(events, 0)).toContain('turn 2')
  })

  it('refuses when a turn the fork keeps was undone after the fork point', async () => {
    const events = await log([
      turnStart('c1'),
      user('first'),
      assistant('one'),
      turnStart('c2'),
      user('second'),
      assistant('two'),
      turnStart('c3'),
      user('third'),
      assistant('three'),
      { type: 'restore', checkpointSeq: 3, files: ['a.txt'] },
      user('The user undid the file changes of your last turn: files are back.'),
    ])
    // Before turn 3 keeps turn 2, whose changes the undo took back.
    expect(restoreProblem(events, 5)).toContain('undone later')
    // Before turn 2 keeps nothing that was undone.
    expect(restoreProblem(events, 2)).toBeUndefined()
    expect(turnPoints(events)).toHaveLength(3)
    // An undo that put no file back took nothing away.
    const noop = events.map((e) => (e.type === 'restore' ? { ...e, files: [] } : e))
    expect(restoreProblem(noop, 5)).toBeUndefined()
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

describe('session/fork with the real app', () => {
  const write = (id: string, path: string, content: string): ScriptedStep => ({
    toolCalls: [{ id, name: 'write', arguments: JSON.stringify({ path, content }) }],
  })

  // The write tool only overwrites a file the model has read.
  const read = (id: string, path: string): ScriptedStep => ({
    toolCalls: [{ id, name: 'read', arguments: JSON.stringify({ path }) }],
  })

  /** A real app on a project where `a.txt` is rewritten by each of two turns. */
  const twoRewrites = async (root: string) => {
    const project = join(root, 'project')
    await mkdir(join(root, 'home'))
    await mkdir(project)
    execFileSync('git', ['init', '-q', project])
    await writeFile(join(project, 'a.txt'), '1\n2\n3\n4\n5\n6\n7\n')
    const llm = new ScriptedLLM([
      read('r1', 'a.txt'),
      write('c1', 'a.txt', 'FIRST\n2\n3\n4\n5\n6\n7\n'),
      { text: 'first done' },
      read('r2', 'a.txt'),
      write('c2', 'a.txt', 'FIRST\n2\n3\n4\n5\n6\nSECOND\n'),
      { text: 'second done' },
    ])
    const env = { WANLI_HOME: join(root, 'home'), PATH: process.env.PATH }
    const world: FakeWorld = {
      ...fakeWorld(),
      createApp: (options) =>
        createApp({
          ...options,
          env,
          llm,
          overrides: { permissions: { mode: 'yolo' }, sandbox: { mode: 'off' } },
        }),
    }
    const server = startServer(world, [], project)
    await server.request('initialize', { protocolVersion: 1, client: { name: 't', version: '0' } })
    const opened = (await server.request('session/open', {})) as {
      session: { meta: { id: string } }
    }
    for (const input of ['first', 'second']) await server.request('turn/run', { input })
    const logPath = join(root, 'home', 'sessions', `${opened.session.meta.id}.jsonl`)
    const events = async (): Promise<SessionEvent[]> =>
      (await readFile(logPath, 'utf8'))
        .trim()
        .split('\n')
        .slice(1)
        .map((line) => JSON.parse(line) as SessionEvent)
    const sessions = async (): Promise<number> =>
      (await readdir(join(root, 'home', 'sessions'))).filter((name) => name.endsWith('.jsonl'))
        .length
    return { server, file: join(project, 'a.txt'), events, sessions }
  }

  it('keeps what a person changed in a file the rewound turns also changed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wanli-rewind-'))
    try {
      const { server, file, events } = await twoRewrites(root)
      await writeFile(file, 'FIRST\n2\n3\nmine\n5\n6\nSECOND\n')
      const first = turnPoints(await events())[0]
      if (first === undefined) throw new Error('no turn in the log')

      const result = (await server.request('session/fork', {
        uptoSeq: first.cut,
        restoreFiles: true,
      })) as { files: string[] }

      expect(result.files).toEqual(['a.txt'])
      expect(await readFile(file, 'utf8')).toBe('1\n2\n3\nmine\n5\n6\n7\n')
      server.disconnect()
      await server.exit
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  it('stops a rewind at a turn whose changes do not merge, and makes no session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wanli-rewind-'))
    try {
      const { server, file, events, sessions } = await twoRewrites(root)
      // Clashes with what the first turn wrote, not with the second.
      await writeFile(file, 'MINE\n2\n3\n4\n5\n6\nSECOND\n')
      const first = turnPoints(await events())[0]
      if (first === undefined) throw new Error('no turn in the log')

      const error = await server.failure('session/fork', { uptoSeq: first.cut, restoreFiles: true })

      expect(error.code).toBe('checkpoint_failed')
      expect(error.message).toContain('a.txt')
      // The second turn was undone, as `session/undo` would; the first was refused whole.
      expect(await readFile(file, 'utf8')).toBe('MINE\n2\n3\n4\n5\n6\n7\n')
      expect((await events()).filter((event) => event.type === 'restore')).toHaveLength(1)
      expect(await sessions()).toBe(1)
      const undo = await server.failure('session/undo', {})
      expect(undo.code).toBe('checkpoint_failed')
      expect(await readFile(file, 'utf8')).toBe('MINE\n2\n3\n4\n5\n6\n7\n')
      server.disconnect()
      await server.exit
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  it('rewinds files and conversation, and the first session log only grows', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wanli-rewind-'))
    try {
      const project = join(root, 'project')
      await mkdir(join(root, 'home'))
      await mkdir(project)
      execFileSync('git', ['init', '-q', project])
      await writeFile(join(project, 'a.txt'), 'zero\n')
      const llm = new ScriptedLLM([
        read('r1', 'a.txt'),
        write('c1', 'a.txt', 'one\n'),
        { text: 'first done' },
        read('r2', 'a.txt'),
        write('c2', 'a.txt', 'two\n'),
        write('c3', 'b.txt', 'new\n'),
        { text: 'second done' },
        read('r3', 'a.txt'),
        write('c4', 'a.txt', 'three\n'),
        { text: 'third done' },
      ])
      const env = { WANLI_HOME: join(root, 'home'), PATH: process.env.PATH }
      const world: FakeWorld = {
        ...fakeWorld(),
        createApp: (options) =>
          createApp({
            ...options,
            env,
            llm,
            overrides: { permissions: { mode: 'yolo' }, sandbox: { mode: 'off' } },
          }),
      }
      const server = startServer(world, [], project)
      await server.request('initialize', {
        protocolVersion: 1,
        client: { name: 't', version: '0' },
      })
      const opened = (await server.request('session/open', {})) as {
        session: { meta: { id: string } }
      }
      const sourceId = opened.session.meta.id
      for (const input of ['first', 'second', 'third']) {
        await server.request('turn/run', { input })
      }
      expect(await readFile(join(project, 'a.txt'), 'utf8')).toBe('three\n')
      const logPath = (id: string): string => join(root, 'home', 'sessions', `${id}.jsonl`)
      const before = await readFile(logPath(sourceId), 'utf8')
      const second = turnPoints(
        before
          .trim()
          .split('\n')
          .slice(1)
          .map((line) => JSON.parse(line) as SessionEvent),
      )[1]
      if (second === undefined) throw new Error('no second turn in the log')

      const result = (await server.request('session/fork', {
        uptoSeq: second.cut,
        restoreFiles: true,
      })) as { session: { meta: { id: string; parentId?: string } }; files: string[] }

      expect(result.files).toEqual(['a.txt', 'b.txt'])
      expect(await readFile(join(project, 'a.txt'), 'utf8')).toBe('one\n')
      await expect(readFile(join(project, 'b.txt'), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect((await readFile(logPath(sourceId), 'utf8')).startsWith(before)).toBe(true)
      expect(result.session.meta.parentId).toBe(sourceId)
      const fork = await readFile(logPath(result.session.meta.id), 'utf8')
      expect(fork).toContain('first done')
      expect(fork).not.toContain('"content":"second"')
      server.disconnect()
      await server.exit
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
})
