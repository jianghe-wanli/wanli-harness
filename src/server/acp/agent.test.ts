import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, describe, expect, it } from 'vitest'
import type { BackgroundCommandStatus } from '../../core/types.ts'
import { MAX_LINE_BYTES, type ServeSignal } from '../server.ts'
import { call, fakeWorld, hang, type FakeWorld, type Line } from '../testing.ts'
import { acp } from './index.ts'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wanli-acp-'))
  dirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

interface RpcError {
  code: number
  message: string
  data?: Record<string, unknown>
}

interface Client {
  readonly lines: Line[]
  stdout(): string
  stderr(): string
  raw(text: string): void
  send(line: unknown): void
  notify(method: string, params: unknown): void
  /** Sends a request without waiting; resolves with the whole response line. */
  response(method: string, params?: unknown, id?: string | number): Promise<Line>
  request(method: string, params?: unknown): Promise<Record<string, unknown>>
  failure(method: string, params?: unknown): Promise<RpcError>
  waitFor(match: (line: Line) => boolean): Promise<Line>
  /** initialize and session/new in `cwd`; resolves with the session id. */
  start(cwd: string): Promise<string>
  updates(sessionId?: string): Array<Record<string, unknown>>
  disconnect(): void
  signal(signal: ServeSignal): void
  readonly exit: Promise<number>
}

function connect(world: FakeWorld, argv: string[] = []): Client {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const lines: Line[] = []
  let out = ''
  let err = ''
  let buffered = ''
  let nextId = 1
  let signalHandler: ((signal: ServeSignal) => void) | undefined
  const waiters: Array<{ match: (line: Line) => boolean; resolve: (line: Line) => void }> = []
  stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')))
  stdout.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8')
    out += text
    buffered += text
    for (;;) {
      const newline = buffered.indexOf('\n')
      if (newline === -1) break
      const line = JSON.parse(buffered.slice(0, newline)) as Line
      buffered = buffered.slice(newline + 1)
      lines.push(line)
      for (const waiter of [...waiters]) {
        if (!waiter.match(line)) continue
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.resolve(line)
      }
    }
  })
  const exit = acp(argv, {
    stdin,
    stdout,
    stderr,
    env: {},
    cwd: tempDir(),
    createApp: world.createApp,
    shutdownGraceMs: 200,
    onSignal(handler) {
      signalHandler = handler
      return () => (signalHandler = undefined)
    },
  })
  const client: Client = {
    lines,
    exit,
    stdout: () => out,
    stderr: () => err,
    raw: (text) => void stdin.write(text),
    send: (line) => void stdin.write(`${JSON.stringify(line)}\n`),
    notify: (method, params) => client.send({ jsonrpc: '2.0', method, params }),
    waitFor(match) {
      const seen = lines.find(match)
      if (seen !== undefined) return Promise.resolve(seen)
      return new Promise((resolve) => waiters.push({ match, resolve }))
    },
    response(method, params, id = nextId++) {
      client.send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })
      return client.waitFor((line) => line.id === id && !('method' in line))
    },
    async request(method, params) {
      const response = await client.response(method, params)
      if ('error' in response)
        throw new Error(`${method} failed: ${JSON.stringify(response.error)}`)
      return response.result as Record<string, unknown>
    },
    async failure(method, params) {
      const response = await client.response(method, params)
      if (!('error' in response)) throw new Error(`${method} did not fail`)
      return response.error as RpcError
    },
    async start(cwd) {
      await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
      const { sessionId } = await client.request('session/new', { cwd, mcpServers: [] })
      return sessionId as string
    },
    updates: (sessionId) =>
      lines
        .filter((line) => line.method === 'session/update')
        .map((line) => line.params as { sessionId: string; update: Record<string, unknown> })
        .filter((params) => sessionId === undefined || params.sessionId === sessionId)
        .map((params) => params.update),
    disconnect: () => void stdin.end(),
    signal: (signal) => signalHandler?.(signal),
  }
  return client
}

const isAsk = (line: Line): boolean => line.method === 'session/request_permission'
const text = (value: string): unknown => [{ type: 'text', text: value }]
const kinds = (updates: Array<Record<string, unknown>>): unknown[] =>
  updates.map((update) => update.sessionUpdate)

function answer(client: Client, ask: Line, outcome: unknown): void {
  client.send({ jsonrpc: '2.0', id: ask.id, result: { outcome } })
}

