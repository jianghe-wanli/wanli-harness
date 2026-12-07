import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HarnessError } from '../core/errors.ts'
import type { ServerInfo, SessionSummary } from '../core/protocol.ts'
import type {
  BackgroundCommandStatus,
  McpServerStatus,
  SessionEvent,
  TurnResult,
} from '../core/types.ts'
import { MAX_LINE_BYTES } from './server.ts'
import { CWD, call, fakeWorld, hang, startServer, type Harness, type Line } from './testing.ts'

const INIT = { protocolVersion: 1, client: { name: 'test', version: '0' } }
const writeCall = call('c1', 'write', { path: '/workspace/project/a.txt', content: 'hi' })

const isAsk = (line: Line): boolean => line.method === 'approval/ask'
const methodsOf = (lines: Line[]): string[] =>
  lines.map((line) => (typeof line.method === 'string' ? line.method : `response:${line.id}`))

function appended(lines: Line[]): SessionEvent[] {
  return lines
    .filter((line) => line.method === 'session/appended')
    .flatMap((line) => (line.params as { events: SessionEvent[] }).events)
}

async function finish(server: Harness): Promise<number> {
  server.disconnect()
  return server.exit
}

describe('initialize', () => {
  it('refuses every other request before it', async () => {
    const world = fakeWorld()
    const server = startServer(world)
    expect((await server.failure('session/open', {})).code).toBe('not_initialized')
    expect((await server.failure('no/such', {})).code).toBe('not_initialized')
    expect(world.appOptions).toHaveLength(0)
    expect(await finish(server)).toBe(0)
  })

  it('reports the allowlist, or why it is unavailable, with the sandbox', async () => {
    const allowedDomains = (config: { sandbox: { allowedDomains: string[] } }): void => {
      config.sandbox.allowedDomains = ['registry.npmjs.org', '*.github.com']
    }
    const listed = startServer(fakeWorld({ config: allowedDomains }))
    const info = (await listed.request('initialize', INIT)) as ServerInfo
    expect(info.sandbox).toMatchObject({ network: false, allowedDomains: 2 })
    expect(info.sandbox.networkUnavailable).toBeUndefined()
    expect(await finish(listed)).toBe(0)

    const failed = startServer(
      fakeWorld({
        config: allowedDomains,
        sandbox: { active: true, backend: 'bubblewrap', networkUnavailable: 'the probe failed' },
      }),
    )
    const fallen = (await failed.request('initialize', INIT)) as ServerInfo
    expect(fallen.sandbox).toMatchObject({ network: false, networkUnavailable: 'the probe failed' })
    expect(fallen.sandbox.allowedDomains).toBeUndefined()
    expect(await finish(failed)).toBe(0)

    const plain = startServer(fakeWorld())
    const none = (await plain.request('initialize', INIT)) as ServerInfo
    expect(none.sandbox.allowedDomains).toBeUndefined()
    expect(await finish(plain)).toBe(0)
  })

  it('makes the bash sandbox read-only in read-only mode, unless the sandbox is off', async () => {
    const readOnly = startServer(fakeWorld(), ['--mode', 'read-only'])
    const info = (await readOnly.request('initialize', INIT)) as ServerInfo
    expect(info).toMatchObject({ permissionMode: 'read-only', sandbox: { mode: 'read-only' } })
    expect(await finish(readOnly)).toBe(0)

    const off = startServer(fakeWorld(), ['--mode', 'read-only', '--sandbox', 'off'])
    expect(await off.request('initialize', INIT)).toMatchObject({ sandbox: { mode: 'off' } })
    expect(await finish(off)).toBe(0)

    const editing = startServer(fakeWorld(), ['--mode', 'default'])
    expect(await editing.request('initialize', INIT)).toMatchObject({
      sandbox: { mode: 'workspace-write' },
    })
    expect(await finish(editing)).toBe(0)
  })

  it('answers requests written right behind initialize, in order', async () => {
    const server = startServer(fakeWorld())
    const first = server.request('initialize', INIT)
    const second = server.request('session/open', {})
    const third = server.request('status/get', {})
    await first
    expect(await second).toMatchObject({ session: { title: '' } })
    expect(await third).toMatchObject({ warnings: [] })
    await finish(server)
  })

  it('refuses another protocol version without starting anything', async () => {
    const world = fakeWorld()
    const server = startServer(world)
    const error = await server.failure('initialize', { ...INIT, protocolVersion: 2 })
    expect(error.code).toBe('not_initialized')
    expect((await server.failure('initialize', { protocolVersion: '1' })).code).toBe(
      'invalid_params',
    )
    expect(world.appOptions).toHaveLength(0)
    await finish(server)
  })

  it('describes the harness, with the command-line overrides applied', async () => {
    const world = fakeWorld({
      warnings: ['config: something was ignored'],
      mcp: [{ name: 'files', state: 'connected', tools: ['mcp__files__search'] }],
      config: (config) => (config.pricing.inputPerMillion = 2),
    })
    const server = startServer(world, ['--mode', 'accept-edits', '--model=big', '--sandbox', 'off'])
    const info = (await server.request('initialize', INIT)) as ServerInfo
    expect(info).toMatchObject({
      protocolVersion: 1,
      cwd: CWD,
      projectRoot: CWD,
      provider: { id: 'scripted', model: 'big', contextWindow: 100_000 },
      permissionMode: 'accept-edits',
      sandbox: { active: true, backend: 'bubblewrap', mode: 'off', network: false },
      mcp: [{ name: 'files', state: 'connected' }],
      pricing: { inputPerMillion: 2 },
      checkpoints: true,
      warnings: ['config: something was ignored'],
    })
    expect(info.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(world.appOptions[0]).toMatchObject({ cwd: CWD, version: info.version })
    await finish(server)
    expect(world.appClosed).toBe(1)
  })

  it('reports a sandbox whose probe fails as inactive', async () => {
    const server = startServer(fakeWorld({ sandbox: new Error('bwrap exploded') }))
    const info = (await server.request('initialize', INIT)) as ServerInfo
    expect(info.sandbox).toMatchObject({ active: false, backend: 'none' })
    expect(info.sandbox.reason).toContain('bwrap exploded')
    await finish(server)
  })

  it('passes a start-up failure through with its code and can be retried', async () => {
    const world = fakeWorld({ createErrors: [new HarnessError('config_invalid', 'bad yaml')] })
    const server = startServer(world)
    expect(await server.failure('initialize', INIT)).toEqual({
      code: 'config_invalid',
      message: 'bad yaml',
    })
    expect((await server.failure('status/get', {})).code).toBe('not_initialized')
    await server.request('initialize', INIT)
    await finish(server)
  })
})

describe('background commands', () => {
  const running = (): BackgroundCommandStatus[] => [
    {
      id: 'bg-1',
      sessionId: 's1',
      command: 'npm run dev',
      state: 'running',
      startedAt: '2026-01-01T00:00:00.000Z',
    },
  ]

  it('reports them in initialize and status/get', async () => {
    const server = startServer(fakeWorld({ background: running() }))
    expect(await server.request('initialize', INIT)).toMatchObject({
      background: [{ id: 'bg-1', state: 'running' }],
    })
    expect(await server.request('status/get', {})).toMatchObject({
      background: [{ id: 'bg-1', command: 'npm run dev' }],
    })
    await finish(server)
  })

  it('stops one for the user, notifies the change, and says when there was nothing to stop', async () => {
    const server = startServer(fakeWorld({ background: running() }))
    expect((await server.failure('background/stop', { id: 'bg-1' })).code).toBe('not_initialized')
    await server.request('initialize', INIT)
    expect((await server.failure('background/stop', {})).code).toBe('invalid_params')
    expect((await server.failure('background/stop', { id: 7 })).code).toBe('invalid_params')
    const changed = server.waitFor((line) => line.method === 'background/changed')
    expect(await server.request('background/stop', { id: 'bg-1' })).toEqual({
      stopped: true,
      background: [{ ...running()[0], state: 'stopped', stoppedBy: 'user' }],
    })
    expect((await changed).params).toMatchObject({
      background: [{ id: 'bg-1', state: 'stopped', stoppedBy: 'user' }],
    })
    expect(await server.request('background/stop', { id: 'bg-1' })).toMatchObject({
      stopped: false,
    })
    expect(await server.request('background/stop', { id: 'bg-9' })).toMatchObject({
      stopped: false,
    })
    await finish(server)
  })
})

describe('mcp/reconnect', () => {
  const down: McpServerStatus[] = [
    { name: 'files', state: 'failed', tools: ['mcp__files__search'], error: 'disconnected' },
    { name: 'tracker', state: 'failed', tools: [], error: 'spawn ENOENT' },
  ]

  it('reconnects the named server, or all of them, and answers with the status afterwards', async () => {
    const asked: Array<string | undefined> = []
    const world = fakeWorld({
      mcp: down,
      reconnectMcp: (server) => {
        asked.push(server)
        return down.map((entry) =>
          server === undefined || entry.name === server
            ? { name: entry.name, state: 'connected', tools: [`mcp__${entry.name}__search`] }
            : entry,
        )
      },
    })
    const server = startServer(world)
    await server.request('initialize', INIT)
    expect(await server.request('mcp/reconnect', { server: 'files' })).toMatchObject({
      mcp: [
        { name: 'files', state: 'connected', tools: ['mcp__files__search'] },
        { name: 'tracker', state: 'failed' },
      ],
      warnings: [],
    })
    expect(await server.request('mcp/reconnect', {})).toMatchObject({
      mcp: [{ state: 'connected' }, { state: 'connected' }],
    })
    expect(asked).toEqual(['files', undefined])
    expect(await server.request('status/get', {})).toMatchObject({
      mcp: [{ state: 'connected' }, { state: 'connected' }],
    })
    await finish(server)
  })

  it('refuses a server that is not configured, and a name that is not text', async () => {
    const asked: unknown[] = []
    const world = fakeWorld({
      mcp: down,
      reconnectMcp: (server) => {
        asked.push(server)
        return down
      },
    })
    const server = startServer(world)
    expect((await server.failure('mcp/reconnect', {})).code).toBe('not_initialized')
    await server.request('initialize', INIT)
    expect((await server.failure('mcp/reconnect', { server: 'nope' })).code).toBe('invalid_params')
    expect((await server.failure('mcp/reconnect', { server: 7 })).code).toBe('invalid_params')
    expect(asked).toEqual([])
    await finish(server)
  })
})

describe('bad input', () => {
  it('answers invalid_message and keeps serving', async () => {
    const server = startServer(fakeWorld())
    server.raw('this is not json\n')
    server.raw('[1,2]\n')
    server.raw('{"id":"x","method":"initialize"}\n')
    server.raw('{"id":7}\n')
    server.raw(Buffer.from([0x22, 0xff, 0xfe, 0x22, 0x0a]) as unknown as string)
    server.raw('\n\r\n')
    await server.waitFor((line) => line.id === 7)
    expect(server.lines).toHaveLength(5)
    for (const line of server.lines) {
      expect((line.error as { code: string }).code).toBe('invalid_message')
    }
    expect(server.lines.map((line) => line.id)).toEqual([null, null, null, 7, null])
    await server.request('initialize', INIT)
    await finish(server)
  })

  it('drops a line over the size limit without buffering it', async () => {
    const server = startServer(fakeWorld())
    const chunk = 'x'.repeat(1024 * 1024)
    for (let sent = 0; sent <= MAX_LINE_BYTES; sent += chunk.length) server.raw(chunk)
    server.raw('"}\n')
    const info = await server.request('initialize', INIT)
    expect(info).toMatchObject({ protocolVersion: 1 })
    expect(server.lines).toHaveLength(2)
    expect(server.lines[0]).toMatchObject({ id: null, error: { code: 'invalid_message' } })
    await finish(server)
  })

  it('rejects unknown methods and malformed params', async () => {
    const server = startServer(fakeWorld())
    await server.start()
    expect((await server.failure('no/such', {})).code).toBe('unknown_method')
    expect((await server.failure('turn/run', { input: 5 })).code).toBe('invalid_params')
    expect((await server.failure('turn/run', { input: '  ' })).code).toBe('invalid_params')
    expect((await server.failure('turn/run', 'text')).code).toBe('invalid_params')
    expect((await server.failure('session/list', { all: 'yes' })).code).toBe('invalid_params')
    expect((await server.failure('session/open', { id: 5 })).code).toBe('invalid_params')
    server.send({ method: 'some/notification' })
    expect(await server.request('turn/abort')).toEqual({})
    expect(server.stderr()).toContain('some/notification')
    await finish(server)
  })
})

describe('session/open', () => {
  it('creates a session and returns its events', async () => {
    const world = fakeWorld()
    const server = startServer(world)
    await server.request('initialize', INIT)
    expect((await server.failure('turn/run', { input: 'hi' })).code).toBe('no_session')
    expect((await server.failure('session/undo', {})).code).toBe('no_session')
    const opened = (await server.request('session/open', {})) as {
      session: SessionSummary
      events: SessionEvent[]
    }
    expect(opened.session).toMatchObject({ meta: { id: 'session-1', cwd: CWD }, title: '' })
    expect(opened.events.map((event) => event.seq)).toEqual([1])
    expect(opened.session.updatedAt).toBe(opened.events[0]?.ts)
    expect((await server.failure('session/open', {})).code).toBe('busy')
    expect(methodsOf(server.lines)).not.toContain('session/appended')
    await finish(server)
    expect(world.store.sessions[0]?.closed).toBe(true)
  })

  it('opens an existing session by id', async () => {
    const world = fakeWorld({ steps: [{ text: 'again' }] })
    const old = world.store.add({ id: 'old', cwd: CWD })
    await old.append({ type: 'message', message: { role: 'system', content: 'system' } })
    await old.append({
      type: 'message',
      message: { role: 'user', content: '\n  fix the bug\nmore' },
    })
    const server = startServer(world)
    await server.request('initialize', INIT)
    const opened = (await server.request('session/open', { id: 'old' })) as {
      session: SessionSummary
      events: SessionEvent[]
    }
    expect(opened.session.title).toBe('fix the bug')
    expect(opened.events).toHaveLength(2)
    await server.request('turn/run', { input: 'go on' })
    expect(appended(server.lines)[0]?.seq).toBe(3)
    await finish(server)
  })

  it('lists and opens a session saved under a symlinked spelling of the working directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wanli-serve-'))
    try {
      const real = join(root, 'real')
      const alias = join(root, 'alias')
      mkdirSync(real)
      symlinkSync(real, alias)
      const world = fakeWorld()
      world.store.add({ id: 'aliased', cwd: alias })
      world.store.add({ id: 'elsewhere', cwd: root })
      const server = startServer(world, [], real)
      await server.request('initialize', INIT)
      const listed = (await server.request('session/list', {})) as { sessions: SessionSummary[] }
      expect(listed.sessions.map((session) => session.meta.id)).toEqual(['aliased'])
      expect((await server.failure('session/open', { id: 'elsewhere' })).code).toBe(
        'invalid_params',
      )
      expect(await server.request('session/open', { id: 'aliased' })).toMatchObject({
        session: { meta: { id: 'aliased' } },
      })
      await finish(server)
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  it('fails with the store or lock error and leaves the process free to open another', async () => {
    const world = fakeWorld()
    const locked = world.store.add({ id: 'locked', cwd: CWD })
    locked.claimError = new HarnessError('session_locked', 'held by process 42')
    world.store.add({ id: 'elsewhere', cwd: '/workspace/other' })
    const server = startServer(world)
    await server.request('initialize', INIT)
    expect((await server.failure('session/open', { id: 'missing' })).code).toBe('session_not_found')
    expect(await server.failure('session/open', { id: 'locked' })).toEqual({
      code: 'session_locked',
      message: 'held by process 42',
    })
    expect(locked.closed).toBe(true)
    expect((await server.failure('session/open', { id: 'elsewhere' })).code).toBe('invalid_params')
    await server.request('session/open', {})
    await finish(server)
  })
})

describe('session/list', () => {
  it('lists the sessions of the directory, newest first, with titles and without subagents', async () => {
    const world = fakeWorld()
    const first = world.store.add({ id: 'first', cwd: CWD })
    await first.append({ type: 'message', message: { role: 'system', content: 'system' } })
    await first.append({
      type: 'message',
      message: { role: 'user', content: `${'长'.repeat(100)}\nsecond line` },
    })
    world.store.add({ id: 'child', cwd: CWD, kind: 'subagent', parentId: 'first' })
    world.store.add({ id: 'other-dir', cwd: '/workspace/other' })
    world.store.add({ id: 'broken', cwd: CWD })
    world.store.broken.add('broken')
    const empty = world.store.add({ id: 'empty', cwd: CWD })
    const server = startServer(world)
    await server.request('initialize', INIT)

    const { sessions } = (await server.request('session/list', {})) as {
      sessions: SessionSummary[]
    }
    expect(sessions.map((session) => session.meta.id)).toEqual(['empty', 'first'])
    expect(sessions[0]).toMatchObject({ title: '', updatedAt: empty.meta.createdAt })
    expect(sessions[1]?.title).toBe('长'.repeat(80))
    expect(sessions[1]?.updatedAt).toBe(first.events()[1]?.ts)

    const all = (await server.request('session/list', { all: true })) as {
      sessions: SessionSummary[]
    }
    expect(all.sessions.map((session) => session.meta.id)).toEqual(['empty', 'other-dir', 'first'])

    const status = (await server.request('status/get', {})) as { warnings: string[] }
    expect(status.warnings).toHaveLength(1)
    expect(status.warnings[0]).toContain('broken')
    await finish(server)
  })

  it('includes the open session as it is now', async () => {
    const world = fakeWorld({ steps: [{ text: 'hello' }] })
    const server = startServer(world)
    await server.start()
    await server.request('turn/run', { input: 'say hello\nplease' })
    const { sessions } = (await server.request('session/list', {})) as {
      sessions: SessionSummary[]
    }
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.title).toBe('say hello')
    expect(world.store.opened).toHaveLength(0)
    await finish(server)
  })
})

