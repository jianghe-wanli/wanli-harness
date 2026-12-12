import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ConnectionMessage, Settings } from '../shared/api.ts'
import { ConnectionManager } from './connections.ts'
import { API_KEY_ENV, EnvironmentProblem } from './launcher.ts'
import type { StartInput, StartedHarness } from './launcher.ts'

const FAKE = join(import.meta.dirname, 'testing', 'fake-serve.mjs')
const PROJECT = '123e4567-e89b-12d3-a456-426614174000'
const SECRET = 'sk-test-connection-key'

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (condition()) return
    await tick(5)
  }
  throw new Error(`timed out waiting for ${what}`)
}

// Runs the fake protocol server as a real child process.
describe('ConnectionManager', () => {
  let dir: string
  let messages: ConnectionMessage[]
  let children: ChildProcess[]
  let starts: StartInput[]
  let extraEnv: NodeJS.ProcessEnv
  let settings: Settings
  let manager: ConnectionManager

  const alive = (): number =>
    children.filter((child) => child.exitCode === null && child.signalCode === null).length

  const launcher = {
    async start(input: StartInput): Promise<StartedHarness> {
      starts.push(input)
      const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv, WANLI_HOME: join(dir, 'home') }
      delete env[API_KEY_ENV]
      if (input.apiKey !== undefined) env[API_KEY_ENV] = input.apiKey
      const args = [FAKE, 'serve', '--mode', input.mode]
      if (input.model !== '') args.push('--model', input.model)
      const child = spawn(process.execPath, args, { cwd: input.projectPath, env, stdio: 'pipe' })
      children.push(child)
      return { process: child, decode: (bytes) => bytes.toString('utf8') }
    },
  }

  const create = (overrides: Partial<ConstructorParameters<typeof ConnectionManager>[0]> = {}) =>
    new ConnectionManager({
      launcher,
      store: {
        settings: () => settings,
        apiKey: () => SECRET,
        project: (id) => {
          if (id !== PROJECT) throw new Error('unknown project')
          return { id, name: 'p', path: dir }
        },
      },
      emit: (message) => messages.push(message),
      clientVersion: '0.0.0',
      timeouts: { closeGraceMs: 300 },
      ...overrides,
    })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wanli-connections-'))
    messages = []
    children = []
    starts = []
    extraEnv = {}
    settings = {
      theme: 'system',
      provider: { api: '', baseUrl: 'https://api.example.com/v1', model: 'model-x' },
      hasApiKey: true,
      savedApiKeys: [''],
      permissionMode: 'default',
      sandboxEngine: 'wsl2',
    }
    manager = create()
  })
  afterEach(async () => {
    manager.killAll()
    await until(() => alive() === 0, 'processes to end')
    rmSync(dir, { recursive: true, force: true })
  })

  it('hands the chosen provider API to the launcher, and nothing when the config decides', async () => {
    await manager.connect({ projectId: PROJECT })
    expect(starts[0]).not.toHaveProperty('api')
    settings = { ...settings, provider: { ...settings.provider, api: 'anthropic' } }
    await manager.connect({ projectId: PROJECT })
    expect(starts[1]).toMatchObject({ api: 'anthropic' })
  })

  it('starts a process, initializes it and opens a new session', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    expect(connection.projectId).toBe(PROJECT)
    expect(connection.session.meta.id).toBe('new-session')
    expect(connection.events).toEqual([])
    expect(connection.info).toMatchObject({ protocolVersion: 1, permissionMode: 'default' })
    expect(connection.info.provider.model).toBe('model-x')
    expect(connection.info.warnings).toContain(`key=present:${SECRET.length}`)
    expect(JSON.stringify(connection)).not.toContain(SECRET)
    expect(starts).toEqual([
      {
        projectPath: dir,
        mode: 'default',
        model: 'model-x',
        baseUrl: 'https://api.example.com/v1',
        apiKey: SECRET,
        engine: 'wsl2',
        wslDistro: undefined,
      },
    ])
    expect(manager.size).toBe(1)
  })

  it('opens an existing session with its events and an overriding mode', async () => {
    const connection = await manager.connect({
      projectId: PROJECT,
      sessionId: 'existing',
      mode: 'read-only',
    })
    expect(connection.session.title).toBe('An earlier session')
    expect(connection.events).toHaveLength(1)
    expect(connection.info.permissionMode).toBe('read-only')
  })

  it('runs a turn: notifications arrive in order with the connection id', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    const result = await manager.request(connection.id, 'turn/run', { input: 'hi' })
    expect(result).toMatchObject({ reason: 'done', text: 'Hello, you said: hi' })
    expect(messages.every((message) => message.connectionId === connection.id)).toBe(true)
    expect(
      messages.map((message) => (message.kind === 'notification' ? message.method : message.kind)),
    ).toEqual(['session/appended', 'turn/event', 'session/appended', 'turn/event'])
  })

  it('relays an approval request and its answer', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    const turn = manager.request(connection.id, 'turn/run', { input: 'ask' })
    await until(
      () => messages.some((message) => message.kind === 'request'),
      'the approval request',
    )
    const ask = messages.find((message) => message.kind === 'request')
    if (ask?.kind !== 'request' || ask.method !== 'approval/ask') throw new Error('unreachable')
    // An answer to a question is never taken for an approval.
    expect(() => manager.answerQuestion(connection.id, ask.requestId, { answer: 'allow' })).toThrow(
      /已经回答过/,
    )
    expect(ask.params.request).toMatchObject({ kind: 'write', tool: 'write' })

    expect(() => manager.answer(connection.id, ask.requestId, { decision: 'maybe' })).toThrow()
    expect(() => manager.answer(connection.id, ask.requestId + 1, { decision: 'allow' })).toThrow(
      /已经处理过/,
    )
    manager.answer(connection.id, ask.requestId, { decision: 'allow', remember: 'session' })
    expect(() => manager.answer(connection.id, ask.requestId, { decision: 'deny' })).toThrow(
      /已经处理过/,
    )
    expect(await turn).toMatchObject({ reason: 'done' })
    const permission = messages.find(
      (message) =>
        message.kind === 'notification' &&
        message.method === 'turn/event' &&
        message.params.event.type === 'permission',
    )
    expect(permission).toMatchObject({
      params: { event: { answer: { decision: 'allow', remember: 'session' } } },
    })
  })

  it('relays a question of the model and its answer, which no approval answer can stand in for', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    const turn = manager.request(connection.id, 'turn/run', { input: 'question' })
    await until(() => messages.some((message) => message.kind === 'request'), 'the question')
    const ask = messages.find((message) => message.kind === 'request')
    if (ask?.kind !== 'request' || ask.method !== 'question/ask') throw new Error('unreachable')
    expect(ask.params).toEqual({ question: 'Which one?', options: ['a', 'b'], toolCallId: 'q1' })

    expect(() => manager.answer(connection.id, ask.requestId, { decision: 'allow' })).toThrow(
      /已经处理过/,
    )
    for (const bad of [{ answer: '' }, { answer: 1 }, { declined: false }, { answer: 'a', x: 1 }]) {
      expect(() => manager.answerQuestion(connection.id, ask.requestId, bad)).toThrow()
    }
    manager.answerQuestion(connection.id, ask.requestId, { answer: 'b' })
    expect(() => manager.answerQuestion(connection.id, ask.requestId, { answer: 'a' })).toThrow(
      /已经回答过/,
    )
    expect(await turn).toMatchObject({ reason: 'done', text: 'Hello, you said: {"answer":"b"}' })
  })

  it('a cancelled question can no longer be answered', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    const turn = manager.request(connection.id, 'turn/run', { input: 'question' })
    await until(() => messages.some((message) => message.kind === 'request'), 'the question')
    const ask = messages.find((message) => message.kind === 'request')
    if (ask?.kind !== 'request') throw new Error('unreachable')
    await manager.request(connection.id, 'turn/abort', {})
    expect(await turn).toMatchObject({ reason: 'aborted' })
    expect(messages).toContainEqual({
      kind: 'notification',
      connectionId: connection.id,
      method: 'question/cancelled',
      params: { id: ask.requestId },
    })
    expect(() => manager.answerQuestion(connection.id, ask.requestId, { declined: true })).toThrow()
  })

  it('aborts a turn waiting for approval; the cancelled request can no longer be answered', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    const turn = manager.request(connection.id, 'turn/run', { input: 'ask' })
    await until(
      () => messages.some((message) => message.kind === 'request'),
      'the approval request',
    )
    const ask = messages.find((message) => message.kind === 'request')
    if (ask?.kind !== 'request') throw new Error('unreachable')
    await manager.request(connection.id, 'turn/abort', {})
    expect(await turn).toMatchObject({ reason: 'aborted' })
    expect(messages).toContainEqual({
      kind: 'notification',
      connectionId: connection.id,
      method: 'approval/cancelled',
      params: { id: ask.requestId },
    })
    expect(() => manager.answer(connection.id, ask.requestId, { decision: 'allow' })).toThrow()
  })

  it('relays background commands: the list on change, a stop asked for by the user', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    expect(connection.info.background).toEqual([])
    await manager.request(connection.id, 'turn/run', { input: 'serve' })
    const lists = () =>
      messages.flatMap((message) =>
        message.kind === 'notification' && message.method === 'background/changed'
          ? [message.params.background.map((job) => [job.id, job.state])]
          : [],
      )
    expect(lists()).toEqual([[['bg-1', 'running']]])
    expect(await manager.request(connection.id, 'status/get', {})).toMatchObject({
      background: [{ id: 'bg-1', command: 'npm run dev', state: 'running' }],
    })

    expect(await manager.request(connection.id, 'background/stop', { id: 'bg-1' })).toMatchObject({
      stopped: true,
      background: [{ id: 'bg-1', state: 'stopped', stoppedBy: 'user' }],
    })
    expect(lists()).toEqual([[['bg-1', 'running']], [['bg-1', 'stopped']]])
    expect(await manager.request(connection.id, 'background/stop', { id: 'bg-1' })).toMatchObject({
      stopped: false,
    })
    await expect(
      manager.request(connection.id, 'background/stop', { id: '../x' }),
    ).rejects.toThrow()
  })

  it('passes on the language servers and their changes, and drops a list it cannot check', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    expect(connection.info.lsp).toEqual([
      { name: 'ts', state: 'idle', extensions: ['.ts'], sandbox: 'sandboxed' },
    ])
    expect(await manager.request(connection.id, 'lsp/restart', { server: 'ts' })).toMatchObject({
      lsp: [{ name: 'ts', state: 'ready' }],
    })
    expect(
      messages.flatMap((message) =>
        message.kind === 'notification' && message.method === 'lsp/changed'
          ? [message.params.lsp.map((server) => server.state)]
          : [],
      ),
    ).toEqual([['ready']])
  })

  it('drops a background list it cannot check', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    await manager.request(connection.id, 'turn/run', { input: 'bad background' })
    expect(
      messages.some((m) => m.kind === 'notification' && m.method === 'background/changed'),
    ).toBe(false)
  })

  it('refuses requests the renderer may not send, and malformed ones', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    const bad: [unknown, unknown, unknown][] = [
      [connection.id, 'initialize', { protocolVersion: 1 }],
      [connection.id, 'session/open', {}],
      [connection.id, 'shell/exec', {}],
      [connection.id, 'turn/run', { input: 1 }],
      [connection.id, 'turn/run', { input: 'x', extra: 1 }],
      [connection.id, 'status/get', 'x'],
      ['nope', 'status/get', {}],
      [{ id: connection.id }, 'status/get', {}],
    ]
    for (const [id, method, params] of bad) {
      await expect(
        manager.request(id, method, params),
        JSON.stringify([method, params]),
      ).rejects.toThrow()
    }
    await expect(manager.request(connection.id, 'status/get', {})).resolves.toMatchObject({
      warnings: [],
    })
    await expect(manager.connect({ projectId: PROJECT, mode: 'root' })).rejects.toThrow()
    await expect(manager.connect({ projectId: PROJECT, sessionId: '../x' })).rejects.toThrow()
    await expect(manager.connect(null)).rejects.toThrow()
  })

  it('passes protocol errors on with their message', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    const first = manager.request(connection.id, 'turn/run', { input: 'ask' })
    await until(
      () => messages.some((message) => message.kind === 'request'),
      'the approval request',
    )
    await expect(manager.request(connection.id, 'turn/run', { input: 'again' })).rejects.toThrow(
      'a turn is running',
    )
    await manager.disconnect(connection.id)
    await first.catch(() => undefined)
  })

  it('rejects a locked session with the message of the server and leaves no process', async () => {
    await expect(manager.connect({ projectId: PROJECT, sessionId: 'locked' })).rejects.toThrow(
      'Session locked is being written by process 1.',
    )
    await until(() => alive() === 0, 'the process to end')
    expect(manager.size).toBe(0)
    expect(messages).toEqual([])
  })

  it('disconnect ends the process and reports one close without an error', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    const turn = manager
      .request(connection.id, 'turn/run', { input: 'ask' })
      .catch(() => 'rejected')
    await until(
      () => messages.some((message) => message.kind === 'request'),
      'the approval request',
    )
    await manager.disconnect(connection.id)
    expect(alive()).toBe(0)
    expect(messages.filter((message) => message.kind === 'closed')).toEqual([
      { kind: 'closed', connectionId: connection.id },
    ])
    // The fake finishes the aborted turn before it exits; either outcome is a clean end.
    expect(['rejected', expect.objectContaining({ reason: 'aborted' })]).toContainEqual(await turn)
    await expect(manager.request(connection.id, 'status/get', {})).rejects.toThrow(/已经关闭/)
    await manager.disconnect(connection.id)
    expect(manager.size).toBe(0)
  })

  it('reports a process that dies during a turn, with its exit code', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    await expect(manager.request(connection.id, 'turn/run', { input: 'crash' })).rejects.toThrow()
    await until(() => messages.some((message) => message.kind === 'closed'), 'the close message')
    const closed = messages.find((message) => message.kind === 'closed')
    expect(closed).toMatchObject({ connectionId: connection.id })
    expect(closed?.kind === 'closed' ? closed.error : '').toContain('7')
    expect(manager.size).toBe(0)
  })

  it('ends a connection whose process writes something else than the protocol', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    await expect(manager.request(connection.id, 'turn/run', { input: 'garbage' })).rejects.toThrow()
    await until(() => alive() === 0, 'the process to end')
    expect(messages.at(-1)).toMatchObject({ kind: 'closed', connectionId: connection.id })
  })

  it('reports a process that exits at once, with its stderr', async () => {
    extraEnv = { FAKE_SERVE_FAIL: 'start' }
    await expect(manager.connect({ projectId: PROJECT })).rejects.toThrow(/refusing to start/)
    expect(manager.size).toBe(0)
    expect(messages).toEqual([])
  })

  it('never shows the key in an error taken from stderr', async () => {
    manager = create({
      launcher: {
        async start(input) {
          const child = spawn(
            process.execPath,
            [
              '-e',
              `process.stderr.write('bad key ' + process.env.${API_KEY_ENV} + '\\n'); process.exit(1)`,
            ],
            { env: { ...process.env, [API_KEY_ENV]: input.apiKey }, stdio: 'pipe' },
          )
          children.push(child)
          return { process: child, decode: (bytes) => bytes.toString('utf8') }
        },
      },
    })
    const error = (await manager
      .connect({ projectId: PROJECT })
      .catch((caught: unknown) => caught)) as Error
    expect(error.message).toContain('bad key ***')
    expect(error.message).not.toContain(SECRET)
  })

  it('shows the fix of an environment problem', async () => {
    manager = create({
      launcher: {
        start: () =>
          Promise.reject(new EnvironmentProblem('缺少 ripgrep。', 'sudo apt install ripgrep')),
      },
    })
    await expect(manager.connect({ projectId: PROJECT })).rejects.toThrow(
      '缺少 ripgrep。\nsudo apt install ripgrep',
    )
  })

  it('lists sessions with a process that is gone afterwards', async () => {
    const sessions = await manager.listSessions(PROJECT)
    expect(sessions.map((session) => session.meta.id)).toEqual(['existing'])
    expect(alive()).toBe(0)
    expect(manager.size).toBe(0)
    await expect(manager.listSessions('nope')).rejects.toThrow()
  })

  it('answers memory requests with a process of the project that is gone afterwards', async () => {
    const written = (await manager.memory(PROJECT, 'memory/write', {
      scope: 'project',
      topic: 'build',
      content: 'run make first\n',
      ifRevision: null,
    })) as { revision: string }
    expect(alive()).toBe(0)
    expect(manager.size).toBe(0)
    expect(starts.at(-1)?.projectPath).toBe(dir)

    expect(
      await manager.memory(PROJECT, 'memory/read', { scope: 'project', topic: 'build' }),
    ).toEqual({ content: 'run make first\n', revision: written.revision })
    const listed = (await manager.memory(PROJECT, 'memory/list', undefined)) as {
      scopes: Array<{ scope: string; topics: Array<{ slug: string }> }>
    }
    expect(listed.scopes.map((scope) => [scope.scope, scope.topics.map((t) => t.slug)])).toEqual([
      ['user', []],
      ['project', ['build']],
    ])
    expect(
      await manager.memory(PROJECT, 'memory/delete', {
        scope: 'project',
        topic: 'build',
        ifRevision: written.revision,
      }),
    ).toEqual({ deleted: true })
    expect(alive()).toBe(0)
    expect(messages).toEqual([])
  })

  it('works beside a connection whose turn waits for an approval', async () => {
    const connection = await manager.connect({ projectId: PROJECT })
    const turn = manager.request(connection.id, 'turn/run', { input: 'ask' })
    await until(() => messages.some((message) => message.kind === 'request'), 'the approval')
    await manager.memory(PROJECT, 'memory/write', { scope: 'user', content: 'note\n' })
    expect(alive()).toBe(1)
    const ask = messages.find((message) => message.kind === 'request')
    if (ask?.kind !== 'request') throw new Error('no approval')
    manager.answer(connection.id, ask.requestId, { decision: 'deny' })
    await turn
  })

  it('refuses a memory request that is not one, before any process starts', async () => {
    const before = starts.length
    const bad: Array<[unknown, unknown, unknown]> = [
      ['nope', 'memory/list', {}],
      [PROJECT, 'turn/run', { input: 'x' }],
      [PROJECT, 'session/list', {}],
      [PROJECT, 'memory/list', { scope: 'user' }],
      [PROJECT, 'memory/read', { scope: 'user', path: '/etc/passwd' }],
      [PROJECT, 'memory/read', { scope: 'user', topic: '../../config' }],
      [PROJECT, 'memory/read', { scope: 'everyone' }],
      [PROJECT, 'memory/write', { scope: 'user' }],
      [PROJECT, 'memory/write', { scope: 'user', content: 'x'.repeat(256 * 1024 + 1) }],
      [PROJECT, 'memory/write', { scope: 'user', topic: 'Notes', content: 'x' }],
      [PROJECT, 'memory/delete', { scope: 'project', ifRevision: 'abc' }],
    ]
    for (const [project, method, params] of bad) {
      await expect(
        manager.memory(project, method, params),
        JSON.stringify(params),
      ).rejects.toThrow()
    }
    expect(starts.length).toBe(before)
    await expect(manager.request(PROJECT, 'memory/list', {})).rejects.toThrow()
  })

  it("passes the kernel's refusal on, and explains a conflict and a kernel that is too old", async () => {
    await expect(
      manager.memory(PROJECT, 'memory/write', { scope: 'user', content: 'sk-secret' }),
    ).rejects.toThrow('looks like a credential')
    await manager.memory(PROJECT, 'memory/write', { scope: 'user', content: 'one' })
    await expect(
      manager.memory(PROJECT, 'memory/write', { scope: 'user', content: 'two', ifRevision: null }),
    ).rejects.toThrow('没有保存')
    extraEnv = { FAKE_SERVE_OLD: '1' }
    await expect(manager.memory(PROJECT, 'memory/list', {})).rejects.toThrow('请更新 Wanli')
    expect(alive()).toBe(0)
  })

  it('keeps connections apart and ends those of a removed project', async () => {
    const first = await manager.connect({ projectId: PROJECT })
    const second = await manager.connect({ projectId: PROJECT })
    expect(first.id).not.toBe(second.id)
    expect(alive()).toBe(2)
    await manager.request(first.id, 'turn/run', { input: 'one' })
    expect(messages.every((message) => message.connectionId === first.id)).toBe(true)
    await manager.disconnectProject(PROJECT)
    expect(alive()).toBe(0)
    expect(messages.filter((message) => message.kind === 'closed')).toHaveLength(2)
  })

  it('closeAll ends every process, including one that ignores the end of its input', async () => {
    await manager.connect({ projectId: PROJECT })
    extraEnv = { FAKE_SERVE_IGNORE_EOF: '1' }
    await manager.connect({ projectId: PROJECT })
    expect(alive()).toBe(2)
    await manager.closeAll()
    expect(alive()).toBe(0)
    expect(manager.size).toBe(0)
  })

  it('killAll kills at once', async () => {
    await manager.connect({ projectId: PROJECT })
    manager.killAll()
    await until(() => alive() === 0, 'the process to end')
    await until(() => manager.size === 0, 'the connection to go')
  })
})
