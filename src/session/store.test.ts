import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { projectMessages } from '../core/projection.ts'
import type { Message, Session, SessionEventBody } from '../core/types.ts'
import { createSessionStore, SESSION_FORMAT_VERSION } from './index.ts'

let root: string
let sessionsDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wanli-session-'))
  sessionsDir = join(root, 'home', 'sessions')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const msg = (message: Message): SessionEventBody => ({ type: 'message', message })
const user = (content: string): SessionEventBody => msg({ role: 'user', content })
const fileOf = (session: Session): string => join(sessionsDir, `${session.meta.id}.jsonl`)

async function lines(session: Session): Promise<unknown[]> {
  const text = await readFile(fileOf(session), 'utf8')
  expect(text.endsWith('\n')).toBe(true)
  return text
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as unknown)
}

/** system, user, assistant(2 calls), usage, tool, permission, tool, assistant, usage */
async function seedToolExchange(session: Session): Promise<void> {
  await session.append(msg({ role: 'system', content: 'sys' }))
  await session.append(user('do it'))
  await session.append(
    msg({
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'a', name: 'read', arguments: '{}' },
        { id: 'b', name: 'read', arguments: '{}' },
      ],
    }),
  )
  await session.append({
    type: 'usage',
    usage: { inputTokens: 1, outputTokens: 1 },
    model: 'm',
  })
  await session.append(msg({ role: 'tool', toolCallId: 'a', name: 'read', content: 'A' }))
  await session.append({
    type: 'permission',
    request: { kind: 'read', tool: 'read', path: '/x' },
    verdict: { decision: 'deny', reason: 'no' },
  })
  await session.append(
    msg({ role: 'tool', toolCallId: 'b', name: 'read', content: 'B', isError: true }),
  )
  await session.append(msg({ role: 'assistant', content: 'done' }))
  await session.append({
    type: 'usage',
    usage: { inputTokens: 2, outputTokens: 2 },
    model: 'm',
  })
}

describe('session file', () => {
  it('keeps the provider data of an assistant message across a reopen', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: root })
    const assistant: Message = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'a', name: 'read', arguments: '{}' }],
      providerData: { provider: 'p', data: '{"signatures":{"a":"SIG"}}' },
    }
    await session.append(msg(assistant))
    await session.close()

    const reopened = await store.open(session.meta.id)
    expect(projectMessages(reopened.events())).toEqual([assistant])
    await reopened.close()
  })

  it('starts with a versioned header holding the session meta', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: root, parentId: 'parent' })

    const [header, ...rest] = await lines(session)
    expect(header).toEqual({
      format: 'wanli-session',
      version: SESSION_FORMAT_VERSION,
      meta: session.meta,
    })
    expect(rest).toEqual([])
    expect(session.meta).toMatchObject({ cwd: root, parentId: 'parent' })
    expect(new Date(session.meta.createdAt).toISOString()).toBe(session.meta.createdAt)
  })

  it.skipIf(process.platform === 'win32')('is private: file 0600, directory 0700', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: root })
    await session.append(user('hi'))

    expect((await stat(fileOf(session))).mode & 0o777).toBe(0o600)
    expect((await stat(sessionsDir)).mode & 0o777).toBe(0o700)
  })

  it('refuses a file written by an unknown format version', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: root })
    const header = { format: 'wanli-session', version: 99, meta: session.meta }
    await writeFile(fileOf(session), JSON.stringify(header) + '\n')

    await expect(store.open(session.meta.id)).rejects.toMatchObject({
      code: 'session_version',
      message: expect.stringContaining('99'),
    })
  })
})

