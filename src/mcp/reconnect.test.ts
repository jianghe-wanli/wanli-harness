import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultMcpSandbox, type McpServerConfig } from '../core/config.ts'
import { runTurn } from '../core/loop.ts'
import { projectTools } from '../core/projection.ts'
import { ToolRegistry } from '../core/tool.ts'
import type { ChatRequest, Tool, ToolContext, ToolSpec } from '../core/types.ts'
import {
  MemorySession,
  ScriptedLLM,
  StaticPermissions,
  noCompaction,
  noContext,
  staticApprover,
} from '../testing/fakes.ts'
import { connectMcp, type McpHub, type McpOptions } from './index.ts'

const SERVER = fileURLToPath(new URL('./testing.ts', import.meta.url))

let dir: string
let hubs: McpHub[]

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-mcp-re-')))
  hubs = []
})

afterEach(async () => {
  await Promise.all(hubs.map((hub) => hub.close()))
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const tools = (...names: string[]): unknown[][] => [
  names.map((name) => ({ name, description: `Does ${name}.`, inputSchema: { type: 'object' } })),
]

function stdio(scenario: Record<string, unknown> = {}): McpServerConfig {
  return {
    command: process.execPath,
    args: [
      SERVER,
      JSON.stringify({
        log: join(dir, 'log.jsonl'),
        startsFile: join(dir, 'starts'),
        ...scenario,
      }),
    ],
    env: {},
    headers: {},
    enabled: true,
    timeoutMs: 15_000,
    // These tests are about the protocol; `sandbox.test.ts` covers confinement.
    sandbox: { ...defaultMcpSandbox(), enabled: false },
  }
}

async function connect(
  servers: Record<string, McpServerConfig>,
  options: Partial<McpOptions> = {},
): Promise<McpHub> {
  const hub = await connectMcp({
    config: { servers },
    env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1' },
    hiddenEnv: [],
    cwd: dir,
    client: { name: 'wanli-test', version: '9.9.9' },
    ...options,
  })
  hubs.push(hub)
  return hub
}

function context(signal = new AbortController().signal): ToolContext {
  return { cwd: dir, sessionId: 'test-session', signal }
}

function tool(hub: McpHub, name: string): Tool {
  const found = hub.tools.find((candidate) => candidate.spec.name === name)
  if (found === undefined) throw new Error(`no tool ${name}`)
  return found
}

function call(hub: McpHub, name: string, args: unknown = {}, signal?: AbortSignal) {
  const subject = tool(hub, name)
  return subject.execute(subject.parse(args), context(signal))
}

const names = (hub: McpHub): string[] => hub.tools.map((entry) => entry.spec.name)
const starts = (): number =>
  readFileSync(join(dir, 'starts'), 'utf8').split('\n').filter(Boolean).length

/** How many times the server was asked to call `name`, over every start. */
function callsReceived(name: string): number {
  return readFileSync(join(dir, 'log.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method?: string; params?: { name?: string } })
    .filter((message) => message.method === 'tools/call' && message.params?.name === name).length
}

describe('a stdio server that exited', () => {
  it('is started again by the next call, which then runs once', async () => {
    const hub = await connect({ s: stdio({ pages: tools('crash', 'echo') }) })
    const crashed = await call(hub, 'mcp__s__crash')
    expect(crashed.isError).toBe(true)
    expect(crashed.content).toContain('reconnected on the next call')
    expect(callsReceived('crash')).toBe(1)
    expect(starts()).toBe(1)

    const result = await call(hub, 'mcp__s__echo', { text: 'again' })
    expect(result).toEqual({ content: '{"text":"again"}' })
    expect(starts()).toBe(2)
    expect(callsReceived('echo')).toBe(1)
    expect(callsReceived('crash')).toBe(1)
    expect(hub.status()).toEqual([
      {
        name: 's',
        state: 'connected',
        tools: ['mcp__s__crash', 'mcp__s__echo'],
        sandbox: 'unconfined',
      },
    ])
  })

  it('starts one new process for calls made at the same time', async () => {
    const hub = await connect({ s: stdio({ pages: tools('crash', 'echo') }) })
    await call(hub, 'mcp__s__crash')
    const results = await Promise.all([
      call(hub, 'mcp__s__echo', { n: 1 }),
      call(hub, 'mcp__s__echo', { n: 2 }),
      call(hub, 'mcp__s__echo', { n: 3 }),
    ])
    expect(results.map((result) => result.content)).toEqual(['{"n":1}', '{"n":2}', '{"n":3}'])
    expect(starts()).toBe(2)
    expect(callsReceived('echo')).toBe(3)
  })

  it('waits longer after each failed attempt, without holding a call up', async () => {
    const hub = await connect(
      { s: stdio({ pages: tools('crash', 'echo'), failStarts: [2, 3] }) },
      { reconnectDelayMs: 300 },
    )
    await call(hub, 'mcp__s__crash')

    const first = await call(hub, 'mcp__s__echo')
    expect(first.isError).toBe(true)
    expect(first.content).toContain('could not be reconnected')
    expect(first.content).toContain('was not sent')
    expect(starts()).toBe(2)

    const began = Date.now()
    const waiting = await call(hub, 'mcp__s__echo')
    expect(Date.now() - began).toBeLessThan(250)
    expect(waiting.isError).toBe(true)
    expect(waiting.content).toMatch(/next attempt may start in 1 s/)
    expect(starts()).toBe(2)
    expect(hub.status()[0]?.error).toMatch(/next reconnect may start in 1 s.*reconnecting failed/)

    await sleep(320)
    expect((await call(hub, 'mcp__s__echo')).isError).toBe(true)
    expect(starts()).toBe(3)
    // The second failure doubles the wait: 300 ms is no longer enough.
    await sleep(320)
    expect((await call(hub, 'mcp__s__echo')).content).toMatch(/next attempt may start in/)
    expect(starts()).toBe(3)

    await sleep(320)
    expect(await call(hub, 'mcp__s__echo', { ok: true })).toEqual({ content: '{"ok":true}' })
    expect(starts()).toBe(4)
    expect(callsReceived('echo')).toBe(1)
  })

  it('is reconnected when the user asks, whatever the wait', async () => {
    const hub = await connect(
      { s: stdio({ pages: tools('crash', 'echo'), failStarts: [2] }) },
      { reconnectDelayMs: 60_000 },
    )
    await call(hub, 'mcp__s__crash')
    await call(hub, 'mcp__s__echo')
    expect(hub.status()[0]?.state).toBe('failed')

    expect(await hub.reconnect()).toEqual([
      {
        name: 's',
        state: 'connected',
        tools: ['mcp__s__crash', 'mcp__s__echo'],
        sandbox: 'unconfined',
      },
    ])
    expect(starts()).toBe(3)
  })

  it('does not send a call cancelled while the server is starting again', async () => {
    const hub = await connect({ s: stdio({ pages: tools('crash', 'echo') }) })
    await call(hub, 'mcp__s__crash')
    const abort = new AbortController()
    const pending = call(hub, 'mcp__s__echo', {}, abort.signal)
    abort.abort()
    const result = await pending
    expect(result.isError).toBe(true)
    expect(result.content).toContain('was not sent')
    await hub.reconnect()
    expect(callsReceived('echo')).toBe(0)
  })

  it('is not started again once the hub is closed', async () => {
    const hub = await connect({ s: stdio({ pages: tools('echo') }) })
    const echo = tool(hub, 'mcp__s__echo')
    await hub.close()
    const result = await echo.execute({}, context())
    expect(result.isError).toBe(true)
    expect(result.content).toContain('was not sent')
    await hub.reconnect()
    expect(starts()).toBe(1)
  })

  // The reader leaves after four lines (the handshake, the list and one call) while the server lives on.
  // It says so in the file `left` once nothing holds the reading end of the harness's pipe any more.
  const fourLines = (left: string): string =>
    `i=0; while [ $i -lt 4 ] && IFS= read -r line; do printf '%s\\n' "$line"; i=$((i+1)); done; exec 0<&- 3<&-; : > ${left}`
  it.skipIf(process.platform === 'win32')(
    'is started again when it stopped reading its input but still runs',
    async () => {
      const config = stdio({ ignoreStdinEnd: true })
      const quote = (part: string): string => `'${part.replaceAll("'", "'\\''")}'`
      const quoted = [config.command ?? '', ...(config.args ?? [])].map(quote)
      const left = join(dir, 'left')
      const hub = await connect({
        s: {
          ...config,
          command: '/bin/sh',
          args: [
            '-c',
            `exec 3<&0 0</dev/null; (${fourLines(quote(left))}) <&3 | (exec 3<&-; ${quoted.join(' ')}) & exec 3<&-; wait`,
          ],
        },
      })
      expect(await call(hub, 'mcp__s__echo', { n: 1 })).toEqual({ content: '{"n":1}' })

      // Until the reader has left, the pipe accepts a write nobody reads: that call would wait
      // for an answer, and the harness would learn of the closed input only from a later write.
      await vi.waitFor(() => expect(existsSync(left)).toBe(true), 10_000)
      const lost = await call(hub, 'mcp__s__echo', { n: 2 })
      expect(lost).toMatchObject({
        isError: true,
        content: expect.stringContaining('the server closed its input'),
      })
      expect(await call(hub, 'mcp__s__echo', { n: 3 })).toEqual({ content: '{"n":3}' })
      expect(starts()).toBe(2)
      expect(callsReceived('echo')).toBe(2)
      expect(hub.status()[0]?.state).toBe('connected')
    },
  )

  it('stops a reconnect that is still waiting for the server when it is closed', async () => {
    const hub = await connect({ s: stdio({ pages: tools('crash', 'echo'), hangStarts: [2] }) })
    await call(hub, 'mcp__s__crash')
    const pending = call(hub, 'mcp__s__echo')
    while (starts() < 2) await sleep(20)
    const pid = Number(readFileSync(join(dir, 'starts'), 'utf8').split('\n')[1])
    const began = Date.now()
    await hub.close()
    expect(Date.now() - began).toBeLessThan(10_000)
    expect((await pending).isError).toBe(true)
    expect(() => process.kill(pid, 0)).toThrow()
    expect(callsReceived('echo')).toBe(0)
  })
})

describe('a server that failed at start-up', () => {
  it('offers its tools once the user has it reconnected', async () => {
    const hub = await connect({ s: stdio({ pages: tools('echo'), failStarts: [1] }) })
    expect(hub.status()[0]).toMatchObject({ state: 'failed', tools: [] })
    expect(hub.status()[0]?.error).not.toContain('next call')
    let changes = 0
    hub.onToolsChanged(() => (changes += 1))

    await hub.reconnect()
    expect(changes).toBe(1)
    expect(names(hub)).toEqual(['mcp__s__echo'])
    expect(await call(hub, 'mcp__s__echo', { a: 1 })).toEqual({ content: '{"a":1}' })
  })
})

describe('a tool list that changes', () => {
  it('is replaced after a reconnect: new tools appear, removed ones answer with an error', async () => {
    const hub = await connect({
      s: stdio({ pagesByStart: [tools('crash', 'echo', 'cwd'), tools('crash', 'echo', 'env')] }),
    })
    const removed = tool(hub, 'mcp__s__cwd')
    const kept = tool(hub, 'mcp__s__echo')
    let changes = 0
    const stop = hub.onToolsChanged(() => (changes += 1))
    await call(hub, 'mcp__s__crash')

    const gone = await removed.execute({}, context())
    expect(gone.isError).toBe(true)
    expect(gone.content).toContain('no longer offers the tool "cwd"')
    expect(gone.content).toContain('was not sent')
    expect(callsReceived('cwd')).toBe(0)

    expect(changes).toBe(1)
    expect(names(hub)).toEqual(['mcp__s__crash', 'mcp__s__echo', 'mcp__s__env'])
    // A tool the server still offers unchanged stays the same object.
    expect(tool(hub, 'mcp__s__echo')).toBe(kept)
    expect(hub.status()[0]?.tools).toEqual(names(hub))

    stop()
    await call(hub, 'mcp__s__crash')
    await hub.reconnect()
    expect(changes).toBe(1)
  })

  it('follows notifications/tools/list_changed without a reconnect', async () => {
    const changedEcho = {
      name: 'echo',
      description: 'Now described differently.',
      inputSchema: { type: 'object' },
    }
    const hub = await connect({
      s: stdio({
        pages: tools('change_tools', 'echo', 'cwd'),
        pagesAfterChange: [[...(tools('change_tools', 'env')[0] ?? []), changedEcho]],
      }),
    })
    const before = tool(hub, 'mcp__s__echo')
    let changes = 0
    hub.onToolsChanged(() => (changes += 1))

    expect(await call(hub, 'mcp__s__change_tools')).toEqual({ content: 'changed' })
    await expect.poll(() => changes).toBe(1)
    expect(names(hub)).toEqual(['mcp__s__change_tools', 'mcp__s__env', 'mcp__s__echo'])
    expect(tool(hub, 'mcp__s__echo').spec.description).toContain('Now described differently.')
    expect(tool(hub, 'mcp__s__echo')).not.toBe(before)
    expect(starts()).toBe(1)
    // The tool object the loop may still hold calls the tool as it is now.
    expect(await before.execute({ x: 1 }, context())).toEqual({ content: '{"x":1}' })
  })

  it('applies the limits on names to a list that arrives later', async () => {
    const hub = await connect({
      s: stdio({
        pages: tools('change_tools'),
        pagesAfterChange: [[{ name: 'bad name' }, { name: 'ok' }, { name: 'change_tools' }]],
      }),
    })
    let changes = 0
    hub.onToolsChanged(() => (changes += 1))
    await call(hub, 'mcp__s__change_tools')
    await expect.poll(() => changes).toBe(1)
    expect(names(hub)).toEqual(['mcp__s__ok', 'mcp__s__change_tools'])
    expect(hub.notes().join('\n')).toContain('skipped 1 tool(s)')
  })

  it('is read again when the user asks, and stays as it is when nothing changed', async () => {
    const hub = await connect({ s: stdio({ pages: tools('echo') }) })
    let changes = 0
    hub.onToolsChanged(() => (changes += 1))
    await hub.reconnect()
    expect(changes).toBe(0)
    expect(starts()).toBe(1)
    const listed = readFileSync(join(dir, 'log.jsonl'), 'utf8').match(/"tools\/list"/g)
    expect(listed).toHaveLength(2)
  })

  it('reads the list again when the server announced a change while it was first listing', async () => {
    const hub = await connect({
      s: stdio({
        pages: tools('old'),
        changeWhileListing: true,
        pagesAfterChange: tools('new'),
      }),
    })
    const changed = new Promise<void>((resolve) => hub.onToolsChanged(resolve))
    if (names(hub)[0] !== 'mcp__s__new') await changed
    expect(names(hub)).toEqual(['mcp__s__new'])
  })
})

describe('a streamable HTTP server', () => {
  interface Sent {
    method: string
    session: string | undefined
    body: { id?: number; method?: string; params?: Record<string, unknown> } | undefined
  }

  /** Hands out `s1`, `s2`, … and only knows the sessions in `live`. */
  function server(pagesBySession: (session: number) => unknown[]) {
    const sent: Sent[] = []
    const live = new Set<string>()
    const state = { issued: 0, down: false, calls: 0 }
    const json = (body: unknown, headers: Record<string, string> = {}): Response =>
      new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json', ...headers },
      })
    const fetchFn = (async (_input: string | URL | Request, init: RequestInit = {}) => {
      const session = new Headers(init.headers).get('mcp-session-id') ?? undefined
      const body =
        typeof init.body === 'string' ? (JSON.parse(init.body) as Sent['body']) : undefined
      sent.push({ method: init.method ?? 'GET', session, body })
      if (state.down) throw new TypeError('fetch failed')
      if (init.method === 'DELETE') return new Response(null, { status: 204 })
      const { id, method, params } = body ?? {}
      if (method === 'initialize') {
        state.issued += 1
        live.add(`s${state.issued}`)
        return json(
          {
            jsonrpc: '2.0',
            id,
            result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } },
          },
          { 'Mcp-Session-Id': `s${state.issued}` },
        )
      }
      if (session === undefined || !live.has(session)) return new Response(null, { status: 404 })
      if (id === undefined) return new Response(null, { status: 202 })
      if (method === 'tools/list') {
        return json({
          jsonrpc: '2.0',
          id,
          result: { tools: pagesBySession(Number(session.slice(1))) },
        })
      }
      state.calls += 1
      return json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `${session}:${JSON.stringify(params?.arguments)}` }],
        },
      })
    }) as typeof fetch
    return { fetch: fetchFn, sent, live, state }
  }

  const remote: McpServerConfig = {
    url: 'https://mcp.example.test/mcp',
    args: [],
    env: {},
    headers: {},
    enabled: true,
    timeoutMs: 15_000,
  }

  it('gets a new session when the old one expired, and the refused call runs once', async () => {
    const fake = server(() => [{ name: 'echo' }])
    const hub = await connect({ remote }, { fetch: fake.fetch })
    fake.live.clear()

    const result = await call(hub, 'mcp__remote__echo', { n: 1 })
    expect(result).toEqual({ content: 's2:{"n":1}' })
    expect(fake.state.calls).toBe(1)
    const calls = fake.sent.filter((request) => request.body?.method === 'tools/call')
    expect(calls.map((request) => request.session)).toEqual(['s1', 's2'])
    expect(hub.status()).toEqual([
      { name: 'remote', state: 'connected', tools: ['mcp__remote__echo'] },
    ])
  })

  it('picks up the tools of the new session', async () => {
    const fake = server((session) =>
      session === 1 ? [{ name: 'echo' }, { name: 'old' }] : [{ name: 'echo' }, { name: 'new' }],
    )
    const hub = await connect({ remote }, { fetch: fake.fetch })
    const old = tool(hub, 'mcp__remote__old')
    fake.live.clear()

    const result = await old.execute({}, context())
    expect(result.isError).toBe(true)
    expect(result.content).toContain('no longer offers the tool "old"')
    expect(fake.state.calls).toBe(0)
    expect(names(hub)).toEqual(['mcp__remote__echo', 'mcp__remote__new'])
  })

  it('does not send a call again that failed on the way, and stays connected', async () => {
    const fake = server(() => [{ name: 'echo' }])
    const hub = await connect({ remote }, { fetch: fake.fetch })
    fake.state.down = true
    const failed = await call(hub, 'mcp__remote__echo')
    expect(failed.isError).toBe(true)
    expect(failed.content).toContain('failed')
    expect(fake.sent.filter((request) => request.body?.method === 'tools/call')).toHaveLength(1)

    fake.state.down = false
    expect(await call(hub, 'mcp__remote__echo', { n: 2 })).toEqual({ content: 's1:{"n":2}' })
    expect(fake.state.issued).toBe(1)
  })

  it('follows a list_changed notification that arrives on a response stream', async () => {
    let listed = 0
    const fetchFn = (async (_input: string | URL | Request, init: RequestInit = {}) => {
      if (init.method === 'DELETE') return new Response(null, { status: 204 })
      const { id, method } = JSON.parse(String(init.body)) as { id?: number; method?: string }
      const reply = (result: unknown): Response =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
          headers: { 'content-type': 'application/json' },
        })
      if (id === undefined) return new Response(null, { status: 202 })
      if (method === 'initialize') {
        return reply({
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: true } },
        })
      }
      if (method === 'tools/list') {
        listed += 1
        return reply({
          tools: listed === 1 ? [{ name: 'echo' }] : [{ name: 'echo' }, { name: 'more' }],
        })
      }
      const events = [
        { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
        { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'done' }] } },
      ]
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      })
    }) as typeof fetch
    const hub = await connect({ remote }, { fetch: fetchFn })
    expect(await call(hub, 'mcp__remote__echo')).toEqual({ content: 'done' })
    await expect.poll(() => names(hub)).toEqual(['mcp__remote__echo', 'mcp__remote__more'])
  })
})

