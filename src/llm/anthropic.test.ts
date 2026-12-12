import { afterEach, describe, expect, it } from 'vitest'
import type { ProviderConfig } from '../core/config.ts'
import { ContextOverflowError, ProviderError, RequestAbortedError } from '../core/errors.ts'
import type { AssistantMessage, ChatDelta, ChatRequest, Message } from '../core/types.ts'
import { json, pieces, startFakeServer, stream, type FakeServer, type Reply } from './testing.ts'
import { createProvider, type ProviderOptions } from './index.ts'

const API_KEY = 'test-anthropic-key-0123456789'

const base: ProviderConfig = {
  api: 'anthropic',
  baseUrl: '',
  apiKeyEnv: 'TEST_API_KEY',
  model: 'claude-test',
  contextWindow: 200_000,
  maxOutputTokens: 4_000,
  maxRetries: 3,
  requestTimeoutMs: 5_000,
}

let server: FakeServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

async function setup(
  replies: Reply[],
  config: Partial<ProviderConfig> = {},
  overrides: Partial<ProviderOptions> = {},
) {
  server = await startFakeServer(replies)
  const sleeps: number[] = []
  const provider = createProvider({
    config: { ...base, baseUrl: server.url, ...config },
    env: { TEST_API_KEY: API_KEY },
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    random: () => 0.5,
    ...overrides,
  })
  return { provider, requests: server.requests, sleeps }
}

function sse(events: Array<Record<string, unknown>>): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('')
}

const start = (usage: Record<string, number> = { input_tokens: 10, output_tokens: 1 }) => ({
  type: 'message_start',
  message: { id: 'msg_1', role: 'assistant', content: [], usage },
})
const blockStart = (index: number, content_block: Record<string, unknown>) => ({
  type: 'content_block_start',
  index,
  content_block,
})
const blockDelta = (index: number, delta: Record<string, unknown>) => ({
  type: 'content_block_delta',
  index,
  delta,
})
const blockStop = (index: number) => ({ type: 'content_block_stop', index })
const end = (stop_reason: string, usage: Record<string, number> = { output_tokens: 5 }) => [
  { type: 'message_delta', delta: { stop_reason }, usage },
  { type: 'message_stop' },
]

function textReply(text = 'ok'): Reply {
  return stream([
    sse([
      start(),
      blockStart(0, { type: 'text', text: '' }),
      blockDelta(0, { type: 'text_delta', text }),
      blockStop(0),
      ...end('end_turn'),
    ]),
  ])
}

const ask: ChatRequest = { messages: [{ role: 'user', content: 'hi' }] }

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected a rejection')
}

describe('request', () => {
  it('posts a streaming Messages request with the key in a header', async () => {
    const { provider, requests } = await setup([textReply()], { temperature: 0.3 })
    await provider.chat({
      messages: [{ role: 'system', content: 'Be brief.' }, ...ask.messages],
      tools: [{ name: 'read', description: 'Read a file.', parameters: { type: 'object' } }],
    })

    const request = requests[0]!
    expect(request.method).toBe('POST')
    expect(request.url).toBe('/v1/messages')
    expect(request.headers['x-api-key']).toBe(API_KEY)
    expect(request.headers['anthropic-version']).toBe('2023-06-01')
    expect(request.headers.authorization).toBeUndefined()
    expect(request.body).toEqual({
      model: 'claude-test',
      max_tokens: 4_000,
      stream: true,
      temperature: 0.3,
      system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }],
        },
      ],
      tools: [{ name: 'read', description: 'Read a file.', input_schema: { type: 'object' } }],
    })
    expect(provider.id).toBe('anthropic')
  })

  it('does not repeat the version segment of a base URL that has one', async () => {
    server = await startFakeServer([textReply()])
    const provider = createProvider({
      config: { ...base, baseUrl: `${server.url}/proxy/v1/` },
      env: { TEST_API_KEY: API_KEY },
    })
    await provider.chat(ask)
    expect(server.requests[0]!.url).toBe('/proxy/v1/messages')
  })

  it('sends tool calls and their results as content blocks of alternating turns', async () => {
    const { provider, requests } = await setup([textReply()])
    const messages: Message[] = [
      { role: 'user', content: 'list' },
      {
        role: 'assistant',
        content: 'Looking.',
        reasoning: 'not sent back',
        toolCalls: [
          { id: 'toolu_1', name: 'glob', arguments: '{"pattern":"*"}' },
          { id: 'call:2', name: 'read', arguments: 'not json' },
        ],
      },
      { role: 'tool', toolCallId: 'toolu_1', name: 'glob', content: 'a.ts' },
      { role: 'tool', toolCallId: 'call:2', name: 'read', content: 'bad arguments', isError: true },
      { role: 'user', content: 'and now?' },
    ]
    await provider.chat({ messages })

    expect(requests[0]!.body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'list' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Looking.' },
          { type: 'tool_use', id: 'toolu_1', name: 'glob', input: { pattern: '*' } },
          { type: 'tool_use', id: 'call_2', name: 'read', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.ts' },
          { type: 'tool_result', tool_use_id: 'call_2', content: 'bad arguments', is_error: true },
          { type: 'text', text: 'and now?', cache_control: { type: 'ephemeral' } },
        ],
      },
    ])
  })

  it('maps the thinking setting to adaptive thinking with an effort', async () => {
    const { provider, requests } = await setup([textReply(), textReply(), textReply(), textReply()])
    const url = server!.url
    const make = (config: Partial<ProviderConfig>) =>
      createProvider({
        config: { ...base, baseUrl: url, temperature: 0.5, ...config },
        env: { TEST_API_KEY: API_KEY },
      })
    await provider.chat(ask)
    await make({ thinking: 'High' }).chat(ask)
    await make({ thinking: 'off' }).chat(ask)
    await make({ thinkingBudgetTokens: 2_000 }).chat(ask)

    expect(requests[0]!.body.thinking).toBeUndefined()
    expect(requests[1]!.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(requests[1]!.body.output_config).toEqual({ effort: 'high' })
    expect(requests[1]!.body.temperature).toBeUndefined()
    expect(requests[2]!.body.thinking).toEqual({ type: 'disabled' })
    expect(requests[2]!.body.temperature).toBe(0.5)
    expect(requests[3]!.body.thinking).toEqual({ type: 'enabled', budget_tokens: 2_000 })
  })

  it('keeps a thinking budget below the output limit of the request', async () => {
    const { provider, requests } = await setup([textReply(), textReply()], {
      thinkingBudgetTokens: 8_000,
    })
    await provider.chat(ask)
    await provider.chat({ ...ask, maxOutputTokens: 500 })

    expect(requests[0]!.body.thinking).toEqual({ type: 'enabled', budget_tokens: 3_999 })
    expect(requests[1]!.body.thinking).toBeUndefined()
  })
})

