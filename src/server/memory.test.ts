import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ClientMethods, MemoryScopeInfo } from '../core/protocol.ts'
import { call, fakeWorld, startServer, type Harness, type Line } from './testing.ts'

const INIT = { protocolVersion: 1, client: { name: 'test', version: '0' } }

type Read = ClientMethods['memory/read']['result']
type Written = ClientMethods['memory/write']['result']

describe('memory requests', () => {
  let home: string
  let server: Harness

  const list = async (): Promise<Record<'user' | 'project', MemoryScopeInfo>> => {
    const { scopes } = (await server.request('memory/list', {})) as { scopes: MemoryScopeInfo[] }
    return Object.fromEntries(scopes.map((scope) => [scope.scope, scope])) as never
  }
  const read = async (params: object): Promise<Read> =>
    (await server.request('memory/read', params)) as Read
  const write = async (params: object): Promise<Written> =>
    (await server.request('memory/write', params)) as Written

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'wanli-serve-memory-'))
    server = startServer(fakeWorld({ home }))
    await server.request('initialize', INIT)
  })

  afterEach(async () => {
    server.disconnect()
    await server.exit
    rmSync(home, { recursive: true, force: true })
  })

  it('needs initialize, but no open session', async () => {
    const early = startServer(fakeWorld({ home }))
    expect((await early.failure('memory/list', {})).code).toBe('not_initialized')
    early.disconnect()
    await early.exit

    const scopes = await list()
    expect(scopes.user).toMatchObject({ index: false, indexLines: 0, topics: [], problems: [] })
    expect(scopes.user.budget).toEqual({ lines: 60, tokens: 1000 })
    expect(scopes.project.budget).toEqual({ lines: 100, tokens: 1500 })
    expect(scopes.user.dir).toBe(join(home, 'memory'))
    expect(scopes.project.dir.startsWith(home)).toBe(true)
    expect(await read({ scope: 'user' })).toEqual({ content: null, revision: null })
  })

  it('writes, lists, reads and deletes files of both scopes, kept apart', async () => {
    await write({ scope: 'user', content: '- answer in Chinese' })
    await write({ scope: 'project', topic: 'build', content: '# Build notes\nrun make first\n' })

    const scopes = await list()
    expect(scopes.user).toMatchObject({ index: true, indexLines: 1, topics: [] })
    expect(scopes.project).toMatchObject({ index: false })
    expect(scopes.project.topics).toEqual([
      { slug: 'build', description: 'Build notes', bytes: 29 },
    ])
    expect((await read({ scope: 'user' })).content).toBe('- answer in Chinese\n')
    expect((await read({ scope: 'project', topic: 'build' })).content).toContain('run make')
    expect((await read({ scope: 'user', topic: 'build' })).content).toBeNull()

    expect(await server.request('memory/delete', { scope: 'project', topic: 'build' })).toEqual({
      deleted: true,
    })
    expect(await server.request('memory/delete', { scope: 'project', topic: 'build' })).toEqual({
      deleted: false,
    })
    expect((await list()).project.topics).toEqual([])
  })

  it('refuses what the store refuses: budgets, credentials, empty content, bad topic names', async () => {
    const tooLong = Array.from({ length: 61 }, (_, i) => `- line ${i}`).join('\n')
    const over = await server.failure('memory/write', { scope: 'user', content: tooLong })
    expect(over.code).toBe('memory_error')
    expect(over.message).toContain('the limit is 60')

    const secret = await server.failure('memory/write', {
      scope: 'project',
      content: 'key: sk-abcdefghijklmnopqrstuvwxyz012345',
    })
    expect(secret.code).toBe('memory_error')
    expect(secret.message).toContain('secrets must not be stored')

    expect((await server.failure('memory/write', { scope: 'user', content: '  ' })).code).toBe(
      'memory_error',
    )
    for (const topic of ['../../config', 'a/b', 'UPPER', '', 'x.md']) {
      const bad = await server.failure('memory/write', { scope: 'user', topic, content: 'x' })
      expect(bad.code, topic).toBe('memory_error')
      expect((await server.failure('memory/read', { scope: 'user', topic })).code).toBe(
        'memory_error',
      )
      expect((await server.failure('memory/delete', { scope: 'user', topic })).code).toBe(
        'memory_error',
      )
    }
    expect((await list()).user).toMatchObject({ index: false, topics: [] })
  })

  it('takes no path and no unknown field', async () => {
    const cases: Array<[string, unknown]> = [
      ['memory/list', { scope: 'user' }],
      ['memory/read', { scope: 'user', path: '/etc/passwd' }],
      ['memory/read', { scope: 'all' }],
      ['memory/read', {}],
      ['memory/read', { scope: 'user', topic: 7 }],
      ['memory/write', { scope: 'user', content: 'x', path: join(home, 'config.yaml') }],
      ['memory/write', { scope: 'user' }],
      ['memory/write', { scope: 'user', content: 'x'.repeat(256 * 1024 + 1) }],
      ['memory/write', { scope: 'user', content: 'x', ifRevision: 'abc' }],
      ['memory/delete', { scope: 'project', all: true }],
      ['memory/delete', []],
    ]
    for (const [method, params] of cases) {
      expect((await server.failure(method, params)).code, JSON.stringify(params)).toBe(
        'invalid_params',
      )
    }
    expect((await list()).user.index).toBe(false)
  })

  it('does not read or write through a symbolic link', async () => {
    const outside = join(home, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'MEMORY.md'), 'not memory\n')
    symlinkSync(outside, join(home, 'memory'))

    expect((await server.failure('memory/read', { scope: 'user' })).code).toBe('memory_error')
    expect((await server.failure('memory/write', { scope: 'user', content: 'x' })).code).toBe(
      'memory_error',
    )
    expect((await server.failure('memory/delete', { scope: 'user' })).code).toBe('memory_error')
    expect(readFileSync(join(outside, 'MEMORY.md'), 'utf8')).toBe('not memory\n')

    const scopes = await list()
    expect(scopes.user.problems[0]).toContain('not a plain directory')
    expect(scopes.project.problems).toEqual([])
  })

  it('refuses a write or delete based on a file that changed meanwhile', async () => {
    const first = await write({ scope: 'project', content: 'one', ifRevision: null })
    expect((await read({ scope: 'project' })).revision).toBe(first.revision)

    const created = await server.failure('memory/write', {
      scope: 'project',
      content: 'two',
      ifRevision: null,
    })
    expect(created.code).toBe('memory_conflict')

    const second = await write({ scope: 'project', content: 'two', ifRevision: first.revision })
    const stale = { scope: 'project', ifRevision: first.revision }
    expect((await server.failure('memory/write', { ...stale, content: 'three' })).code).toBe(
      'memory_conflict',
    )
    expect((await server.failure('memory/delete', stale)).code).toBe('memory_conflict')
    expect((await read({ scope: 'project' })).content).toBe('two\n')

    expect(
      await server.request('memory/delete', { scope: 'project', ifRevision: second.revision }),
    ).toEqual({ deleted: true })
    const gone = await server.failure('memory/write', {
      scope: 'project',
      content: 'four',
      ifRevision: second.revision,
    })
    expect(gone.code).toBe('memory_conflict')
  })

  const cannotDenyRead = process.platform === 'win32' || process.getuid?.() === 0
  it.skipIf(cannotDenyRead)('lists the other scope when a file of one cannot be read', async () => {
    await write({ scope: 'project', content: '- kept\n' })
    mkdirSync(join(home, 'memory', 'topics'), { recursive: true })
    writeFileSync(join(home, 'memory', 'topics', 'locked.md'), '# locked\n', { mode: 0o000 })

    const scopes = await list()
    expect(scopes.user.problems[0]).toContain('EACCES')
    expect(scopes.project.index).toBe(true)
    expect(scopes.project.problems).toEqual([])
  })

  it('reports a MEMORY.md edited by hand past its budget', async () => {
    mkdirSync(join(home, 'memory'))
    const lines = Array.from({ length: 70 }, (_, i) => `- line ${i}`).join('\n')
    writeFileSync(join(home, 'memory', 'MEMORY.md'), `${lines}\n`)
    const { user } = await list()
    expect(user.indexLines).toBe(70)
    expect(user.problems.join(' ')).toContain('the limit is 60')
  })
})