describe('turn/run', () => {
  it('asks the interface for approval and runs the tool when allowed', async () => {
    const world = fakeWorld({ steps: [{ toolCalls: [writeCall] }, { text: 'done' }] })
    const server = startServer(world)
    await server.start()
    const before = server.lines.length
    const turn = server.request('turn/run', { input: 'write it' })
    const ask = await server.waitFor(isAsk)
    expect(ask.params).toMatchObject({
      request: { kind: 'write', tool: 'write', path: '/workspace/project/a.txt' },
      verdict: { decision: 'ask' },
    })
    expect(world.executed).toEqual([])
    server.send({ id: ask.id, result: { decision: 'allow', remember: 'session', extra: 1 } })
    const result = (await turn) as TurnResult
    expect(result).toMatchObject({ reason: 'done', text: 'done', steps: 2 })
    expect(world.executed).toEqual(['write /workspace/project/a.txt'])
    expect(world.remembered).toMatchObject([{ decision: 'allow', scope: 'session' }])

    const lines = server.lines.slice(before)
    expect(lines.at(-1)).toMatchObject({ result: { reason: 'done' } })
    const events = lines
      .filter((line) => line.method === 'turn/event')
      .map((line) => (line.params as { event: { type: string } }).event.type)
    expect(events).toEqual([
      'assistant_message',
      'tool_start',
      'permission',
      'tool_end',
      'text_delta',
      'assistant_message',
      'turn_end',
    ])
    const permission = appended(lines).find((event) => event.type === 'permission')
    expect(permission).toMatchObject({ answer: { decision: 'allow', remember: 'session' } })
    expect(permission).not.toHaveProperty('answer.extra')
  })

  it('says which call a request of a subagent comes from', async () => {
    const world = fakeWorld({ steps: [{ toolCalls: [writeCall] }, { text: 'done' }] })
    const server = startServer(world)
    await server.start()
    const turn = server.request('turn/run', { input: 'write it' })
    const first = await server.waitFor(isAsk)
    expect(first.params).not.toHaveProperty('origin')

    const request = { kind: 'read', tool: 'read', path: '/elsewhere/b.txt' } as const
    const nested = world.appOptions[0]!.approver.ask(
      request,
      { decision: 'ask', reason: 'outside the project' },
      new AbortController().signal,
      { toolCallId: 'task-2' },
    )
    const second = await server.waitFor((line) => isAsk(line) && line.id !== first.id)
    expect(second.params).toMatchObject({ request, origin: { toolCallId: 'task-2' } })
    server.send({ id: second.id, result: { decision: 'deny' } })
    expect(await nested).toEqual({ decision: 'deny' })
    server.send({ id: first.id, result: { decision: 'allow' } })
    await turn
    await finish(server)
  })

  it('sends every appended event exactly once, in seq order, before the response', async () => {
    const world = fakeWorld({ steps: [{ toolCalls: [writeCall] }, { text: 'done' }] })
    const server = startServer(world)
    await server.start()
    const turn = server.request('turn/run', { input: 'write it' })
    const ask = await server.waitFor(isAsk)
    // The user message is already logged when the question arrives.
    expect(appended(server.lines).map((event) => event.seq)).toContain(2)
    server.send({ id: ask.id, result: { decision: 'allow' } })
    await turn
    const session = world.store.sessions[0]
    const seqs = appended(server.lines).map((event) => event.seq)
    expect(seqs).toEqual(
      session
        ?.events()
        .slice(1)
        .map((event) => event.seq),
    )
    expect(appended(server.lines)).toEqual(JSON.parse(JSON.stringify(session?.events().slice(1))))
    const last = server.lines.at(-1)
    expect(last).toMatchObject({ result: { reason: 'done' } })
    await finish(server)
  })

  it('treats an error response, a malformed answer and a denial as denials', async () => {
    const answers: unknown[] = [
      { error: { code: 'x', message: 'closed' } },
      { result: { decision: 'yes' } },
      { result: { decision: 'allow', remember: 'forever' } },
      { result: 'allow' },
      { result: { decision: 'deny', feedback: 'use another file' } },
    ]
    for (const answer of answers) {
      const world = fakeWorld({ steps: [{ toolCalls: [writeCall] }, { text: 'ok' }] })
      const server = startServer(world)
      await server.start()
      const turn = server.request('turn/run', { input: 'write it' })
      const ask = await server.waitFor(isAsk)
      server.send({ id: 999, result: { decision: 'allow' } })
      server.send({ id: ask.id, ...(answer as object) })
      expect(await turn).toMatchObject({ reason: 'done' })
      expect(world.executed).toEqual([])
      const tool = world.store.sessions[0]
        ?.events()
        .find((event) => event.type === 'message' && event.message.role === 'tool')
      expect(tool).toMatchObject({ message: { isError: true } })
      await finish(server)
    }
  })

  it('refuses a second turn, undo, compaction and fork while one runs', async () => {
    const server = startServer(fakeWorld({ steps: [hang] }))
    await server.start()
    const turn = server.request('turn/run', { input: 'first' })
    await server.waitFor((line) => line.method === 'session/appended')
    expect((await server.failure('turn/run', { input: 'second' })).code).toBe('busy')
    expect((await server.failure('session/undo', {})).code).toBe('busy')
    expect((await server.failure('session/compact', {})).code).toBe('busy')
    expect((await server.failure('session/fork', {})).code).toBe('busy')
    expect(await server.request('status/get', {})).toMatchObject({ sandbox: { active: true } })
    await server.request('turn/abort', {})
    expect(await turn).toMatchObject({ reason: 'aborted' })
    await finish(server)
  })

  it('answers with the error code when the turn fails, after the events it logged', async () => {
    const world = fakeWorld({ steps: [{ error: new HarnessError('provider_error', 'HTTP 500') }] })
    const server = startServer(world)
    await server.start()
    expect(await server.failure('turn/run', { input: 'hi' })).toEqual({
      code: 'provider_error',
      message: 'HTTP 500',
    })
    expect(methodsOf(server.lines).slice(-2)).toEqual(['session/appended', 'response:3'])
    await finish(server)
  })
})