describe('append', () => {
  it('numbers events from 1 and has them on disk when it resolves', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: root })

    const first = await session.append(user('one'))
    expect(first).toMatchObject({ seq: 1, type: 'message', message: { content: 'one' } })
    expect(new Date(first.ts).toISOString()).toBe(first.ts)
    expect((await lines(session)).slice(1)).toEqual([first])

    const second = await session.append(user('two'))
    expect(second.seq).toBe(2)
    expect((await lines(session)).slice(1)).toEqual([first, second])
    expect(session.events()).toEqual([first, second])
  })

  it('serialises concurrent appends in call order', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: root })

    const events = await Promise.all(
      Array.from({ length: 40 }, (_, index) => session.append(user(`m${index}`))),
    )

    expect(events.map((event) => event.seq)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1))
    const reopened = await store.open(session.meta.id)
    expect(reopened.messages().map((message) => message.content)).toEqual(
      Array.from({ length: 40 }, (_, index) => `m${index}`),
    )
  })

  it('reports a failed append and keeps numbering intact for the next one', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: root })
    await session.append(user('one'))

    const unserialisable = user('bad') as unknown as { message: { content: unknown } }
    unserialisable.message.content = 10n
    await expect(session.append(unserialisable as unknown as SessionEventBody)).rejects.toThrow()

    expect((await session.append(user('two'))).seq).toBe(2)
    expect((await store.open(session.meta.id)).events()).toEqual(session.events())
  })

  it('fails loudly instead of interleaving with another writer', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: root })
    const other = await store.open(session.meta.id)
    await other.append(user('from the other handle'))
    await other.close()

    await expect(session.append(user('stale'))).rejects.toMatchObject({ code: 'session_conflict' })
    expect((await store.open(session.meta.id)).events()).toEqual(other.events())
  })
})

describe('open', () => {
  it('restores the log, and messages() is the projection of events()', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: root })
    await seedToolExchange(session)
    expect(session.messages()).toEqual(projectMessages(session.events()))

    await session.append({ type: 'compaction', summary: 'S', firstKeptSeq: 8, tokensBefore: 10 })
    await session.append(user('next'))

    const reopened = await store.open(session.meta.id)
    expect(reopened.meta).toEqual(session.meta)
    expect(reopened.events()).toEqual(session.events())
    for (const each of [session, reopened]) {
      expect(each.messages()).toEqual(projectMessages(each.events()))
    }
    expect(reopened.messages().map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ])
  })

  it('throws session_not_found for a missing or path-like id', async () => {
    const store = createSessionStore({ sessionsDir })
    await expect(store.open('nope')).rejects.toMatchObject({ code: 'session_not_found' })
    const session = await store.create({ cwd: root })
    await expect(store.open(`../sessions/${session.meta.id}`)).rejects.toMatchObject({
      code: 'session_not_found',
    })
  })

  it('drops an incomplete last line left by a crash and keeps appending cleanly', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: root })
    await session.append(user('one'))
    await appendFile(fileOf(session), '{"type":"message","message":{"role":"user","con')
    await session.close()

    const reopened = await store.open(session.meta.id)
    expect(reopened.events()).toEqual(session.events())

    const next = await reopened.append(user('two'))
    expect(next.seq).toBe(2)
    const again = await store.open(session.meta.id)
    expect(again.events()).toEqual(reopened.events())
    expect(await lines(again)).toHaveLength(3)
  })

  it('reports the line number of a corrupt line that is not the crash tail', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: root })
    await session.append(user('one'))
    await appendFile(fileOf(session), 'not json\n')
    await expect(store.open(session.meta.id)).rejects.toMatchObject({
      code: 'session_corrupt',
      message: expect.stringContaining('line 3'),
    })

    const other = await store.create({ cwd: root })
    await other.append(user('one'))
    const event = { type: 'message', message: { role: 'user', content: 'x' }, seq: 5, ts: 't' }
    await appendFile(fileOf(other), JSON.stringify(event) + '\n')
    await other.append(user('cannot append: file changed')).catch(() => undefined)
    await expect(store.open(other.meta.id)).rejects.toMatchObject({
      code: 'session_corrupt',
      message: expect.stringMatching(/line 3.*seq 2/),
    })
  })

  it('rejects messages whose shape would break later readers', async () => {
    const store = createSessionStore({ sessionsDir })
    const bad = [
      { role: 'assistant', content: '', toolCalls: [null] },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'read' }] },
      { role: 'tool', toolCallId: 'a', content: 'x' },
      { role: 'user' },
    ]
    for (const message of bad) {
      const session = await store.create({ cwd: root })
      const event = { type: 'message', message, seq: 1, ts: new Date().toISOString() }
      await appendFile(fileOf(session), JSON.stringify(event) + '\n')
      await expect(store.open(session.meta.id)).rejects.toMatchObject({
        code: 'session_corrupt',
        message: expect.stringContaining('line 2'),
      })
    }
  })

  it('keeps the subagent mark of a session across reopening and in the list', async () => {
    const store = createSessionStore({ sessionsDir })
    const child = await store.create({ cwd: root, parentId: 'parent', kind: 'subagent' })
    const plain = await store.create({ cwd: root })
    await child.close()

    const reopened = await createSessionStore({ sessionsDir }).open(child.meta.id)
    expect(reopened.meta).toMatchObject({ parentId: 'parent', kind: 'subagent' })
    const listed = await store.list(root)
    expect(listed.find((meta) => meta.id === child.meta.id)?.kind).toBe('subagent')
    expect(listed.find((meta) => meta.id === plain.meta.id)).not.toHaveProperty('kind')
  })

  it('rejects a file without a complete header', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: root })
    await writeFile(fileOf(session), '{"format":"wanli-se')
    await expect(store.open(session.meta.id)).rejects.toMatchObject({
      code: 'session_corrupt',
      message: expect.stringContaining('line 1'),
    })
  })
})