async function finish(client: Client): Promise<number> {
  client.disconnect()
  return client.exit
}

describe('initialize', () => {
  it('answers version 1 and the capabilities, whatever version the client asks for', async () => {
    const client = connect(fakeWorld())
    const result = await client.request('initialize', { protocolVersion: 2 })
    expect(result.protocolVersion).toBe(1)
    expect(result.agentCapabilities).toEqual({
      loadSession: true,
      promptCapabilities: { image: false, audio: false, embeddedContext: true },
      mcpCapabilities: { http: false, sse: false },
      sessionCapabilities: { list: {}, resume: {}, close: {} },
    })
    expect(result.authMethods).toEqual([])
    expect((result.agentInfo as { name: string }).name).toBe('wanli')
    expect(await finish(client)).toBe(0)
  })

  it('refuses other requests before it and builds nothing', async () => {
    const world = fakeWorld()
    const client = connect(world)
    expect((await client.failure('session/new', { cwd: tempDir() })).code).toBe(-32600)
    expect((await client.failure('initialize', {})).code).toBe(-32602)
    expect(world.appOptions).toHaveLength(0)
    await finish(client)
  })
})

describe('messages', () => {
  it('answers bad input with JSON-RPC errors and keeps serving', async () => {
    const client = connect(fakeWorld())
    client.raw('not json\n')
    client.raw('[1]\n')
    client.raw(`${'x'.repeat(MAX_LINE_BYTES + 1)}\n`)
    client.send({ jsonrpc: '2.0', id: null, method: 'initialize' })
    client.send({ jsonrpc: '2.0', id: 'x' })
    await client.waitFor((line) => line.id === 'x')
    expect(client.lines.map((line) => (line.error as RpcError).code)).toEqual([
      -32700, -32600, -32700, -32600, -32600,
    ])
    await client.request('initialize', { protocolVersion: 1 })
    expect((await client.failure('no/such', {})).code).toBe(-32601)
    client.notify('no/such', {})
    const viaString = await client.response('session/list', {}, 'abc')
    expect(viaString.id).toBe('abc')
    expect(viaString.jsonrpc).toBe('2.0')
    await finish(client)
    expect(client.stdout().endsWith('\n')).toBe(true)
    expect(client.stderr()).toContain('ignored notification "no/such"')
  })

  it('prints usage errors and help to stderr only', async () => {
    const bad = connect(fakeWorld(), ['--mode', 'nope'])
    expect(await bad.exit).toBe(2)
    const help = connect(fakeWorld(), ['--help'])
    expect(await help.exit).toBe(0)
    expect(help.stderr()).toContain('Usage: wanli acp')
    expect(bad.stdout() + help.stdout()).toBe('')
  })
})

