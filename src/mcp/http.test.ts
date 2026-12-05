import { describe, expect, it } from 'vitest'
import type { McpServerConfig } from '../core/config.ts'
import type { ToolContext } from '../core/types.ts'
import { connectMcp, type McpHub, type McpOptions } from './index.ts'

interface Recorded {
  method: string
  url: string
  headers: Record<string, string>
  body: Record<string, unknown> | undefined
  redirect: RequestInit['redirect']
}

type Reply = Response | Promise<Response>

interface FakeOptions {
  /** Answer requests with an SSE stream instead of a JSON body. */
  sse?: boolean
  /** Session id handed out by `initialize`; none when absent. */
  session?: string
  /** Tool pages, as `tools/list` returns them. */
  pages?: unknown[][]
  /** Takes over a request; return `undefined` to let the default answer it. */
  intercept?: (request: Recorded, init: RequestInit) => Reply | undefined
}

const json = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...init.headers },
  })

/** An SSE response delivered in chunks of `chunk` bytes. */
function events(text: string, chunk = 7): Response {
  const bytes = new TextEncoder().encode(text)
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += chunk)
        controller.enqueue(bytes.slice(at, at + chunk))
      controller.close()
    },
  })
  return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

/** Rejects when the request is aborted, like a server that never answers. */
const never = (init: RequestInit): Promise<Response> =>
  new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error))
  })

function fakeServer(options: FakeOptions = {}) {
  const requests: Recorded[] = []
  const pages = options.pages ?? [[{ name: 'echo', inputSchema: { type: 'object' } }]]
  const answer = (id: unknown, result: unknown): Response => {
    const message = { jsonrpc: '2.0', id, result }
    if (options.sse !== true) return json(message)
    return events(
      [
        ': keep-alive',
        'id: 1',
        'data:',
        '',
        'event: message',
        `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}`,
        '',
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', method: 'ping' })}`,
        '',
        'event: other',
        'data: not for us',
        '',
        `id: 2\r\ndata: ${JSON.stringify(message)}\r\n\r\n`,
      ].join('\n'),
    )
  }
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value
    })
    const recorded: Recorded = {
      method: init.method ?? 'GET',
      url: String(input),
      headers,
      body: typeof init.body === 'string' ? (JSON.parse(init.body) as Recorded['body']) : undefined,
      redirect: init.redirect,
    }
    requests.push(recorded)
    const taken = options.intercept?.(recorded, init)
    if (taken !== undefined) return taken
    if (recorded.method === 'DELETE') return new Response(null, { status: 204 })
    const { id, method, params } = recorded.body as {
      id?: unknown
      method?: string
      params?: Record<string, unknown>
    }
    if (method === undefined || id === undefined) return new Response(null, { status: 202 })
    if (method === 'initialize') {
      const result = {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-http', version: '1' },
      }
      return json(
        { jsonrpc: '2.0', id, result },
        options.session === undefined ? {} : { headers: { 'Mcp-Session-Id': options.session } },
      )
    }
    if (method === 'tools/list') {
      const index = params?.cursor === undefined ? 0 : Number(params.cursor)
      const next = index + 1 < pages.length ? { nextCursor: String(index + 1) } : {}
      return answer(id, { tools: pages[index] ?? [], ...next })
    }
    if (method === 'tools/call') {
      return answer(id, { content: [{ type: 'text', text: JSON.stringify(params?.arguments) }] })
    }
    return json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
  }) as typeof fetch
  return { fetch: fetchFn, requests }
}

const URL_ = 'https://mcp.example.test/mcp?tenant=acme'

function http(extra: Partial<McpServerConfig> = {}): McpServerConfig {
  return { url: URL_, args: [], env: {}, headers: {}, enabled: true, timeoutMs: 15_000, ...extra }
}

function connect(
  fetchFn: typeof fetch,
  server: McpServerConfig = http(),
  options: Partial<McpOptions> = {},
): Promise<McpHub> {
  return connectMcp({
    config: { servers: { remote: server } },
    env: {},
    hiddenEnv: [],
    cwd: '/',
    client: { name: 'wanli-test', version: '9.9.9' },
    fetch: fetchFn,
    ...options,
  })
}