describe('inside the loop', () => {
  // A server's tools may have side effects and one connection is reconnected for all of them.
  it('never offers its tools for parallel execution, also after the list changed', async () => {
    const hub = await connect({
      s: stdio({ pages: tools('change_tools', 'echo'), pagesAfterChange: tools('env') }),
    })
    expect(hub.tools.map((entry) => entry.concurrent)).toEqual([undefined, undefined])
    const changed = new Promise<void>((resolve) => hub.onToolsChanged(resolve))
    await call(hub, 'mcp__s__change_tools')
    await changed
    expect(hub.tools.map((entry) => entry.concurrent)).toEqual([undefined])
  })

  /** A registry kept in step with the hub, the way the composition root does it. */
  function registryOf(hub: McpHub): ToolRegistry {
    const registry = new ToolRegistry(hub.tools)
    let registered = names(hub)
    hub.onToolsChanged(() => {
      for (const name of registered) registry.unregister(name)
      for (const entry of hub.tools) registry.register(entry)
      registered = names(hub)
    })
    return registry
  }

  class RecordingLLM extends ScriptedLLM {
    readonly sent: ToolSpec[][] = []
    override chat(request: ChatRequest, onDelta?: Parameters<ScriptedLLM['chat']>[1]) {
      this.sent.push(request.tools ?? [])
      return super.chat(request, onDelta)
    }
  }

  it('logs every change of the tool list before the request that carries it', async () => {
    const hub = await connect({
      s: stdio({ pagesByStart: [tools('crash', 'cwd'), tools('crash', 'echo')] }),
    })
    const llm = new RecordingLLM([
      { toolCalls: [{ id: 'c1', name: 'mcp__s__crash', arguments: '{}' }] },
      { toolCalls: [{ id: 'c2', name: 'mcp__s__cwd', arguments: '{}' }] },
      { toolCalls: [{ id: 'c3', name: 'mcp__s__cwd', arguments: '{}' }] },
      { toolCalls: [{ id: 'c4', name: 'mcp__s__echo', arguments: '{"text":"hi"}' }] },
      { text: 'done' },
    ])
    const session = new MemorySession()
    await runTurn(
      {
        llm,
        tools: registryOf(hub),
        permissions: new StaticPermissions('allow'),
        approver: staticApprover({ decision: 'allow' }),
        context: noContext,
        compactor: noCompaction,
        limits: { maxSteps: 10, maxToolResultChars: 10_000, maxTurnTokens: 0 },
      },
      session,
      'go',
    )

    const events = session.events()
    const changes = events.filter((event) => event.type === 'tools')
    expect(
      changes.map((event) => ({
        added: event.added.map((spec) => spec.name),
        removed: event.removed,
      })),
    ).toEqual([
      { added: ['mcp__s__crash', 'mcp__s__cwd'], removed: [] },
      { added: ['mcp__s__echo'], removed: ['mcp__s__cwd'] },
    ])

    // Each request carried exactly the list the log gives for that point.
    const requests = events.filter(
      (event) => event.type === 'message' && event.message.role === 'assistant',
    )
    expect(requests).toHaveLength(llm.sent.length)
    requests.forEach((reply, index) => {
      const before = events.filter((event) => event.seq < reply.seq)
      expect(llm.sent[index]).toEqual(projectTools(before))
    })
    expect(llm.sent[0]?.map((spec) => spec.name)).toEqual(['mcp__s__crash', 'mcp__s__cwd'])
    expect(llm.sent[3]?.map((spec) => spec.name)).toEqual(['mcp__s__crash', 'mcp__s__echo'])

    const results = events.flatMap((event) =>
      event.type === 'message' && event.message.role === 'tool' ? [event.message] : [],
    )
    // The call that found the server gone restarted it and learnt the tool is no longer there.
    expect(results[1]?.content).toContain('no longer offers the tool "cwd"')
    expect(results[2]?.content).toContain('Unknown tool "mcp__s__cwd"')
    expect(results[3]?.content).toBe('{"text":"hi"}')
    expect(callsReceived('cwd')).toBe(0)
    expect(callsReceived('echo')).toBe(1)
  })
})