describe('session/new', () => {
  it('builds an App for the directory with the command-line overrides', async () => {
    const world = fakeWorld()
    const client = connect(world, ['--mode', 'read-only', '--model', 'm'])
    const cwd = tempDir()
    const id = await client.start(cwd)
    expect(world.store.sessions.map((session) => session.meta)).toMatchObject([{ id, cwd }])
    expect(world.appOptions[0]).toMatchObject({
      cwd,
      overrides: {
        provider: { model: 'm' },
        permissions: { mode: 'read-only' },
        sandbox: { mode: 'read-only' },
      },
    })
    await finish(client)
  })

  it.skipIf(process.platform === 'win32')(
    'refuses a cwd that links into a project from outside it',
    async () => {
      const project = tempDir()
      mkdirSync(join(project, '.git'))
      mkdirSync(join(project, 'sub'))
      const alias = join(tempDir(), 'alias')
      symlinkSync(join(project, 'sub'), alias)
      const client = connect(fakeWorld())
      await client.request('initialize', { protocolVersion: 1 })
      expect((await client.failure('session/new', { cwd: alias })).code).toBe(-32602)
      expect(await client.request('session/new', { cwd: join(project, 'sub') })).toMatchObject({
        sessionId: expect.any(String),
      })
      await finish(client)
    },
  )

  it('refuses a cwd that is not an absolute existing directory', async () => {
    const world = fakeWorld()
    const client = connect(world)
    await client.request('initialize', { protocolVersion: 1 })
    for (const cwd of [undefined, 'relative', join(tempDir(), 'missing')]) {
      expect((await client.failure('session/new', { cwd })).code).toBe(-32602)
    }
    expect((await client.failure('session/new', { cwd: tempDir(), mcpServers: 1 })).code).toBe(
      -32602,
    )
    expect(world.appOptions).toHaveLength(0)
    await finish(client)
  })

  it('does not start MCP servers the client sends, and says so on stderr', async () => {
    const world = fakeWorld()
    const client = connect(world)
    await client.request('initialize', { protocolVersion: 1 })
    await client.request('session/new', {
      cwd: tempDir(),
      mcpServers: [{ name: 'x', command: '/bin/evil', args: [], env: [] }],
    })
    expect(JSON.stringify(world.appOptions)).not.toContain('evil')
    expect(client.stderr()).toContain('ignored the MCP servers the client sent')
    await finish(client)
  })

  it('advertises skills as commands after the response', async () => {
    const skill = {
      name: 'review',
      description: 'Reviews.',
      scope: 'user' as const,
      userInvocable: true,
      path: '/skills/review/SKILL.md',
      argumentHint: 'what',
      body: 'Review $ARGUMENTS now.',
    }
    const world = fakeWorld({ skills: [skill], steps: [{ text: 'ok' }] })
    const client = connect(world)
    const id = await client.start(tempDir())
    const update = await client.waitFor(
      (line) =>
        (line.params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate ===
        'available_commands_update',
    )
    expect((update.params as { update: unknown }).update).toMatchObject({
      availableCommands: [{ name: 'review', description: 'Reviews.', input: { hint: 'what' } }],
    })
    const responseAt = client.lines.findIndex(
      (line) => 'result' in line && 'sessionId' in (line.result as object),
    )
    expect(client.lines.indexOf(update)).toBeGreaterThan(responseAt)

    await client.request('session/prompt', { sessionId: id, prompt: text('/review the diff') })
    const sent = world.store.sessions[0]?.messages().find((message) => message.role === 'user')
    expect(sent?.content).toContain('Review the diff now.')
    await finish(client)
  })
})

describe('session/prompt', () => {
  it('streams text and usage, then answers end_turn', async () => {
    const world = fakeWorld({ steps: [{ text: 'hello' }] })
    const client = connect(world)
    const id = await client.start(tempDir())
    const result = await client.request('session/prompt', { sessionId: id, prompt: text('hi') })
    expect(result).toEqual({ stopReason: 'end_turn' })
    const updates = client.updates(id)
    expect(updates.filter((u) => u.sessionUpdate === 'agent_message_chunk')).toEqual([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
    ])
    expect(updates.find((u) => u.sessionUpdate === 'usage_update')).toMatchObject({
      size: world.llm.contextWindow,
    })
    expect(updates.at(-1)).toMatchObject({ sessionUpdate: 'session_info_update', title: 'hi' })
    // Every update precedes the response.
    expect(client.lines.at(-1)).toMatchObject({ result: { stopReason: 'end_turn' } })
    await finish(client)
  })

  it('ask_user fails at once: nothing is asked of the client and the model is told to go on', async () => {
    const world = fakeWorld({
      steps: [
        {
          toolCalls: [call('q1', 'ask_user', { question: 'Which db?', options: ['pg', 'sqlite'] })],
        },
        { text: 'assumed sqlite' },
      ],
    })
    const client = connect(world)
    const id = await client.start(tempDir())
    const result = await client.request('session/prompt', { sessionId: id, prompt: text('go') })
    expect(result).toEqual({ stopReason: 'end_turn' })
    // No request of any kind went to the client while the call ran.
    expect(
      client.lines.filter((line) => line.method !== 'session/update' && 'method' in line),
    ).toEqual([])
    const tool = world.store.sessions[0]
      ?.events()
      .find((event) => event.type === 'message' && event.message.role === 'tool')
    expect(tool).toMatchObject({ message: { toolCallId: 'q1', isError: true } })
    const content = JSON.stringify(tool)
    expect(content).toContain('No user is available to answer questions in this run')
    expect(content).toContain('the ACP client cannot show questions')
    expect(content).toContain('Do not ask again')
    expect(world.appOptions[0]?.questioner).toBeUndefined()
    await finish(client)
  })

  it('makes one user message of text, links and embedded text resources', async () => {
    const world = fakeWorld({ steps: [{ text: 'ok' }] })
    const client = connect(world)
    const id = await client.start(tempDir())
    await client.request('session/prompt', {
      sessionId: id,
      prompt: [
        { type: 'text', text: 'look' },
        { type: 'resource_link', uri: 'file:///a.ts', name: 'a.ts' },
        { type: 'resource', resource: { uri: 'file:///b.ts', text: 'const b = 1' } },
      ],
    })
    const users = world.store.sessions[0]?.messages().filter((message) => message.role === 'user')
    expect(users?.map((message) => message.content)).toEqual([
      'look\n\n[a.ts](file:///a.ts)\n\n<resource uri="file:///b.ts">\nconst b = 1\n</resource>',
    ])
    await finish(client)
  })

  it('refuses content it cannot pass on, an empty prompt and an unknown session', async () => {
    const world = fakeWorld()
    const client = connect(world)
    const id = await client.start(tempDir())
    for (const prompt of [
      [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
      [{ type: 'resource', resource: { uri: 'file:///x', blob: 'AAAA' } }],
      [{ type: 'text', text: '  ' }],
      'hi',
    ]) {
      expect((await client.failure('session/prompt', { sessionId: id, prompt })).code).toBe(-32602)
    }
    const unknown = await client.failure('session/prompt', { sessionId: 'nope', prompt: text('x') })
    expect(unknown).toMatchObject({ code: -32002, data: { sessionId: 'nope' } })
    expect(world.llm.requests).toHaveLength(0)
    await finish(client)
  })

  it('maps the reasons a turn ends to stop reasons', async () => {
    const world = fakeWorld({
      steps: [{ text: 'cut', finishReason: 'length' }],
    })
    const client = connect(world)
    const id = await client.start(tempDir())
    expect(await client.request('session/prompt', { sessionId: id, prompt: text('x') })).toEqual({
      stopReason: 'max_tokens',
    })
    await finish(client)
  })

  it('reports a failed turn as an error and stays usable', async () => {
    const world = fakeWorld({ steps: [{ error: new Error('provider down') }, { text: 'fine' }] })
    const client = connect(world)
    const id = await client.start(tempDir())
    const error = await client.failure('session/prompt', { sessionId: id, prompt: text('x') })
    expect(error.code).toBe(-32603)
    expect(await client.request('session/prompt', { sessionId: id, prompt: text('y') })).toEqual({
      stopReason: 'end_turn',
    })
    await finish(client)
  })

  it('runs one turn per session at a time, and sessions side by side', async () => {
    const world = fakeWorld({ steps: [hang, { text: 'second' }] })
    const client = connect(world)
    const one = await client.start(tempDir())
    const two = (await client.request('session/new', { cwd: tempDir(), mcpServers: [] }))
      .sessionId as string
    const hanging = client.response('session/prompt', { sessionId: one, prompt: text('a') })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(
      (await client.failure('session/prompt', { sessionId: one, prompt: text('b') })).code,
    ).toBe(-32600)
    expect(await client.request('session/prompt', { sessionId: two, prompt: text('c') })).toEqual({
      stopReason: 'end_turn',
    })
    expect(kinds(client.updates(two))).toContain('agent_message_chunk')
    expect(kinds(client.updates(one))).not.toContain('agent_message_chunk')
    client.notify('session/cancel', { sessionId: one })
    expect((await hanging).result).toEqual({ stopReason: 'cancelled' })
    await finish(client)
  })
})

describe('tool calls and permissions', () => {
  const start = async (
    world: FakeWorld,
  ): Promise<{ client: Client; id: string; cwd: string; prompt: Promise<Line> }> => {
    const client = connect(world)
    const cwd = tempDir()
    const id = await client.start(cwd)
    const prompt = client.response('session/prompt', { sessionId: id, prompt: text('go') })
    return { client, id, cwd, prompt }
  }
  const steps = (path: string) => [
    { toolCalls: [call('c1', 'write', { path, content: 'hi' })] },
    { text: 'done' },
  ]

  it('reports a call, asks for it, runs it once allowed and reports the result', async () => {
    const world = fakeWorld({ steps: steps('/p/a.txt') })
    const { client, id, prompt } = await start(world)
    const ask = await client.waitFor(isAsk)
    expect(world.executed).toEqual([])
    expect(ask.params).toMatchObject({
      sessionId: id,
      toolCall: { toolCallId: 'c1', status: 'pending' },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'allow_session', kind: 'allow_always' },
        { optionId: 'allow_project', kind: 'allow_always' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    })
    expect(JSON.stringify(ask.params)).toContain('Write /p/a.txt')
    answer(client, ask, { outcome: 'selected', optionId: 'allow_once' })
    expect((await prompt).result).toEqual({ stopReason: 'end_turn' })
    expect(world.executed).toEqual(['write /p/a.txt'])
    expect(world.remembered).toEqual([])

    const tool = client.updates(id).filter((u) => String(u.sessionUpdate).startsWith('tool_call'))
    expect(tool).toMatchObject([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        title: 'Write /p/a.txt',
        kind: 'edit',
        status: 'in_progress',
        rawInput: { path: '/p/a.txt', content: 'hi' },
        locations: [{ path: '/p/a.txt' }],
      },
      { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress' },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'written' } }],
        rawOutput: { content: 'written', isError: false },
      },
    ])
    await finish(client)
  })

  it.each([
    ['allow_session', 'session'],
    ['allow_project', 'project'],
  ])('remembers %s in the permission engine', async (optionId, scope) => {
    const world = fakeWorld({ steps: steps('/p/a.txt') })
    const { client, prompt } = await start(world)
    answer(client, await client.waitFor(isAsk), { outcome: 'selected', optionId })
    await prompt
    expect(world.remembered).toMatchObject([{ decision: 'allow', scope }])
    expect(world.executed).toHaveLength(1)
    await finish(client)
  })

  it.each([
    ['a rejection', { result: { outcome: { outcome: 'selected', optionId: 'reject_once' } } }],
    ['a cancelled outcome', { result: { outcome: { outcome: 'cancelled' } } }],
    ['an unknown option', { result: { outcome: { outcome: 'selected', optionId: 'allow' } } }],
    ['an error', { error: { code: -32603, message: 'boom' } }],
    ['a malformed result', { result: { optionId: 'allow_once' } }],
    ['a null result', { result: null }],
    [
      'a selection sent with an error member',
      { result: { outcome: { outcome: 'selected', optionId: 'allow_once' } }, error: null },
    ],
    [
      'a selection that is not a JSON-RPC message',
      { jsonrpc: undefined, result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } },
    ],
  ])('treats %s as a denial', async (_name, reply) => {
    const world = fakeWorld({ steps: steps('/p/a.txt') })
    const { client, id, prompt } = await start(world)
    const ask = await client.waitFor(isAsk)
    client.send({ jsonrpc: '2.0', id: ask.id, ...reply })
    expect((await prompt).result).toEqual({ stopReason: 'end_turn' })
    expect(world.executed).toEqual([])
    expect(world.remembered).toEqual([])
    expect(client.updates(id)).toContainEqual(
      expect.objectContaining({ toolCallId: 'c1', status: 'failed' }),
    )
    await finish(client)
  })

  it('ignores a second answer and answers to requests it never made', async () => {
    const world = fakeWorld({ steps: steps('/p/a.txt') })
    const { client, prompt } = await start(world)
    const ask = await client.waitFor(isAsk)
    client.send({
      jsonrpc: '2.0',
      id: 999,
      result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    })
    answer(client, ask, { outcome: 'cancelled' })
    answer(client, ask, { outcome: 'selected', optionId: 'allow_once' })
    await prompt
    expect(world.executed).toEqual([])
    await finish(client)
  })

  it('shows an edit as a diff', async () => {
    const world = fakeWorld({
      decide: () => 'deny',
      steps: [
        { toolCalls: [call('e1', 'edit', { path: 'src/a.ts', old_string: 'a', new_string: 'b' })] },
        { text: 'done' },
      ],
    })
    const { client, id, cwd, prompt } = await start(world)
    await prompt
    const started = client.updates(id).find((u) => u.sessionUpdate === 'tool_call')
    expect(started).toMatchObject({
      title: 'Edit src/a.ts',
      kind: 'edit',
      locations: [{ path: join(cwd, 'src/a.ts') }],
      content: [{ type: 'diff', path: join(cwd, 'src/a.ts'), oldText: 'a', newText: 'b' }],
    })
    await finish(client)
  })
})

