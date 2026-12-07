import { describe, expect, it } from 'vitest'
import type { ProviderConfig } from '../core/config.ts'
import {
  ContextOverflowError,
  HarnessError,
  ProviderError,
  RequestAbortedError,
} from '../core/errors.ts'
import { estimateTokens } from '../core/tokens.ts'
import type { ChatDelta, ChatRequest, Message } from '../core/types.ts'
import { createProvider, type ProviderOptions } from './index.ts'

const API_KEY = 'sk-test-secret-0123456789'

const config: ProviderConfig = {
  baseUrl: 'https://llm.test/v1',
  apiKeyEnv: 'TEST_API_KEY',
  model: 'test-model',
  contextWindow: 64_000,
  maxOutputTokens: 1_000,
  maxRetries: 3,
  requestTimeoutMs: 5_000,
}

type Reply = Response | Error | ((init: RequestInit) => Response | Promise<Response>)

interface Harness {
  provider: ReturnType<typeof createProvider>
  calls: Array<{ url: string; init: RequestInit; body: Record<string, any> }>
  sleeps: number[]
}

function setup(replies: Reply[], overrides: Partial<ProviderOptions> = {}): Harness {
  const queue = [...replies]
  const calls: Harness['calls'] = []
  const sleeps: number[] = []
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) })
    const reply = queue.shift()
    if (reply === undefined) throw new Error('test: no reply left')
    if (reply instanceof Error) throw reply
    return typeof reply === 'function' ? reply(init) : reply
  }) as typeof fetch
  const provider = createProvider({
    config,
    env: { TEST_API_KEY: API_KEY },
    fetch: fakeFetch,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    random: () => 0.5,
    ...overrides,
  })
  return { provider, calls, sleeps }
}

const encoder = new TextEncoder()