describe('response', () => {
  it('streams thinking and text in order across awkward chunk boundaries', async () => {
    const body = sse([
      start({
        input_tokens: 20,
        output_tokens: 1,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 300,
      }),
      { type: 'ping' },
      blockStart(0, { type: 'thinking', thinking: '', signature: '' }),
      blockDelta(0, { type: 'thinking_delta', thinking: 'Let me ' }),
      blockDelta(0, { type: 'thinking_delta', thinking: 'think.' }),
      blockDelta(0, { type: 'signature_delta', signature: 'sig' }),
      blockStop(0),
      blockStart(1, { type: 'text', text: '' }),
      blockDelta(1, { type: 'text_delta', text: 'Héllo ' }),
      blockDelta(1, { type: 'text_delta', text: '世界' }),
      blockStop(1),
      ...end('end_turn', { output_tokens: 42 }),
    ])
    const { provider } = await setup([stream(pieces(body, 7))])
    const deltas: ChatDelta[] = []
    const response = await provider.chat(ask, (delta) => deltas.push(delta))

    expect(deltas).toEqual([
      { type: 'reasoning', text: 'Let me ' },
      { type: 'reasoning', text: 'think.' },
      { type: 'text', text: 'Héllo ' },
      { type: 'text', text: '世界' },
    ])
    expect(response.message).toEqual({
      role: 'assistant',
      content: 'Héllo 世界',
      reasoning: 'Let me think.',
    })
    expect(response.finishReason).toBe('stop')
    expect(response.usage).toEqual({
      inputTokens: 420,
      outputTokens: 42,
      cachedInputTokens: 300,
      cacheWriteInputTokens: 100,
    })
  })

  it('assembles parallel tool calls from argument fragments', async () => {
    const body = sse([
      start(),
      blockStart(0, { type: 'text', text: '' }),
      blockDelta(0, { type: 'text_delta', text: 'Reading.' }),
      blockStop(0),
      blockStart(1, { type: 'tool_use', id: 'toolu_a', name: 'read', input: {} }),
      blockDelta(1, { type: 'input_json_delta', partial_json: '' }),
      blockDelta(1, { type: 'input_json_delta', partial_json: '{"path":' }),
      blockDelta(1, { type: 'input_json_delta', partial_json: '"a.ts"}' }),
      blockStop(1),
      blockStart(2, { type: 'tool_use', id: 'toolu_b', name: 'glob', input: {} }),
      blockStop(2),
      ...end('tool_use'),
    ])
    const { provider } = await setup([stream([body])])
    const response = await provider.chat(ask)

    expect(response.finishReason).toBe('tool_calls')
    expect(response.message.toolCalls).toEqual([
      { id: 'toolu_a', name: 'read', arguments: '{"path":"a.ts"}' },
      { id: 'toolu_b', name: 'glob', arguments: '' },
    ])
  })

  it('sends the thinking blocks of a tool-use turn back unchanged', async () => {
    const turn = sse([
      start(),
      blockStart(0, { type: 'thinking', thinking: '', signature: '' }),
      blockDelta(0, { type: 'thinking_delta', thinking: 'Need the file.' }),
      blockDelta(0, { type: 'signature_delta', signature: 'SIG' }),
      blockDelta(0, { type: 'signature_delta', signature: 'NATURE' }),
      blockStop(0),
      blockStart(1, { type: 'redacted_thinking', data: 'opaque' }),
      blockStop(1),
      blockStart(2, { type: 'tool_use', id: 'toolu_a', name: 'read', input: {} }),
      blockDelta(2, { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' }),
      blockStop(2),
      ...end('tool_use'),
    ])
    const { provider, requests } = await setup([stream([turn]), textReply(), textReply()], {
      thinking: 'medium',
    })
    const first = await provider.chat(ask)
    // As after a restart: the message comes back from the JSON log, to a provider that never saw the turn.
    const logged = JSON.parse(JSON.stringify(first.message)) as AssistantMessage
    const resumed = createProvider({
      config: { ...base, baseUrl: server!.url, thinking: 'medium' },
      env: { TEST_API_KEY: API_KEY },
    })
    const history: Message[] = [
      ...ask.messages,
      logged,
      { role: 'tool', toolCallId: 'toolu_a', name: 'read', content: 'contents' },
    ]
    await resumed.chat({ messages: history })

    expect(first.message.reasoning).toBe('Need the file.')
    expect(first.message.providerData?.provider).toBe('anthropic')
    expect(requests[1]!.body.messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Need the file.', signature: 'SIGNATURE' },
        { type: 'redacted_thinking', data: 'opaque' },
        { type: 'tool_use', id: 'toolu_a', name: 'read', input: { path: 'a.ts' } },
      ],
    })

    // A turn the log no longer matches (e.g. edited by compaction) goes back without its thinking.
    const edited: Message[] = [
      ...ask.messages,
      { ...first.message, content: 'changed' },
      { role: 'tool', toolCallId: 'toolu_a', name: 'read', content: 'contents' },
    ]
    await provider.chat({ messages: edited })
    expect(requests[2]!.body.messages[1].content).toEqual([
      { type: 'text', text: 'changed' },
      { type: 'tool_use', id: 'toolu_a', name: 'read', input: { path: 'a.ts' } },
    ])
  })

  it.each([
    ['none', undefined],
    ['from another provider', { provider: 'gemini', data: '[{"type":"thinking"}]' }],
    ['not JSON', { provider: 'anthropic', data: '{' }],
    [
      'with an unsigned block',
      { provider: 'anthropic', data: '[{"type":"thinking","thinking":"x"}]' },
    ],
  ])(
    'sends a logged tool-use turn without thinking when its provider data is %s',
    async (_, providerData) => {
      const { provider, requests } = await setup([textReply()], { thinking: 'medium' })
      await provider.chat({
        messages: [
          ...ask.messages,
          {
            role: 'assistant',
            content: '',
            reasoning: 'old',
            toolCalls: [{ id: 'toolu_a', name: 'read', arguments: '{}' }],
            ...(providerData ? { providerData } : {}),
          },
          { role: 'tool', toolCallId: 'toolu_a', name: 'read', content: 'contents' },
        ],
      })
      expect(requests[0]!.body.messages[1].content).toEqual([
        { type: 'tool_use', id: 'toolu_a', name: 'read', input: {} },
      ])
    },
  )

  it('does not store provider data for a turn without signed thinking', async () => {
    const { provider } = await setup([textReply()])
    expect((await provider.chat(ask)).message).toEqual({ role: 'assistant', content: 'ok' })
  })

  it.each([
    ['max_tokens', 'length'],
    ['model_context_window_exceeded', 'length'],
    ['refusal', 'content_filter'],
    ['stop_sequence', 'stop'],
    ['pause_turn', 'stop'],
  ])('maps stop reason %s to %s', async (stopReason, expected) => {
    const { provider } = await setup([
      stream([sse([start(), blockStart(0, { type: 'text', text: 'x' }), ...end(stopReason)])]),
    ])
    expect((await provider.chat(ask)).finishReason).toBe(expected)
  })
})