describe('ask_user', () => {
  const QUESTIONS = { questions: true }
  const isQuestion = (line: Line): boolean => line.method === 'question/ask'
  const askCall = call('q1', 'ask_user', { question: 'Which db?', options: ['pg', 'sqlite'] })
  const toolMessage = (world: ReturnType<typeof fakeWorld>) =>
    world.store.sessions[0]
      ?.events()
      .find((event) => event.type === 'message' && event.message.role === 'tool')

  it('puts the question to an interface that answers questions and logs the answer', async () => {
    const world = fakeWorld({ steps: [{ toolCalls: [askCall] }, { text: 'done' }] })
    const server = startServer(world)
    await server.start(QUESTIONS)
    const turn = server.request('turn/run', { input: 'go' })
    const ask = await server.waitFor(isQuestion)
    expect(ask.params).toEqual({
      question: 'Which db?',
      options: ['pg', 'sqlite'],
      toolCallId: 'q1',
    })
    server.send({ id: ask.id, result: { answer: 'sqlite' } })
    expect(await turn).toMatchObject({ reason: 'done' })
    expect(toolMessage(world)).toMatchObject({
      message: { toolCallId: 'q1', content: 'The user answered: sqlite' },
    })
    expect(appended(server.lines)).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({ content: 'The user answered: sqlite' }),
      }),
    )
    // No approval was asked for or recorded: a question is not a permission.
    expect(server.lines.some(isAsk)).toBe(false)
    expect(world.remembered).toEqual([])
    await finish(server)
  })

  it('tells the model nobody can be asked when the interface did not say it answers questions', async () => {
    for (const capabilities of [undefined, {}, { questions: 'yes' }] as never[]) {
      const world = fakeWorld({ steps: [{ toolCalls: [askCall] }, { text: 'done' }] })
      const server = startServer(world)
      await server.start(capabilities)
      expect(await server.request('turn/run', { input: 'go' })).toMatchObject({ reason: 'done' })
      expect(server.lines.some(isQuestion)).toBe(false)
      const tool = toolMessage(world)
      expect(tool).toMatchObject({ message: { isError: true } })
      expect(JSON.stringify(tool)).toContain('Do not ask again')
      await finish(server)
    }
  })

  it('treats a refusal, an error response and a malformed answer as declined', async () => {
    const answers: unknown[] = [
      { result: { declined: true } },
      { error: { code: 'x', message: 'closed' } },
      { result: { answer: '' } },
      { result: { answer: 7 } },
      { result: 'sqlite' },
      { result: { decision: 'allow' } },
    ]
    for (const answer of answers) {
      const world = fakeWorld({ steps: [{ toolCalls: [askCall] }, { text: 'ok' }] })
      const server = startServer(world)
      await server.start(QUESTIONS)
      const turn = server.request('turn/run', { input: 'go' })
      const ask = await server.waitFor(isQuestion)
      server.send({ id: ask.id, ...(answer as object) })
      expect(await turn).toMatchObject({ reason: 'done' })
      const tool = toolMessage(world)
      expect(tool).toMatchObject({ message: { isError: true } })
      expect(JSON.stringify(tool)).toContain('declined to answer')
      await finish(server)
    }
  })

  it('an answer to a question never answers an approval, nor the other way round', async () => {
    const world = fakeWorld({ steps: [{ toolCalls: [writeCall] }, { text: 'ok' }] })
    const server = startServer(world)
    await server.start(QUESTIONS)
    const turn = server.request('turn/run', { input: 'write it' })
    const ask = await server.waitFor(isAsk)
    server.send({ id: ask.id, result: { answer: 'allow' } })
    expect(await turn).toMatchObject({ reason: 'done' })
    expect(world.executed).toEqual([])
    await finish(server)
  })

  it('turn/abort withdraws the question', async () => {
    const world = fakeWorld({ steps: [{ toolCalls: [askCall] }] })
    const server = startServer(world)
    await server.start(QUESTIONS)
    const turn = server.request('turn/run', { input: 'go' })
    const ask = await server.waitFor(isQuestion)
    expect(await server.request('turn/abort', {})).toEqual({})
    expect(await turn).toMatchObject({ reason: 'aborted' })
    expect(server.lines.find((line) => line.method === 'question/cancelled')).toMatchObject({
      params: { id: ask.id },
    })
    server.send({ id: ask.id, result: { answer: 'late' } })
    expect(await server.request('turn/abort', {})).toEqual({})
    expect(JSON.stringify(world.store.sessions[0]?.events())).not.toContain('late')
    await finish(server)
  })

  it('a disconnect while a question waits ends the server without hanging', async () => {
    const world = fakeWorld({ steps: [{ toolCalls: [askCall] }, { text: 'ok' }] })
    const server = startServer(world)
    await server.start(QUESTIONS)
    void server.request('turn/run', { input: 'go' }).catch(() => {})
    await server.waitFor(isQuestion)
    expect(await finish(server)).toBe(0)
  })
})