/** A 200 response whose body arrives in exactly the given pieces. */
function streamOf(pieces: Array<string | Uint8Array>, tail?: 'error' | 'hang'): Response {
  let i = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const piece = pieces[i++]
      if (piece !== undefined) {
        controller.enqueue(typeof piece === 'string' ? encoder.encode(piece) : piece)
      } else if (tail === 'error') {
        controller.error(new TypeError('socket hang up'))
      } else if (tail !== 'hang') {
        controller.close()
      } else {
        return new Promise<void>(() => {})
      }
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function sse(chunks: unknown[], done = true): string {
  return (
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') +
    (done ? 'data: [DONE]\n\n' : '')
  )
}

function delta(fields: Record<string, unknown>, finish: string | null = null) {
  return { choices: [{ index: 0, delta: fields, finish_reason: finish }] }
}

function textStream(text = 'ok'): Response {
  return streamOf([sse([delta({ content: text }), delta({}, 'stop')])])
}

function failure(status: number, error: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error }), { status, headers })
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
  it('uses the output limit of the request in place of the configured one', async () => {
    const { provider, calls } = setup([textStream(), textStream()])

    expect(provider.maxOutputTokens).toBe(1_000)
    await provider.chat({ messages: ask.messages, maxOutputTokens: 2_500 })
    await provider.chat({ messages: ask.messages })

    expect(calls.map((call) => (call.body as { max_tokens?: number }).max_tokens)).toEqual([
      2_500, 1_000,
    ])
  })

  it('posts a streaming chat-completions request with usage enabled', async () => {
    const { provider, calls } = setup([textStream()], {
      config: { ...config, baseUrl: 'https://llm.test/v1/', temperature: 0.2 },
    })
    await provider.chat({
      messages: ask.messages,
      tools: [{ name: 'read', description: 'Read a file.', parameters: { type: 'object' } }],
    })

    const [call] = calls
    expect(call!.url).toBe('https://llm.test/v1/chat/completions')
    expect(call!.init.method).toBe('POST')
    expect((call!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${API_KEY}`)
    expect(call!.body).toMatchObject({
      model: 'test-model',
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 1_000,
      temperature: 0.2,
      tools: [
        {
          type: 'function',
          function: { name: 'read', description: 'Read a file.', parameters: { type: 'object' } },
        },
      ],
    })
  })

  it('omits tools and temperature when they are not set', async () => {
    const { provider, calls } = setup([textStream(), textStream()])
    await provider.chat(ask)
    await provider.chat({ ...ask, tools: [] })
    for (const call of calls) {
      expect(call.body).not.toHaveProperty('tools')
      expect(call.body).not.toHaveProperty('temperature')
    }
  })

  it('maps tool calls, tool results and reasoning onto the wire format, without provider data', async () => {
    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'list' },
      {
        role: 'assistant',
        content: '',
        reasoning: 'I should look.',
        providerData: { provider: 'anthropic', data: '[]' },
        toolCalls: [
          { id: 'c1', name: 'glob', arguments: '{"pattern":"*"}' },
          { id: 'c2', name: 'pwd', arguments: '' },
        ],
      },
      { role: 'tool', toolCallId: 'c1', name: 'glob', content: 'a.ts' },
      { role: 'tool', toolCallId: 'c2', name: 'pwd', content: 'boom', isError: true },
      { role: 'assistant', content: 'done' },
    ]
    const { provider, calls } = setup([textStream()])
    await provider.chat({ messages })

    expect(calls[0]!.body.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'list' },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'I should look.',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'glob', arguments: '{"pattern":"*"}' } },
          { id: 'c2', type: 'function', function: { name: 'pwd', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'a.ts' },
      { role: 'tool', tool_call_id: 'c2', content: 'boom' },
      { role: 'assistant', content: 'done' },
    ])
  })

  it('leaves the reasoning out of an assistant message that has nothing else', async () => {
    const messages: Message[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', reasoning: 'I will call a tool.' },
      { role: 'user', content: 'continue' },
      { role: 'assistant', content: 'done', reasoning: 'Finished.' },
    ]
    const { provider, calls } = setup([textStream()])
    await provider.chat({ messages })

    expect(calls[0]!.body.messages).toEqual([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '' },
      { role: 'user', content: 'continue' },
      { role: 'assistant', content: 'done', reasoning_content: 'Finished.' },
    ])
  })

  it('keeps a query string on the base URL after the route', async () => {
    const { provider, calls } = setup([textStream()], {
      config: { ...config, baseUrl: 'https://llm.test/openai/?api-version=2024-10-21' },
    })
    await provider.chat(ask)
    expect(calls[0]!.url).toBe('https://llm.test/openai/chat/completions?api-version=2024-10-21')
  })

  it('exposes the configured model and context window', () => {
    const { provider } = setup([])
    expect(provider.model).toBe('test-model')
    expect(provider.contextWindow).toBe(64_000)
  })
})

describe('streaming', () => {
  const chunks = [
    delta({ role: 'assistant', content: '' }),
    delta({ reasoning_content: '想一想 ' }),
    delta({ reasoning_content: 'ok' }),
    delta({ content: 'Héllo ' }),
    delta({ content: '世界 🌏' }),
    delta({}, 'stop'),
    { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7 } },
  ]

  it('streams reasoning and text deltas and returns the complete message', async () => {
    const { provider } = setup([streamOf([sse(chunks)])])
    const deltas: ChatDelta[] = []
    const response = await provider.chat(ask, (d) => deltas.push(d))

    expect(deltas).toEqual([
      { type: 'reasoning', text: '想一想 ' },
      { type: 'reasoning', text: 'ok' },
      { type: 'text', text: 'Héllo ' },
      { type: 'text', text: '世界 🌏' },
    ])
    expect(response).toEqual({
      message: { role: 'assistant', content: 'Héllo 世界 🌏', reasoning: '想一想 ok' },
      usage: { inputTokens: 12, outputTokens: 7 },
      finishReason: 'stop',
    })
  })

  it('gives the same result wherever the byte stream is split', async () => {
    const bytes = encoder.encode(sse(chunks).replaceAll('\n', '\r\n'))
    const expected = await setup([streamOf([bytes])]).provider.chat(ask)
    const splits: Uint8Array[][] = []
    for (let i = 1; i < bytes.length; i++) splits.push([bytes.slice(0, i), bytes.slice(i)])
    for (const size of [1, 2, 3, 5]) {
      const parts: Uint8Array[] = []
      for (let i = 0; i < bytes.length; i += size) parts.push(bytes.slice(i, i + size))
      splits.push(parts)
    }
    for (const parts of splits) {
      const { provider } = setup([streamOf(parts)])
      let text = ''
      const response = await provider.chat(ask, (d) => {
        if (d.type === 'text') text += d.text
      })
      expect(response).toEqual(expected)
      expect(text).toBe('Héllo 世界 🌏')
    }
  })

  it('accepts `reasoning` as an alias of `reasoning_content`', async () => {
    const { provider } = setup([
      streamOf([sse([delta({ reasoning: 'hmm' }), delta({ content: 'x' }, 'stop')])]),
    ])
    expect((await provider.chat(ask)).message.reasoning).toBe('hmm')
  })

  it('accepts a stream that ends after finish_reason without [DONE]', async () => {
    const { provider } = setup([
      streamOf([sse([delta({ content: 'x' }), delta({}, 'stop')], false)]),
    ])
    expect((await provider.chat(ask)).message.content).toBe('x')
  })

  it('assembles interleaved tool-call fragments by index', async () => {
    const call = (index: number, fields: Record<string, unknown>) =>
      delta({ tool_calls: [{ index, ...fields }] })
    const { provider } = setup([
      streamOf([
        sse([
          delta({ content: 'Looking.' }),
          call(1, { id: 'call_b', type: 'function', function: { name: 'gr', arguments: '' } }),
          call(0, {
            id: 'call_a',
            type: 'function',
            function: { name: 'read', arguments: '{"pa' },
          }),
          call(1, { function: { name: 'ep', arguments: '{"pattern"' } }),
          call(0, { function: { arguments: 'th":"a.ts"}' } }),
          call(1, { function: { arguments: ':"x"}' } }),
          delta({}, 'tool_calls'),
        ]),
      ]),
    ])
    const deltas: ChatDelta[] = []
    const response = await provider.chat(ask, (d) => deltas.push(d))

    expect(response.finishReason).toBe('tool_calls')
    expect(response.message.toolCalls).toEqual([
      { id: 'call_a', name: 'read', arguments: '{"path":"a.ts"}' },
      { id: 'call_b', name: 'grep', arguments: '{"pattern":"x"}' },
    ])
    expect(deltas).toEqual([{ type: 'text', text: 'Looking.' }])
  })

  it('generates distinct ids for tool calls that arrive without one', async () => {
    const { provider } = setup([
      streamOf([
        sse([
          delta({ tool_calls: [{ index: 0, function: { name: 'a', arguments: '{}' } }] }),
          delta({ tool_calls: [{ index: 1, id: '', function: { name: 'b', arguments: '{}' } }] }),
          delta({}, 'tool_calls'),
        ]),
      ]),
    ])
    const calls = (await provider.chat(ask)).message.toolCalls!
    expect(calls.map((c) => c.name)).toEqual(['a', 'b'])
    expect(calls[0]!.id).not.toBe('')
    expect(calls[1]!.id).not.toBe('')
    expect(calls[0]!.id).not.toBe(calls[1]!.id)
  })

  it('keeps whole tool calls apart when the server omits index', async () => {
    const { provider } = setup([
      streamOf([
        sse([
          delta({ tool_calls: [{ id: 'x', function: { name: 'a', arguments: '{"n":' } }] }),
          delta({ tool_calls: [{ function: { arguments: '1}' } }] }),
          delta({ tool_calls: [{ id: 'y', function: { name: 'b', arguments: '{}' } }] }),
          delta({}, 'stop'),
        ]),
      ]),
    ])
    const response = await provider.chat(ask)
    expect(response.message.toolCalls).toEqual([
      { id: 'x', name: 'a', arguments: '{"n":1}' },
      { id: 'y', name: 'b', arguments: '{}' },
    ])
    expect(response.finishReason).toBe('tool_calls')
  })

  it.each([
    ['stop', 'stop'],
    ['length', 'length'],
    ['max_tokens', 'length'],
    ['content_filter', 'content_filter'],
    ['tool_calls', 'stop'],
    ['eos', 'stop'],
  ])('normalises finish reason %s to %s', async (raw, expected) => {
    const { provider } = setup([streamOf([sse([delta({ content: 'x' }, raw)])])])
    expect((await provider.chat(ask)).finishReason).toBe(expected)
  })
})

describe('usage', () => {
  const run = async (usage: unknown) => {
    const { provider } = setup([
      streamOf([sse([delta({ content: 'x' }, 'stop'), { choices: [], usage }])]),
    ])
    return (await provider.chat(ask)).usage
  }

  it('reads cached tokens in the OpenAI shape', async () => {
    expect(
      await run({
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 60 },
      }),
    ).toEqual({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 60 })
  })

  it('reads cached tokens in the DeepSeek shape, counting them inside inputTokens', async () => {
    expect(
      await run({
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_cache_hit_tokens: 70,
        prompt_cache_miss_tokens: 30,
      }),
    ).toEqual({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 70 })
  })

  it('reads usage attached to the final content chunk', async () => {
    const { provider } = setup([
      streamOf([
        sse([
          { ...delta({ content: 'x' }, 'stop'), usage: { prompt_tokens: 3, completion_tokens: 1 } },
        ]),
      ]),
    ])
    expect((await provider.chat(ask)).usage).toEqual({ inputTokens: 3, outputTokens: 1 })
  })

  it('estimates usage when the stream carries none', async () => {
    const messages: Message[] = [{ role: 'user', content: 'x'.repeat(400) }]
    const { provider } = setup([
      streamOf([sse([delta({ content: 'y'.repeat(80) }), delta({}, 'stop'), { usage: null }])]),
    ])
    const { usage } = await provider.chat({ messages })
    expect(usage.inputTokens).toBe(estimateTokens(messages))
    expect(usage.outputTokens).toBeGreaterThanOrEqual(20)
    expect(usage.cachedInputTokens).toBeUndefined()
  })
})

describe('retries', () => {
  it.each([408, 429, 500, 502, 503])('retries HTTP %i and then succeeds', async (status) => {
    const { provider, calls, sleeps } = setup([failure(status, { message: 'busy' }), textStream()])
    expect((await provider.chat(ask)).message.content).toBe('ok')
    expect(calls).toHaveLength(2)
    expect(sleeps).toHaveLength(1)
  })

  it('retries network errors', async () => {
    const { provider, calls } = setup([new TypeError('fetch failed'), textStream()])
    expect((await provider.chat(ask)).message.content).toBe('ok')
    expect(calls).toHaveLength(2)
  })

  it('backs off exponentially with jitter', async () => {
    const run = async (random: number) => {
      const h = setup([failure(500, {}), failure(500, {}), failure(500, {}), textStream()], {
        random: () => random,
      })
      await h.provider.chat(ask)
      return h.sleeps
    }
    const low = await run(0)
    const high = await run(0.999)
    expect(low[1]).toBe(low[0]! * 2)
    expect(low[2]).toBe(low[0]! * 4)
    expect(low[0]).toBeGreaterThan(0)
    expect(high[0]).toBeGreaterThan(low[0]!)
    expect(high[0]).toBeLessThanOrEqual(low[0]! * 2)
  })

  it('waits at least as long as Retry-After asks', async () => {
    const { provider, sleeps } = setup([
      failure(429, { message: 'slow down' }, { 'retry-after': '7' }),
      failure(503, {}, { 'retry-after': new Date(Date.now() + 20_000).toUTCString() }),
      textStream(),
    ])
    await provider.chat(ask)
    expect(sleeps[0]).toBe(7_000)
    expect(sleeps[1]).toBeGreaterThan(15_000)
    expect(sleeps[1]).toBeLessThanOrEqual(20_000)
  })

  it('fails instead of sleeping through an excessive Retry-After', async () => {
    const { provider, calls, sleeps } = setup([
      failure(429, { message: 'quota' }, { 'retry-after': '3600' }),
    ])
    const error = await rejection(provider.chat(ask))
    expect(error).toBeInstanceOf(ProviderError)
    expect(error).toMatchObject({ status: 429, retryable: true })
    expect(calls).toHaveLength(1)
    expect(sleeps).toHaveLength(0)
  })

  it('gives up after maxRetries retries with the last status', async () => {
    const { provider, calls } = setup(
      Array.from({ length: 9 }, () => failure(503, { message: 'down' })),
    )
    const error = await rejection(provider.chat(ask))
    expect(error).toBeInstanceOf(ProviderError)
    expect(error).toMatchObject({ status: 503, retryable: true })
    expect(error.message).toContain('down')
    expect(calls).toHaveLength(config.maxRetries + 1)
  })

  it.each([400, 401, 403, 404, 422])('does not retry HTTP %i', async (status) => {
    const { provider, calls } = setup([failure(status, { message: 'nope' }), textStream()])
    const error = await rejection(provider.chat(ask))
    expect(error).toBeInstanceOf(ProviderError)
    expect(error).toMatchObject({ status, retryable: false })
    expect(calls).toHaveLength(1)
  })

  it('does not retry an exhausted quota reported as 429', async () => {
    const { provider, calls } = setup([
      failure(429, { message: 'You exceeded your current quota', code: 'insufficient_quota' }),
    ])
    expect(await rejection(provider.chat(ask))).toMatchObject({ status: 429, retryable: false })
    expect(calls).toHaveLength(1)
  })

  it('retries a stream that breaks before any delta was emitted', async () => {
    const broken = streamOf([sse([delta({ role: 'assistant', content: '' })], false)], 'error')
    const truncated = streamOf([
      sse([delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'read' } }] })], false),
    ])
    const { provider, calls } = setup([broken, truncated, textStream('fresh')])
    const deltas: ChatDelta[] = []
    const response = await provider.chat(ask, (d) => deltas.push(d))
    expect(calls).toHaveLength(3)
    expect(deltas).toEqual([{ type: 'text', text: 'fresh' }])
    expect(response.message).toEqual({ role: 'assistant', content: 'fresh' })
  })

  it.each(['error', undefined] as const)(
    'does not retry once a delta was emitted (stream tail: %s)',
    async (tail) => {
      const { provider, calls } = setup([
        streamOf([sse([delta({ content: 'partial' })], false)], tail),
        textStream(),
      ])
      const deltas: ChatDelta[] = []
      const error = await rejection(provider.chat(ask, (d) => deltas.push(d)))
      expect(error).toBeInstanceOf(ProviderError)
      expect(error.retryable).toBe(true)
      expect(calls).toHaveLength(1)
      expect(deltas).toEqual([{ type: 'text', text: 'partial' }])
    },
  )

  it('retries an error object sent inside the stream before any delta', async () => {
    const { provider, calls } = setup([
      streamOf([sse([{ error: { message: 'overloaded', type: 'server_error' } }], false)]),
      textStream(),
    ])
    expect((await provider.chat(ask)).message.content).toBe('ok')
    expect(calls).toHaveLength(2)
  })

  it('retries a stream that completes without any completion', async () => {
    const { provider, calls } = setup([
      streamOf(['data: [DONE]\n\n']),
      streamOf([sse([{ id: 'x', choices: [] }, { choices: [null] }])]),
      textStream(),
    ])
    expect((await provider.chat(ask)).message.content).toBe('ok')
    expect(calls).toHaveLength(3)
  })

  it('retries a malformed chunk before any delta', async () => {
    const { provider, calls } = setup([streamOf(['data: {"choices":[{\n\n']), textStream()])
    expect((await provider.chat(ask)).message.content).toBe('ok')
    expect(calls).toHaveLength(2)
  })
})

describe('context overflow', () => {
  it.each([
    [400, { code: 'context_length_exceeded', message: 'Too long.' }],
    [
      400,
      {
        type: 'invalid_request_error',
        message:
          "This model's maximum context length is 131072 tokens. However, you requested 140000 tokens.",
      },
    ],
    [400, { message: 'prompt is too long: 250000 tokens > 200000 maximum' }],
    [422, { message: 'Input exceeds the context window of this model' }],
    [413, { message: 'Payload Too Large' }],
  ])('throws ContextOverflowError for HTTP %i %j', async (status, body) => {
    const { provider, calls } = setup([failure(status, body), textStream()])
    const error = await rejection(provider.chat(ask))
    expect(error).toBeInstanceOf(ContextOverflowError)
    expect(calls).toHaveLength(1)
  })

  it('recognises an overflow reported inside the stream', async () => {
    const { provider } = setup([
      streamOf([sse([{ error: { code: 'context_length_exceeded', message: 'too big' } }], false)]),
    ])
    expect(await rejection(provider.chat(ask))).toBeInstanceOf(ContextOverflowError)
  })

  it('retries a token rate limit reported inside the stream', async () => {
    const { provider, calls } = setup([
      streamOf([
        sse([{ error: { message: 'Too many tokens per minute', code: 'rate_limit_exceeded' } }]),
      ]),
      textStream(),
    ])
    expect((await provider.chat(ask)).message.content).toBe('ok')
    expect(calls).toHaveLength(2)
  })

  it('treats a token rate limit as retryable, not as overflow', async () => {
    const { provider, calls } = setup([
      failure(429, { message: 'Rate limit reached: too many tokens per minute' }),
      textStream(),
    ])
    expect((await provider.chat(ask)).message.content).toBe('ok')
    expect(calls).toHaveLength(2)
  })

  it('keeps other bad requests as ProviderError', async () => {
    const { provider } = setup([failure(400, { message: 'Invalid tool schema' })])
    const error = await rejection(provider.chat(ask))
    expect(error).toBeInstanceOf(ProviderError)
    expect(error).not.toBeInstanceOf(ContextOverflowError)
    expect(error.message).toContain('Invalid tool schema')
  })
})

describe('abort and timeout', () => {
  const hangingFetch = () => new Promise<Response>(() => {})

  it('rejects without a request when the signal is already aborted', async () => {
    const { provider, calls } = setup([textStream()])
    const error = await rejection(provider.chat({ ...ask, signal: AbortSignal.abort() }))
    expect(error).toMatchObject({ code: 'aborted' })
    expect(calls).toHaveLength(0)
  })

  it('rejects promptly when aborted while waiting for response headers', async () => {
    const { provider, calls } = setup([hangingFetch, textStream()])
    const controller = new AbortController()
    const pending = rejection(provider.chat({ ...ask, signal: controller.signal }))
    await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()
    const error = await pending
    expect(error).toBeInstanceOf(HarnessError)
    expect(error.code).toBe('aborted')
    expect(calls).toHaveLength(1)
    expect((calls[0]!.init.signal as AbortSignal).aborted).toBe(true)
  })

  it('rejects promptly when aborted mid-stream, without retrying', async () => {
    const { provider, calls } = setup([
      streamOf([sse([delta({ content: 'par' })], false)], 'hang'),
      textStream(),
    ])
    const controller = new AbortController()
    const error = await rejection(
      provider.chat({ ...ask, signal: controller.signal }, () => controller.abort()),
    )
    expect(error.code).toBe('aborted')
    expect(calls).toHaveLength(1)
  })

  it('carries an estimate of what an aborted stream used when the provider reported none', async () => {
    const { provider } = setup([
      streamOf([sse([delta({ content: 'partial text' })], false)], 'hang'),
    ])
    const controller = new AbortController()
    const error = await rejection(
      provider.chat({ ...ask, signal: controller.signal }, () => controller.abort()),
    )
    expect(error).toBeInstanceOf(RequestAbortedError)
    const { usage, estimated } = error as unknown as RequestAbortedError
    expect(estimated).toBe(true)
    expect(usage?.inputTokens).toBeGreaterThan(0)
    expect(usage?.outputTokens).toBeGreaterThan(0)
  })

  it('estimates Chinese text at a token per character, other text at one per four', async () => {
    const usageOf = async (prompt: string, reply: string) => {
      const { provider } = setup([streamOf([sse([delta({ content: reply })], false)], 'hang')])
      const controller = new AbortController()
      const error = await rejection(
        provider.chat(
          { messages: [{ role: 'user', content: prompt }], signal: controller.signal },
          () => controller.abort(),
        ),
      )
      expect(error).toMatchObject({ code: 'aborted', estimated: true })
      return (error as unknown as RequestAbortedError).usage
    }
    // Each message carries 4 tokens of overhead.
    expect(await usageOf('12345678', 'abcdefghijkl')).toEqual({ inputTokens: 6, outputTokens: 7 })
    expect(await usageOf('请解释这段代码。', '好的，这是一个排序函数')).toEqual({
      inputTokens: 12,
      outputTokens: 15,
    })
    // Mixed text, and a character outside the basic plane counted once.
    expect(await usageOf('修复 login 的 bug', '𠮷')).toEqual({ inputTokens: 10, outputTokens: 5 })
    // Vertical punctuation and the rarer kana blocks count as CJK too.
    expect(
      await usageOf('\uFE10\uFE11\uFE12\uFE19', '\u{1AFF0}\u{1AFF1}\u{1AFF2}\u{1AFF3}'),
    ).toEqual({
      inputTokens: 8,
      outputTokens: 8,
    })
  })

  it('carries the usage the provider reported before an aborted stream ended', async () => {
    const chunk = {
      ...delta({ content: 'par' }),
      usage: { prompt_tokens: 12, completion_tokens: 7 },
    }
    const { provider } = setup([streamOf([sse([chunk], false)], 'hang')])
    const controller = new AbortController()
    const error = await rejection(
      provider.chat({ ...ask, signal: controller.signal }, () => controller.abort()),
    )
    expect(error).toMatchObject({
      code: 'aborted',
      estimated: false,
      usage: { inputTokens: 12, outputTokens: 7 },
    })
  })

  it('rejects promptly when aborted during a retry backoff', async () => {
    const controller = new AbortController()
    const { provider, calls } = setup([failure(500, {}), textStream()], {
      sleep: undefined,
      config: { ...config, maxRetries: 1 },
      random: () => {
        queueMicrotask(() => controller.abort())
        return 0.5
      },
    })
    const startedAt = Date.now()
    const error = await rejection(provider.chat({ ...ask, signal: controller.signal }))
    expect(error.code).toBe('aborted')
    expect(Date.now() - startedAt).toBeLessThan(200)
    expect(calls).toHaveLength(1)
  })

  it('times out a stalled request and reports it as retryable', async () => {
    const { provider, calls } = setup([hangingFetch, hangingFetch], {
      config: { ...config, requestTimeoutMs: 20, maxRetries: 1 },
    })
    const error = await rejection(provider.chat(ask))
    expect(error).toBeInstanceOf(ProviderError)
    expect(error.retryable).toBe(true)
    expect(error.message).toContain('timed out')
    expect(calls).toHaveLength(2)
  })

  it('times out a stream that stalls after it started', async () => {
    const { provider } = setup([streamOf([sse([delta({ content: 'par' })], false)], 'hang')], {
      config: { ...config, requestTimeoutMs: 20 },
    })
    const error = await rejection(provider.chat(ask, () => {}))
    expect(error).toBeInstanceOf(ProviderError)
    expect(error.message).toContain('timed out')
  })
})

describe('API key', () => {
  it.each([{}, { TEST_API_KEY: '' }, { TEST_API_KEY: '  ' }])(
    'fails on the first chat() when the key is missing (%j)',
    async (env) => {
      const { provider, calls } = setup([textStream()], { env })
      const error = await rejection(provider.chat(ask))
      expect(error).toBeInstanceOf(HarnessError)
      expect(error.code).toBe('missing_api_key')
      expect(error.message).toContain('TEST_API_KEY')
      expect(calls).toHaveLength(0)
    },
  )

  it('redacts a key that the length limit of the error detail would cut in half', async () => {
    const { provider } = setup([failure(400, { message: `${'x'.repeat(490)} ${API_KEY}` })])
    const error = await rejection(provider.chat(ask))
    expect(error.message).not.toContain(API_KEY.slice(0, 7))
  })

  it('does not need a key until chat() is called', () => {
    expect(() => createProvider({ config, env: {} })).not.toThrow()
  })

  it('never includes the key in HTTP error messages', async () => {
    const { provider } = setup([
      failure(401, {
        message: `Incorrect API key provided: ${API_KEY}. Header: Bearer ${API_KEY}`,
      }),
    ])
    const error = await rejection(provider.chat(ask))
    expect(error.status).toBe(401)
    expect(error.message).not.toContain(API_KEY)
    expect(error.message).toContain('TEST_API_KEY')
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(API_KEY)
  })

  it('never includes the key in network or stream error messages', async () => {
    const leaky = new TypeError('fetch failed', {
      cause: new Error(`bad header "Authorization: Bearer ${API_KEY}"`),
    })
    const network = setup([leaky], { config: { ...config, maxRetries: 0 } })
    const first = await rejection(network.provider.chat(ask))
    expect(first).toBeInstanceOf(ProviderError)
    expect(String(first.stack) + first.message + String(first.cause)).not.toContain(API_KEY)

    const stream = setup(
      [streamOf([sse([{ error: { message: `key ${API_KEY} rejected` } }], false)])],
      { config: { ...config, maxRetries: 0 } },
    )
    const second = await rejection(stream.provider.chat(ask))
    expect(second.message).not.toContain(API_KEY)
    expect(second.message).toContain('rejected')
  })
})