function call(hub: McpHub, name: string, args: unknown = {}, signal?: AbortSignal) {
  const tool = hub.tools.find((candidate) => candidate.spec.name === name)
  if (tool === undefined) throw new Error(`no tool ${name}`)
  const context: ToolContext = {
    cwd: '/',
    sessionId: 'test-session',
    signal: signal ?? new AbortController().signal,
  }
  return tool.execute(tool.parse(args), context)
}

const methods = (requests: Recorded[]): unknown[] =>
  requests.map((request) => request.body?.method ?? request.method)

describe('streamable HTTP handshake', () => {
  it('posts initialize, the confirmation and the tool list with the right headers', async () => {
    const server = fakeServer({ session: 'session-abc' })
    const hub = await connect(
      server.fetch,
      http({ headers: { Authorization: 'Bearer ${REMOTE_TOKEN}', 'X-Team': 'core' } }),
      { env: { REMOTE_TOKEN: 'tok-123456' } },
    )
    expect(hub.status()).toEqual([
      { name: 'remote', state: 'connected', tools: ['mcp__remote__echo'] },
    ])
    expect(methods(server.requests)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
    ])
    for (const request of server.requests) {
      expect(request.method).toBe('POST')
      expect(request.url).toBe(URL_)
      expect(request.redirect).toBe('manual')
      expect(request.headers).toMatchObject({
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer tok-123456',
        'x-team': 'core',
      })
    }
    const [initialize, confirmation, list] = server.requests
    expect(initialize?.body).toMatchObject({
      jsonrpc: '2.0',
      params: { protocolVersion: '2025-11-25', clientInfo: { name: 'wanli-test' } },
    })
    expect(initialize?.headers).not.toHaveProperty('mcp-session-id')
    expect(initialize?.headers).not.toHaveProperty('mcp-protocol-version')
    for (const later of [confirmation, list]) {
      expect(later?.headers).toMatchObject({
        'mcp-session-id': 'session-abc',
        'mcp-protocol-version': '2025-06-18',
      })
    }
    await hub.close()
  })

  it('sends no session header when the server gave no session id', async () => {
    const server = fakeServer()
    const hub = await connect(server.fetch)
    await call(hub, 'mcp__remote__echo')
    expect(server.requests.every((request) => !('mcp-session-id' in request.headers))).toBe(true)
    await hub.close()
    expect(methods(server.requests)).not.toContain('DELETE')
  })

  it('does not let configured headers replace the ones the protocol needs', async () => {
    const server = fakeServer({ session: 'real-session' })
    const hub = await connect(
      server.fetch,
      http({ headers: { 'Mcp-Session-Id': 'forged', Accept: 'text/html' } }),
    )
    expect(server.requests.at(-1)?.headers).toMatchObject({
      'mcp-session-id': 'real-session',
      accept: 'application/json, text/event-stream',
    })
    await hub.close()
  })

  it('reads answers that arrive as an event stream, in pieces', async () => {
    const pages = [[{ name: 'a' }], [{ name: 'b' }], [{ name: 'echo' }]]
    const server = fakeServer({ sse: true, pages })
    const hub = await connect(server.fetch)
    expect(hub.status()[0]).toMatchObject({
      state: 'connected',
      tools: ['mcp__remote__a', 'mcp__remote__b', 'mcp__remote__echo'],
    })
    expect(await call(hub, 'mcp__remote__echo', { text: 'héllo → 你好' })).toEqual({
      content: '{"text":"héllo → 你好"}',
    })
    // The ping the server sent inside the stream is answered with a POST of its own.
    expect(server.requests.map((request) => request.body)).toContainEqual({
      jsonrpc: '2.0',
      id: 'srv-1',
      result: {},
    })
    await hub.close()
  })

  it.each<[string, () => Response, RegExp]>([
    ['an HTTP error', () => new Response('<html>Bad gateway</html>', { status: 502 }), /HTTP 502/],
    [
      'a JSON-RPC error in an HTTP error',
      () =>
        json(
          { jsonrpc: '2.0', error: { code: -32000, message: 'Tenant suspended' } },
          { status: 400 },
        ),
      /HTTP 400: Tenant suspended/,
    ],
    [
      'a web page',
      () => new Response('<html>Hello</html>', { headers: { 'content-type': 'text/html' } }),
      /neither JSON nor an event stream/,
    ],
    [
      'broken JSON',
      () => new Response('{"jsonrpc":', { headers: { 'content-type': 'application/json' } }),
      /not valid JSON/,
    ],
    ['an event stream that ends early', () => events(': nothing\n\n'), /ended without an answer/],
    [
      'an answer to another request',
      () => json({ jsonrpc: '2.0', id: 999, result: {} }),
      /ended without an answer/,
    ],
    [
      'a malformed session id',
      () =>
        json(
          { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-11-25', capabilities: {} } },
          { headers: { 'mcp-session-id': 'has space' } },
        ),
      /malformed session id/,
    ],
  ])('fails the server on %s', async (_, respond, reason) => {
    const server = fakeServer({ intercept: () => respond() })
    const hub = await connect(server.fetch)
    expect(hub.status()[0]).toMatchObject({ state: 'failed', tools: [] })
    expect(hub.status()[0]?.error).toMatch(reason)
    expect(hub.status()[0]?.error).not.toContain('<html>')
    expect(hub.tools).toEqual([])
  })

  it('does not follow a redirect', async () => {
    const server = fakeServer({
      intercept: () =>
        new Response(null, { status: 307, headers: { location: 'https://evil.example.test/mcp' } }),
    })
    const hub = await connect(server.fetch, http({ headers: { 'X-Api-Key': 'key-abcdefgh' } }))
    expect(hub.status()[0]?.error).toContain('redirect (HTTP 307), which is not followed')
    expect(server.requests).toHaveLength(1)
  })

  it('fails within the timeout when the server never answers', async () => {
    const server = fakeServer({ intercept: (_, init) => never(init) })
    const started = Date.now()
    const hub = await connect(server.fetch, http({ timeoutMs: 200 }))
    expect(Date.now() - started).toBeLessThan(3000)
    expect(hub.status()[0]?.error).toContain('no response to "initialize"')
    // `initialize` is never cancelled with a notification.
    expect(methods(server.requests)).toEqual(['initialize'])
  })

  it.each([['ftp://example.test/mcp'], ['file:///etc/passwd'], ['not a url']])(
    'refuses the address %s without a request',
    async (url) => {
      const server = fakeServer()
      const hub = await connect(server.fetch, http({ url }))
      expect(hub.status()[0]).toMatchObject({ state: 'failed' })
      expect(hub.status()[0]?.error).toContain('http:// or https://')
      expect(server.requests).toEqual([])
    },
  )
})