describe('turn/abort', () => {
  it('cancels a pending approval and ends the turn as aborted', async () => {
    const world = fakeWorld({ steps: [{ toolCalls: [writeCall] }] })
    const server = startServer(world)
    await server.start()
    const turn = server.request('turn/run', { input: 'write it' })
    const ask = await server.waitFor(isAsk)
    expect(await server.request('turn/abort', {})).toEqual({})
    expect(await turn).toMatchObject({ reason: 'aborted' })
    expect(server.lines.find((line) => line.method === 'approval/cancelled')).toMatchObject({
      params: { id: ask.id },
    })
    server.send({ id: ask.id, result: { decision: 'allow' } })
    expect(await server.request('turn/abort', {})).toEqual({})
    expect(world.executed).toEqual([])
    expect(server.stderr()).toContain('not waiting')
    await finish(server)
  })
})

describe('session/undo and session/compact', () => {
  it('reports null without a checkpoint, and the restored files with one', async () => {
    let files: string[] | undefined
    const world = fakeWorld({
      undo: async (session) => {
        if (files === undefined) return undefined
        await session.append({ type: 'restore', checkpointSeq: 1, files })
        return { files }
      },
    })
    const server = startServer(world)
    await server.start()
    expect(await server.request('session/undo', {})).toEqual({ files: null })
    files = ['a.txt']
    expect(await server.request('session/undo', {})).toEqual({ files: ['a.txt'] })
    expect(methodsOf(server.lines).slice(-2)).toEqual(['session/appended', 'response:4'])
    expect(appended(server.lines)).toMatchObject([{ type: 'restore', seq: 2 }])
    await finish(server)
  })

  it('compacts and sends the compaction event before the response', async () => {
    const world = fakeWorld({
      compact: async (session) => {
        await session.append({
          type: 'compaction',
          summary: 'short',
          firstKeptSeq: 1,
          tokensBefore: 9,
        })
        return true
      },
    })
    const server = startServer(world)
    await server.start()
    expect(await server.request('session/compact', {})).toEqual({ compacted: true })
    expect(appended(server.lines)).toMatchObject([{ type: 'compaction' }])
    await finish(server)
  })

  it('passes an undo failure through', async () => {
    const world = fakeWorld({
      undo: async () => {
        throw new HarnessError('checkpoint_failed', 'would overwrite b.txt')
      },
    })
    const server = startServer(world)
    await server.start()
    expect((await server.failure('session/undo', {})).code).toBe('checkpoint_failed')
    await finish(server)
  })
})