describe('errors and retries', () => {
  const overloaded = json(529, {
    type: 'error',
    error: { type: 'overloaded_error', message: 'Overloaded' },
  })

  it('retries an overloaded server and honours Retry-After', async () => {
    const limited = json(
      429,
      { type: 'error', error: { type: 'rate_limit_error', message: 'Slow down' } },
      { 'retry-after': '7' },
    )
    const { provider, requests, sleeps } = await setup([overloaded, limited, textReply('done')])
    const response = await provider.chat(ask)

    expect(response.message.content).toBe('done')
    expect(requests).toHaveLength(3)
    expect(sleeps[1]).toBe(7_000)
  })

  it('gives up after maxRetries with a retryable error', async () => {
    const { provider, requests } = await setup([overloaded, overloaded], { maxRetries: 1 })
    const error = await rejection(provider.chat(ask))

    expect(error).toBeInstanceOf(ProviderError)
    expect(error.retryable).toBe(true)
    expect(error.status).toBe(529)
    expect(requests).toHaveLength(2)
  })

  it('follows x-should-retry over the status code', async () => {
    const conflict = json(
      409,
      { type: 'error', error: { type: 'api_error', message: 'lock' } },
      { 'x-should-retry': 'true' },
    )
    const final = json(
      500,
      { type: 'error', error: { type: 'api_error', message: 'broken' } },
      { 'x-should-retry': 'false' },
    )
    const { provider, requests } = await setup([conflict, final])
    const error = await rejection(provider.chat(ask))

    expect(requests).toHaveLength(2)
    expect(error.message).toContain('broken')
  })

  it('does not retry a rejected key and never echoes it', async () => {
    const { provider, requests } = await setup([
      json(401, {
        type: 'error',
        error: { type: 'authentication_error', message: `invalid x-api-key ${API_KEY}` },
      }),
    ])
    const error = await rejection(provider.chat(ask))

    expect(error).toBeInstanceOf(ProviderError)
    expect(error.status).toBe(401)
    expect(error.message).toContain('TEST_API_KEY')
    expect(error.message).not.toContain(API_KEY)
    expect(requests).toHaveLength(1)
  })

  it('reports a prompt that is too long as a context overflow', async () => {
    const { provider } = await setup([
      json(400, {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'prompt is too long: 250000 tokens > 200000 maximum',
        },
      }),
    ])
    expect(await rejection(provider.chat(ask))).toBeInstanceOf(ContextOverflowError)
  })

  it('retries an error event that arrives before any content', async () => {
    const broken = stream([
      sse([start(), { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]),
    ])
    const { provider, requests } = await setup([broken, textReply('second')])
    expect((await provider.chat(ask)).message.content).toBe('second')
    expect(requests).toHaveLength(2)
  })

  it('does not retry once a delta was emitted', async () => {
    const cut = stream(
      [
        sse([
          start(),
          blockStart(0, { type: 'text', text: '' }),
          blockDelta(0, { type: 'text_delta', text: 'par' }),
        ]),
      ],
      'reset',
    )
    const { provider, requests } = await setup([cut, textReply()])
    const deltas: ChatDelta[] = []
    const error = await rejection(provider.chat(ask, (d) => deltas.push(d)))

    expect(error).toBeInstanceOf(ProviderError)
    expect(error.retryable).toBe(true)
    expect(deltas).toEqual([{ type: 'text', text: 'par' }])
    expect(requests).toHaveLength(1)
  })

  it('retries a stream that ends without a stop reason', async () => {
    const cut = stream([sse([start()])])
    const { provider, requests } = await setup([cut, textReply('whole')])
    expect((await provider.chat(ask)).message.content).toBe('whole')
    expect(requests).toHaveLength(2)
  })
})