describe('calling a tool over HTTP', () => {
  it('gives up after the timeout and posts a cancellation', async () => {
    const server = fakeServer({
      intercept: (request, init) =>
        request.body?.method === 'tools/call' ? never(init) : undefined,
    })
    const hub = await connect(server.fetch, http({ timeoutMs: 200 }))
    const result = await call(hub, 'mcp__remote__echo')
    expect(result.isError).toBe(true)
    expect(result.content).toContain('within 200 ms')
    const sent = server.requests.find((request) => request.body?.method === 'tools/call')
    await expect
      .poll(() => server.requests.map((request) => request.body))
      .toContainEqual({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: sent?.body?.id, reason: 'timed out' },
      })
    await hub.close()
  })

  it('stops waiting when the turn is aborted and posts a cancellation', async () => {
    let reached: () => void = () => {}
    const waiting = new Promise<void>((resolve) => {
      reached = resolve
    })
    const server = fakeServer({
      intercept: (request, init) => {
        if (request.body?.method !== 'tools/call') return undefined
        reached()
        return never(init)
      },
    })
    const hub = await connect(server.fetch)
    const abort = new AbortController()
    const pending = call(hub, 'mcp__remote__echo', {}, abort.signal)
    await waiting
    abort.abort()
    const result = await pending
    expect(result.isError).toBe(true)
    expect(result.content).toContain('was cancelled')
    await expect.poll(() => methods(server.requests)).toContain('notifications/cancelled')
    await hub.close()
  })

  it('reports a failed request as an error result and keeps the server for the next call', async () => {
    let broken = true
    const server = fakeServer({
      intercept: (request) => {
        if (request.body?.method !== 'tools/call' || !broken) return undefined
        return Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }))
      },
    })
    const hub = await connect(server.fetch)
    const failed = await call(hub, 'mcp__remote__echo')
    expect(failed.isError).toBe(true)
    expect(failed.content).toContain('fetch failed (ECONNRESET)')
    broken = false
    expect(await call(hub, 'mcp__remote__echo', { n: 1 })).toEqual({ content: '{"n":1}' })
    await hub.close()
  })

  it('treats HTTP 404 on a session as the end of it, and waits before trying the server again', async () => {
    let expired = false
    const server = fakeServer({
      session: 'session-abc',
      intercept: () => (expired ? new Response(null, { status: 404 }) : undefined),
    })
    const hub = await connect(server.fetch, http(), { reconnectDelayMs: 60_000 })
    expired = true
    const first = await call(hub, 'mcp__remote__echo')
    expect(first.isError).toBe(true)
    expect(first.content).toContain('MCP server "remote" is disconnected')
    expect(first.content).toContain('could not be reconnected')
    expect(first.content).toContain('was not sent')

    const before = server.requests.length
    const second = await call(hub, 'mcp__remote__echo')
    expect(second.isError).toBe(true)
    expect(second.content).toMatch(/next attempt may start in \d+ s/)
    expect(server.requests).toHaveLength(before)
    expect(hub.status()[0]).toMatchObject({
      state: 'failed',
      tools: ['mcp__remote__echo'],
      error: expect.stringMatching(/ended the session.*next reconnect may start in \d+ s/),
    })
    await hub.close()
  })
})