describe('shutdown', () => {
  it('denies a pending approval, aborts the turn and closes everything when stdin ends', async () => {
    const world = fakeWorld({ steps: [{ toolCalls: [writeCall] }] })
    const server = startServer(world)
    await server.start()
    void server.request('turn/run', { input: 'write it' }).catch(() => undefined)
    await server.waitFor(isAsk)
    expect(await finish(server)).toBe(0)
    expect(world.executed).toEqual([])
    expect(world.store.sessions[0]?.closed).toBe(true)
    expect(world.appClosed).toBe(1)
    expect(server.lines.at(-1)).toMatchObject({ result: { reason: 'aborted' } })
    const events = world.store.sessions[0]?.events() ?? []
    expect(appended(server.lines).map((event) => event.seq)).toEqual(
      events.slice(1).map((event) => event.seq),
    )
  })

  it('aborts a hanging model request on SIGTERM and exits with 143', async () => {
    const world = fakeWorld({ steps: [hang] })
    const server = startServer(world)
    await server.start()
    void server.request('turn/run', { input: 'think' }).catch(() => undefined)
    await server.waitFor((line) => line.method === 'session/appended')
    server.signal('SIGTERM')
    expect(await server.exit).toBe(143)
    expect(world.store.sessions[0]?.closed).toBe(true)
    expect(world.appClosed).toBe(1)
  })

  it('stops the background commands as soon as it is told to shut down', async () => {
    const background: BackgroundCommandStatus[] = [
      {
        id: 'bg-1',
        sessionId: 's1',
        command: 'npm run dev',
        state: 'running',
        startedAt: '2026-01-01T00:00:00.000Z',
      },
    ]
    const world = fakeWorld({ steps: [hang], background })
    const server = startServer(world)
    await server.start()
    void server.request('turn/run', { input: 'think' }).catch(() => undefined)
    await server.waitFor((line) => line.method === 'session/appended')
    server.signal('SIGTERM')
    expect(background[0]?.state).toBe('stopped')
    expect(await server.exit).toBe(143)
  })

  it('exits with 130 on SIGINT and ignores input that arrives afterwards', async () => {
    const world = fakeWorld()
    const server = startServer(world)
    await server.start()
    const before = server.lines.length
    server.signal('SIGINT')
    server.send({ id: 50, method: 'status/get' })
    expect(await server.exit).toBe(130)
    expect(server.lines).toHaveLength(before)
  })

  it('handles a last request without a newline, then exits cleanly without an App', async () => {
    const server = startServer(fakeWorld())
    server.raw('{"id":1,"method":"status/get"}')
    expect(await finish(server)).toBe(0)
    expect(server.lines).toMatchObject([{ id: 1, error: { code: 'not_initialized' } }])
  })

  it('still exits when closing the App fails', async () => {
    const server = startServer(fakeWorld({ closeError: new Error('mcp stuck') }))
    await server.start()
    expect(await finish(server)).toBe(0)
    expect(server.stderr()).toContain('mcp stuck')
  })
})

describe('command line', () => {
  it('rejects bad arguments with exit code 2 and writes nothing to stdout', async () => {
    for (const argv of [['--mode', 'root'], ['--sandbox'], ['--nope'], ['extra'], ['--model=']]) {
      const world = fakeWorld()
      const server = startServer(world, argv)
      expect(await server.exit).toBe(2)
      expect(server.stdout()).toBe('')
      expect(server.stderr()).toContain('wanli serve --help')
      expect(world.appOptions).toHaveLength(0)
    }
  })

  it('prints help to stderr only', async () => {
    const server = startServer(fakeWorld(), ['--help'])
    expect(await server.exit).toBe(0)
    expect(server.stdout()).toBe('')
    expect(server.stderr()).toContain('Usage: wanli serve')
  })
})