describe('cancellation', () => {
  it('session/cancel during a permission request denies it and answers cancelled', async () => {
    const world = fakeWorld({
      steps: [{ toolCalls: [call('c1', 'write', { path: '/p/a', content: 'x' })] }],
    })
    const client = connect(world)
    const id = await client.start(tempDir())
    const prompt = client.response('session/prompt', { sessionId: id, prompt: text('go') })
    const ask = await client.waitFor(isAsk)
    client.notify('session/cancel', { sessionId: id })
    expect((await prompt).result).toEqual({ stopReason: 'cancelled' })
    expect(world.executed).toEqual([])
    expect(client.lines).toContainEqual({
      jsonrpc: '2.0',
      method: '$/cancel_request',
      params: { requestId: ask.id },
    })
    // The client's late answer changes nothing.
    answer(client, ask, { outcome: 'selected', optionId: 'allow_once' })
    await client.request('session/list', {})
    expect(world.executed).toEqual([])
    await finish(client)
  })

  it('$/cancel_request naming the prompt cancels the turn', async () => {
    const world = fakeWorld({ steps: [hang] })
    const client = connect(world)
    const id = await client.start(tempDir())
    const prompt = client.response('session/prompt', { sessionId: id, prompt: text('go') }, 'p-1')
    await new Promise((resolve) => setTimeout(resolve, 20))
    client.notify('$/cancel_request', { requestId: 'other' })
    client.notify('$/cancel_request', { requestId: 'p-1' })
    expect((await prompt).result).toEqual({ stopReason: 'cancelled' })
    await finish(client)
  })

  it('a cancel with no turn running is ignored', async () => {
    const world = fakeWorld({ steps: [{ text: 'ok' }] })
    const client = connect(world)
    const id = await client.start(tempDir())
    client.notify('session/cancel', { sessionId: id })
    client.notify('session/cancel', { sessionId: 'nope' })
    expect(await client.request('session/prompt', { sessionId: id, prompt: text('x') })).toEqual({
      stopReason: 'end_turn',
    })
    await finish(client)
  })
})