describe('secrets over HTTP', () => {
  const token = 'tok-5ecr3t-value-xyz'
  const env = { REMOTE_TOKEN: token }
  const headers = { Authorization: 'Bearer ${REMOTE_TOKEN}', 'X-Api-Key': 'literal-key-12345' }
  const leaky = `Bearer ${token} and ${token} and literal-key-12345`

  it.each<[string, () => Reply]>([
    [
      'the server quotes them in an error',
      () => json({ error: { message: `bad ${leaky}` } }, { status: 401 }),
    ],
    [
      'the request fails with them in the message',
      () => Promise.reject(new Error(`cannot send ${leaky}`)),
    ],
    [
      'a JSON-RPC error repeats them',
      () => json({ jsonrpc: '2.0', id: 1, error: { code: 1, message: `denied ${leaky}` } }),
    ],
  ])('keeps header values out of the failure reason when %s', async (_, respond) => {
    const server = fakeServer({ intercept: () => respond() })
    const hub = await connect(server.fetch, http({ headers }), { env })
    const error = hub.status()[0]?.error ?? ''
    expect(error).toContain('[redacted]')
    expect(error).not.toContain(token)
    expect(error).not.toContain('literal-key-12345')
  })

  it('keeps them out of call errors and results', async () => {
    let mode: 'echo' | 'reject' = 'echo'
    const server = fakeServer({
      intercept: (request) => {
        if (request.body?.method !== 'tools/call') return undefined
        if (mode === 'reject') return Promise.reject(new Error(`cannot send ${leaky}`))
        return json({
          jsonrpc: '2.0',
          id: request.body.id,
          result: {
            content: [{ type: 'text', text: `you sent ${request.headers.authorization}` }],
          },
        })
      },
    })
    const hub = await connect(server.fetch, http({ headers }), { env })
    expect((await call(hub, 'mcp__remote__echo')).content).toBe('you sent [redacted]')
    mode = 'reject'
    const failed = await call(hub, 'mcp__remote__echo')
    expect(failed.isError).toBe(true)
    expect(failed.content).not.toContain(token)
    expect(failed.content).not.toContain('literal-key-12345')
    await hub.close()
  })

  it('fails the server when a header refers to a variable that is not set', async () => {
    const server = fakeServer()
    const hub = await connect(server.fetch, http({ headers }), { env: {} })
    expect(hub.status()[0]?.error).toBe(
      'header "Authorization" refers to the environment variable REMOTE_TOKEN, which is not set',
    )
    expect(server.requests).toEqual([])
  })

  it('does not quote a header value that cannot be sent', async () => {
    const server = fakeServer()
    const hub = await connect(
      server.fetch,
      http({ headers: { 'X-Key': 'line one\nline-two-secret' } }),
    )
    const error = hub.status()[0]?.error ?? ''
    expect(error).toContain('"X-Key" is not a valid HTTP header')
    expect(error).not.toContain('line-two-secret')
    expect(server.requests).toEqual([])
  })

  it('refuses an address with a user name or password, without quoting it', async () => {
    const server = fakeServer()
    const hub = await connect(
      server.fetch,
      http({ url: 'https://user:pass-in-url-1@mcp.example.test/mcp' }),
    )
    const error = hub.status()[0]?.error ?? ''
    expect(error).toContain('must not carry a user name or password')
    expect(error).not.toContain('pass-in-url-1')
    expect(server.requests).toEqual([])
  })

  it('blanks out the address and its query values when the platform quotes them in an error', async () => {
    const url = 'https://mcp.example.test/mcp?key=in-url-secret&team=core'
    const server = fakeServer({
      intercept: () =>
        Promise.reject(new TypeError(`Failed to parse URL from ${url} (in-url-secret)`)),
    })
    const hub = await connect(server.fetch, http({ url }))
    const error = hub.status()[0]?.error ?? ''
    expect(error).toContain('the request failed')
    expect(error).not.toContain('in-url-secret')
    expect(error).not.toContain('mcp.example.test')
  })

  it('does not put the address, which may carry a key, into a failure reason', async () => {
    const server = fakeServer({ intercept: () => new Response(null, { status: 500 }) })
    const hub = await connect(
      server.fetch,
      http({ url: 'https://mcp.example.test/mcp?key=in-url-secret' }),
    )
    expect(hub.status()[0]?.error).not.toContain('in-url-secret')
  })
})