describe('ids and list', () => {
  it('gives ids that sort by creation time and differ within one instant', async () => {
    let time = Date.UTC(2026, 0, 1)
    const store = createSessionStore({ sessionsDir, now: () => new Date(time) })
    const a = await store.create({ cwd: root })
    const twin = await store.create({ cwd: root })
    time += 1
    const b = await store.create({ cwd: root })
    time += 60_000
    const c = await store.create({ cwd: root })

    expect(a.meta.id).not.toBe(twin.meta.id)
    expect(a.meta.id < b.meta.id && twin.meta.id < b.meta.id && b.meta.id < c.meta.id).toBe(true)
    expect(a.meta.id).toMatch(/^[0-9A-Za-z]+-[0-9a-f]{8}$/)
  })

  it('lists newest first and filters by working directory', async () => {
    let time = Date.UTC(2026, 0, 1)
    const store = createSessionStore({ sessionsDir, now: () => new Date((time += 1000)) })
    const one = await store.create({ cwd: join(root, 'a') })
    const two = await store.create({ cwd: join(root, 'b') })
    const three = await store.create({ cwd: join(root, 'a') })

    expect(await store.list()).toEqual([three.meta, two.meta, one.meta])
    expect(await store.list(join(root, 'a'))).toEqual([three.meta, one.meta])
    expect(await store.list(join(root, 'a', '.', 'x', '..'))).toEqual([three.meta, one.meta])
    expect(await store.list(join(root, 'c'))).toEqual([])
  })

  it('returns an empty list before any session exists', async () => {
    expect(await createSessionStore({ sessionsDir }).list()).toEqual([])
  })

  it('reads only headers: a damaged body still lists, an unreadable header is skipped with a warning', async () => {
    const warnings: string[] = []
    const store = createSessionStore({ sessionsDir, onWarning: (text) => warnings.push(text) })
    const damaged = await store.create({ cwd: root })
    await appendFile(fileOf(damaged), 'garbage\n')
    await writeFile(join(sessionsDir, 'broken.jsonl'), 'garbage\n')
    await writeFile(join(sessionsDir, 'notes.txt'), 'ignored')

    expect(await store.list()).toEqual([damaged.meta])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('broken.jsonl')
  })
})