describe('abort', () => {
  it('rejects with the usage the server reported when aborted mid-stream', async () => {
    const hanging = stream(
      [
        sse([
          start({ input_tokens: 50, output_tokens: 2, cache_read_input_tokens: 25 }),
          blockStart(0, { type: 'text', text: '' }),
          blockDelta(0, { type: 'text_delta', text: 'partial' }),
        ]),
      ],
      'hang',
    )
    const { provider } = await setup([hanging])
    const controller = new AbortController()
    const error = await rejection(
      provider.chat({ ...ask, signal: controller.signal }, () => controller.abort()),
    )

    expect(error).toBeInstanceOf(RequestAbortedError)
    expect(error).toMatchObject({
      estimated: false,
      usage: { inputTokens: 75, outputTokens: 2, cachedInputTokens: 25 },
    })
  })

  it('rejects at once when aborted before the response starts', async () => {
    const { provider } = await setup([() => {}])
    const controller = new AbortController()
    const pending = provider.chat({ ...ask, signal: controller.signal })
    setTimeout(() => controller.abort(), 20)

    expect(await rejection(pending)).toMatchObject({ code: 'aborted' })
  })

  it('times out a server that never answers', async () => {
    const { provider } = await setup([() => {}], { requestTimeoutMs: 30, maxRetries: 0 })
    const error = await rejection(provider.chat(ask))

    expect(error).toBeInstanceOf(ProviderError)
    expect(error.message).toContain('timed out')
  })
})