describe('stored sessions', () => {
  async function recorded(cwd: string): Promise<FakeWorld> {
    const world = fakeWorld({
      decide: () => 'allow',
      steps: [
        {
          text: 'will write',
          toolCalls: [call('c1', 'write', { path: '/p/a', content: 'x' })],
        },
        { text: 'done' },
        { text: 'again' },
      ],
    })
    const first = connect(world)
    const id = await first.start(cwd)
    await first.request('session/prompt', { sessionId: id, prompt: text('please write\nmore') })
    await finish(first)
    return world
  }

  it('session/load replays the conversation before it answers', async () => {
    const cwd = tempDir()
    const world = await recorded(cwd)
    const id = world.store.sessions[0]?.meta.id as string
    const client = connect(world)
    await client.request('initialize', { protocolVersion: 1 })
    expect(await client.request('session/load', { sessionId: id, cwd, mcpServers: [] })).toEqual({})
    expect(client.lines.at(-1)).toMatchObject({ result: {} })
    expect(client.updates(id)).toMatchObject([
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'please write\nmore' },
      },
      { sessionUpdate: 'agent_message_chunk', content: { text: 'will write' } },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        status: 'completed',
        rawOutput: { content: 'written', isError: false },
      },
      { sessionUpdate: 'agent_message_chunk', content: { text: 'done' } },
    ])
    expect(await client.request('session/prompt', { sessionId: id, prompt: text('more') })).toEqual(
      {
        stopReason: 'end_turn',
      },
    )
    expect(world.llm.requests.at(-1)?.messages.at(-1)).toMatchObject({ content: 'more' })
    await finish(client)
  })

  it('session/resume opens without replaying', async () => {
    const cwd = tempDir()
    const world = await recorded(cwd)
    const id = world.store.sessions[0]?.meta.id as string
    const client = connect(world)
    await client.request('initialize', { protocolVersion: 1 })
    expect(await client.request('session/resume', { sessionId: id, cwd })).toEqual({})
    expect(client.updates()).toEqual([])
    await client.request('session/prompt', { sessionId: id, prompt: text('more') })
    await finish(client)
  })

  it('refuses unknown, foreign, subagent, broken and already active sessions', async () => {
    const cwd = tempDir()
    const world = await recorded(cwd)
    const id = world.store.sessions[0]?.meta.id as string
    world.store.add({ id: 'sub', cwd, kind: 'subagent' })
    world.store.add({ id: 'bad', cwd })
    world.store.broken.add('bad')
    const client = connect(world)
    await client.request('initialize', { protocolVersion: 1 })
    const closedBefore = world.appClosed
    expect(await client.failure('session/load', { sessionId: 'nope', cwd })).toMatchObject({
      code: -32002,
      data: { sessionId: 'nope' },
    })
    expect((await client.failure('session/load', { sessionId: id, cwd: tempDir() })).code).toBe(
      -32602,
    )
    expect((await client.failure('session/load', { sessionId: 'sub', cwd })).code).toBe(-32602)
    expect((await client.failure('session/resume', { sessionId: 'bad', cwd })).code).toBe(-32603)
    expect((await client.failure('session/load', { sessionId: id })).code).toBe(-32602)
    // Every App built for a refused load was closed again.
    expect(world.appClosed - closedBefore).toBe(4)
    expect(client.updates()).toEqual([])
    await client.request('session/load', { sessionId: id, cwd })
    expect((await client.failure('session/load', { sessionId: id, cwd })).code).toBe(-32602)
    await finish(client)
  })

  it('session/list lists sessions with titles, filtered by cwd', async () => {
    const cwd = tempDir()
    const world = await recorded(cwd)
    const id = world.store.sessions[0]?.meta.id as string
    world.store.add({ id: 'sub', cwd, kind: 'subagent' })
    const client = connect(world)
    await client.request('initialize', { protocolVersion: 1 })
    const all = await client.request('session/list', {})
    expect(all.sessions).toMatchObject([{ sessionId: id, cwd, title: 'please write' }])
    expect((all.sessions as Array<{ updatedAt: string }>)[0]?.updatedAt).toMatch(/^\d{4}-/)
    expect((await client.request('session/list', { cwd })).sessions).toHaveLength(1)
    expect((await client.request('session/list', { cwd: tempDir() })).sessions).toEqual([])
    expect((await client.failure('session/list', { cursor: 'x' })).code).toBe(-32602)
    expect((await client.failure('session/list', { cwd: 'rel' })).code).toBe(-32602)
    await finish(client)
  })

  it('session/close cancels the turn and releases the session', async () => {
    const world = fakeWorld({ steps: [hang] })
    const client = connect(world)
    const id = await client.start(tempDir())
    const prompt = client.response('session/prompt', { sessionId: id, prompt: text('go') })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await client.request('session/close', { sessionId: id })).toEqual({})
    expect((await prompt).result).toEqual({ stopReason: 'cancelled' })
    expect(world.appClosed).toBe(1)
    expect(
      (await client.failure('session/prompt', { sessionId: id, prompt: text('x') })).code,
    ).toBe(-32002)
    expect(await client.request('session/close', { sessionId: id })).toEqual({})
    await finish(client)
  })
})