describe('fork', () => {
  it('copies everything into a new session that records its parent', async () => {
    const store = createSessionStore({ sessionsDir })
    const source = await store.create({ cwd: root })
    await seedToolExchange(source)

    const fork = await store.fork(source.meta.id)
    expect(fork.meta.id).not.toBe(source.meta.id)
    expect(fork.meta).toMatchObject({ cwd: root, parentId: source.meta.id })
    expect(fork.events()).toEqual(source.events())

    const added = await fork.append(user('only in the fork'))
    expect(added.seq).toBe(source.events().length + 1)
    expect((await store.open(source.meta.id)).events()).toHaveLength(9)
    expect((await store.open(fork.meta.id)).events()).toEqual(fork.events())
    expect((await store.list()).map((meta) => meta.id).sort()).toEqual(
      [source.meta.id, fork.meta.id].sort(),
    )
  })

  it('copies events up to the given seq', async () => {
    const store = createSessionStore({ sessionsDir })
    const source = await store.create({ cwd: root })
    await seedToolExchange(source)

    expect((await store.fork(source.meta.id, 2)).events()).toEqual(source.events().slice(0, 2))
    expect((await store.fork(source.meta.id, 7)).events()).toEqual(source.events().slice(0, 7))
    expect((await store.fork(source.meta.id, 0)).events()).toEqual([])
    expect((await store.fork(source.meta.id, 999)).events()).toEqual(source.events())
  })

  it('never ends between an assistant tool call and its tool messages', async () => {
    const store = createSessionStore({ sessionsDir })
    const source = await store.create({ cwd: root })
    await seedToolExchange(source)

    for (const uptoSeq of [3, 4, 5, 6]) {
      const fork = await store.fork(source.meta.id, uptoSeq)
      expect(fork.events()).toEqual(source.events().slice(0, 2))
    }
  })

  it('rejects an invalid fork point and a missing source', async () => {
    const store = createSessionStore({ sessionsDir })
    const source = await store.create({ cwd: root })
    await expect(store.fork(source.meta.id, -1)).rejects.toMatchObject({
      code: 'invalid_fork_point',
    })
    await expect(store.fork(source.meta.id, 1.5)).rejects.toMatchObject({
      code: 'invalid_fork_point',
    })
    await expect(store.fork('missing')).rejects.toMatchObject({ code: 'session_not_found' })
  })
})