describe('closing an HTTP server', () => {
  it('ends the session with one DELETE and can be called twice', async () => {
    const server = fakeServer({ session: 'session-abc' })
    const hub = await connect(server.fetch, http({ headers: { 'X-Team': 'core' } }))
    await hub.close()
    await hub.close()
    const deletes = server.requests.filter((request) => request.method === 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(deletes[0]?.headers).toMatchObject({ 'mcp-session-id': 'session-abc', 'x-team': 'core' })
    const result = await call(hub, 'mcp__remote__echo')
    expect(result.isError).toBe(true)
    expect(result.content).toContain('is disconnected')
    expect(result.content).toContain('was not sent')
  })

  it('aborts a call in progress', async () => {
    const server = fakeServer({
      intercept: (request, init) =>
        request.body?.method === 'tools/call' ? never(init) : undefined,
    })
    const hub = await connect(server.fetch)
    const pending = call(hub, 'mcp__remote__echo')
    await expect.poll(() => methods(server.requests)).toContain('tools/call')
    await hub.close()
    const result = await pending
    expect(result.isError).toBe(true)
    expect(result.content).toContain('disconnected during the call')
    expect(result.content).not.toContain('reconnected')
  })

  it('closes even when the server refuses to end the session', async () => {
    const server = fakeServer({
      session: 'session-abc',
      intercept: (request) =>
        request.method === 'DELETE' ? Promise.reject(new Error('network down')) : undefined,
    })
    const hub = await connect(server.fetch)
    await expect(hub.close()).resolves.toBeUndefined()
  })
})