describe('memory requests and sessions', () => {
  it('work while a turn waits for approval and append nothing to the session', async () => {
    const home = mkdtempSync(join(tmpdir(), 'wanli-serve-memory-'))
    const world = fakeWorld({
      home,
      steps: [
        { toolCalls: [call('c1', 'write', { path: '/workspace/project/a.txt', content: 'hi' })] },
        { text: 'done' },
      ],
    })
    const server = startServer(world)
    await server.start()
    const turn = server.request('turn/run', { input: 'go' })
    const ask = await server.waitFor((line: Line) => line.method === 'approval/ask')
    const before = world.store.sessions[0]?.events().length

    await server.request('memory/write', { scope: 'user', content: '- remember this' })
    const read = (await server.request('memory/read', { scope: 'user' })) as Read
    expect(read.content).toBe('- remember this\n')
    await server.request('memory/list', {})
    await server.request('memory/delete', { scope: 'user' })

    expect(world.store.sessions[0]?.events().length).toBe(before)
    expect(server.lines.filter((line) => line.method === 'approval/ask')).toHaveLength(1)

    server.send({ id: ask.id, result: { decision: 'allow' } })
    await turn
    const texts = JSON.stringify(world.store.sessions[0]?.events())
    expect(texts).not.toContain('remember this')
    server.disconnect()
    await server.exit
    rmSync(home, { recursive: true, force: true })
  })
})