describe('logs of other versions', () => {
  const header = (id: string): string =>
    JSON.stringify({
      format: 'wanli-session',
      version: SESSION_FORMAT_VERSION,
      meta: { id, cwd: resolve('/work'), createdAt: '2026-01-01T00:00:00.000Z' },
    })
  const ts = '2026-01-01T00:00:01.000Z'

  async function write(id: string, events: object[]): Promise<void> {
    const store = createSessionStore({ sessionsDir })
    await (await store.create({ cwd: root })).close()
    const body = events.map((event, index) => JSON.stringify({ ...event, seq: index + 1, ts }))
    await writeFile(join(sessionsDir, `${id}.jsonl`), [header(id), ...body].join('\n') + '\n')
  }

  it('opens and continues a log written before locks and intermediate summaries existed', async () => {
    await write('round-one', [
      { type: 'message', message: { role: 'system', content: 'sys' } },
      { type: 'message', message: { role: 'user', content: 'one' } },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 1 }, model: 'm' },
      {
        type: 'permission',
        request: { kind: 'read', tool: 'read', path: '/x' },
        verdict: { decision: 'deny', reason: 'no' },
      },
      { type: 'message', message: { role: 'assistant', content: 'done' } },
      { type: 'compaction', summary: 'S', firstKeptSeq: 5, tokensBefore: 10 },
    ])
    const store = createSessionStore({ sessionsDir })

    const session = await store.open('round-one')

    expect(session.events()).toHaveLength(6)
    expect(session.events()[2]).not.toHaveProperty('source')
    expect(session.messages().map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
    ])
    expect((await session.append(user('two'))).seq).toBe(7)
    await session.close()
    expect((await store.open('round-one')).events()).toEqual(session.events())
    expect((await store.fork('round-one', 5)).events()).toEqual(session.events().slice(0, 5))
  })

  it('reads the event types added since, and they never reach the model by themselves', async () => {
    await write('round-two', [
      { type: 'checkpoint', id: 'tree-1', turnStart: true },
      { type: 'message', message: { role: 'user', content: 'one' } },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 1 }, model: 'm', source: 'subagent' },
      { type: 'compaction_part', summary: 'PART', throughSeq: 2 },
      { type: 'restore', checkpointSeq: 1, files: ['a.ts'], before: 'tree-2' },
      {
        type: 'hook',
        run: { event: 'PostToolUse', command: 'lint', durationMs: 5, outcome: 'ok', feedback: 'F' },
        toolCallId: 'c1',
      },
    ])
    const store = createSessionStore({ sessionsDir })

    const session = await store.open('round-two')

    expect(session.events().map((event) => event.type)).toEqual([
      'checkpoint',
      'message',
      'usage',
      'compaction_part',
      'restore',
      'hook',
    ])
    expect(session.messages()).toEqual([{ role: 'user', content: 'one' }])
    expect((await session.append({ type: 'checkpoint', id: 'tree-3' })).seq).toBe(7)
    await session.close()
    expect((await store.open('round-two')).events()).toEqual(session.events())
  })

  // The rule since the first version: a reader refuses an event type it does not know, and
  // new event types do not raise the format version. So a build older than an event type
  // cannot open a log that holds one, while `list` (header only) still shows the session.
  it('restores tools events, which never reach the model as messages', async () => {
    const store = createSessionStore({ sessionsDir })
    const session = await store.create({ cwd: '/work' })
    const spec = { name: 'mcp__s__echo', description: 'Echoes.', parameters: { type: 'object' } }
    await session.append({ type: 'tools', added: [spec], removed: [] })
    await session.append({ type: 'message', message: { role: 'user', content: 'u1' } })
    await session.append({ type: 'tools', added: [], removed: ['mcp__s__echo'] })
    await session.close()

    const reopened = await store.open(session.meta.id)
    expect(reopened.events().filter((event) => event.type === 'tools')).toMatchObject([
      { added: [spec], removed: [] },
      { added: [], removed: ['mcp__s__echo'] },
    ])
    expect(reopened.messages()).toEqual([{ role: 'user', content: 'u1' }])
    await reopened.close()
  })

  it('refuses an event type it does not know, naming the line, yet still lists the session', async () => {
    await write('from-the-future', [
      { type: 'message', message: { role: 'user', content: 'one' } },
      { type: 'hologram', data: 1 },
    ])
    const store = createSessionStore({ sessionsDir })

    await expect(store.open('from-the-future')).rejects.toMatchObject({
      code: 'session_corrupt',
      message: expect.stringMatching(/line 3.*unknown event type "hologram"/),
    })
    expect((await store.list(resolve('/work'))).map((meta) => meta.id)).toEqual(['from-the-future'])
  })

  it('refuses malformed events of the newer types', async () => {
    const bad = [
      { type: 'compaction_part', summary: 'S' },
      { type: 'compaction_part', throughSeq: 1 },
      { type: 'checkpoint' },
      { type: 'restore', checkpointSeq: 1, files: [1] },
      { type: 'restore', files: [] },
      { type: 'hook' },
      { type: 'hook', run: { event: 'Stop' } },
      { type: 'hook', run: { event: 'Stop', command: 'x', feedback: 1 } },
      { type: 'tools', added: [] },
      { type: 'tools', added: [{ name: 'a', description: 'd' }], removed: [] },
      { type: 'tools', added: [], removed: [1] },
    ]
    const store = createSessionStore({ sessionsDir })
    for (const [index, event] of bad.entries()) {
      await write(`bad-${index}`, [event])
      await expect(store.open(`bad-${index}`)).rejects.toMatchObject({
        code: 'session_corrupt',
        message: expect.stringContaining('line 2'),
      })
    }
  })
})