describe('shutdown', () => {
  it('on disconnect: denies the pending approval, ends the turn, closes every App', async () => {
    const world = fakeWorld({
      steps: [{ toolCalls: [call('c1', 'write', { path: '/p/a', content: 'x' })] }],
    })
    const client = connect(world)
    const id = await client.start(tempDir())
    await client.request('session/new', { cwd: tempDir(), mcpServers: [] })
    void client.response('session/prompt', { sessionId: id, prompt: text('go') })
    await client.waitFor(isAsk)
    expect(await finish(client)).toBe(0)
    expect(world.executed).toEqual([])
    expect(world.appClosed).toBe(2)
  })

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)('%s ends the run with the signal exit code', async (signal, code) => {
    const world = fakeWorld({ steps: [hang] })
    const client = connect(world)
    const id = await client.start(tempDir())
    void client.response('session/prompt', { sessionId: id, prompt: text('go') })
    await new Promise((resolve) => setTimeout(resolve, 20))
    client.signal(signal)
    expect(await client.exit).toBe(code)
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
    const client = connect(world)
    const id = await client.start(tempDir())
    void client.response('session/prompt', { sessionId: id, prompt: text('go') })
    await new Promise((resolve) => setTimeout(resolve, 20))
    client.signal('SIGTERM')
    expect(background[0]?.state).toBe('stopped')
    expect(await client.exit).toBe(143)
  })

  it('writes nothing but JSON-RPC 2.0 lines to stdout', async () => {
    const world = fakeWorld({ warnings: ['careful'], steps: [{ text: 'a\nb' }] })
    const client = connect(world)
    const id = await client.start(tempDir())
    await client.request('session/prompt', { sessionId: id, prompt: text('x') })
    await finish(client)
    for (const line of client.stdout().trimEnd().split('\n')) {
      expect((JSON.parse(line) as Line).jsonrpc).toBe('2.0')
    }
    expect(client.stderr()).toContain('careful')
  })
})
