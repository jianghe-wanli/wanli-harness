import { afterEach, describe, expect, it } from 'vitest'
import type { ProviderConfig } from '../core/config.ts'
import { ContextOverflowError, ProviderError } from '../core/errors.ts'
import type { ChatDelta, ChatRequest, Message } from '../core/types.ts'
import { json, pieces, startFakeServer, stream, type FakeServer, type Reply } from './testing.ts'
import { createProvider } from './index.ts'

const API_KEY = 'AIzaTestKey0123456789abcdef'

const base: ProviderConfig = {
  api: 'gemini',
  baseUrl: '',
  apiKeyEnv: 'TEST_API_KEY',
  model: 'gemini-3-test',
  contextWindow: 1_000_000,
  maxOutputTokens: 4_000,
  maxRetries: 3,
  requestTimeoutMs: 5_000,
}

let server: FakeServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

async function setup(replies: Reply[], config: Partial<ProviderConfig> = {}) {
  server = await startFakeServer(replies)
  const sleeps: number[] = []
  const provider = createProvider({
    config: { ...base, baseUrl: `${server.url}/v1beta`, ...config },
    env: { TEST_API_KEY: API_KEY },
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    random: () => 0.5,
  })
  return { provider, requests: server.requests, sleeps }
}

function sse(chunks: unknown[]): string {
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join('')
}

function chunk(
  parts: Array<Record<string, unknown>>,
  finishReason?: string,
  usageMetadata?: Record<string, number>,
) {
  return {
    candidates: [
      { content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}), index: 0 },
    ],
    ...(usageMetadata ? { usageMetadata } : {}),
  }
}

function textReply(text = 'ok'): Reply {
  return stream([
    sse([chunk([{ text }], 'STOP', { promptTokenCount: 5, candidatesTokenCount: 1 })]),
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
  it('posts a streamGenerateContent request with the key in a header, not the URL', async () => {
    const { provider, requests } = await setup([textReply()], { temperature: 0.3 })
    await provider.chat({
      messages: [{ role: 'system', content: 'Be brief.' }, ...ask.messages],
      tools: [{ name: 'read', description: 'Read a file.', parameters: { type: 'object' } }],
    })

    const request = requests[0]!
    expect(request.method).toBe('POST')
    expect(request.url).toBe('/v1beta/models/gemini-3-test:streamGenerateContent?alt=sse')
    expect(request.headers['x-goog-api-key']).toBe(API_KEY)
    expect(request.headers.authorization).toBeUndefined()
    expect(request.body).toEqual({
      systemInstruction: { parts: [{ text: 'Be brief.' }] },
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      tools: [
        {
          functionDeclarations: [
            { name: 'read', description: 'Read a file.', parametersJsonSchema: { type: 'object' } },
          ],
        },
      ],
      generationConfig: {
        maxOutputTokens: 4_000,
        temperature: 0.3,
        thinkingConfig: { includeThoughts: true },
      },
    })
    expect(provider.id).toBe('gemini')
  })

  it('accepts a model name with the models/ prefix and keeps a query on the base URL', async () => {
    server = await startFakeServer([textReply()])
    const provider = createProvider({
      config: { ...base, baseUrl: `${server.url}/v1beta/?x=1`, model: 'models/gemini-3-test' },
      env: { TEST_API_KEY: API_KEY },
    })
    await provider.chat(ask)
    expect(server.requests[0]!.url).toBe(
      '/v1beta/models/gemini-3-test:streamGenerateContent?alt=sse&x=1',
    )
  })

  it('sends tool calls and their results as function parts', async () => {
    const { provider, requests } = await setup([textReply()], { model: 'gemini-2.5-test' })
    const messages: Message[] = [
      { role: 'user', content: 'list' },
      {
        role: 'assistant',
        content: 'Looking.',
        toolCalls: [
          { id: 'c1', name: 'glob', arguments: '{"pattern":"*"}' },
          { id: 'c2', name: 'read', arguments: 'not json' },
        ],
      },
      { role: 'tool', toolCallId: 'c1', name: 'glob', content: 'a.ts' },
      { role: 'tool', toolCallId: 'c2', name: 'read', content: 'bad arguments', isError: true },
    ]
    await provider.chat({ messages })

    expect(requests[0]!.body.contents).toEqual([
      { role: 'user', parts: [{ text: 'list' }] },
      {
        role: 'model',
        parts: [
          { text: 'Looking.' },
          { functionCall: { id: 'c1', name: 'glob', args: { pattern: '*' } } },
          { functionCall: { id: 'c2', name: 'read', args: {} } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'c1', name: 'glob', response: { output: 'a.ts' } } },
          { functionResponse: { id: 'c2', name: 'read', response: { error: 'bad arguments' } } },
        ],
      },
    ])
  })

  it('maps the thinking setting to a level or a budget', async () => {
    const { requests } = await setup([textReply(), textReply(), textReply(), textReply()])
    const url = `${server!.url}/v1beta`
    const send = (config: Partial<ProviderConfig>) =>
      createProvider({
        config: { ...base, baseUrl: url, ...config },
        env: { TEST_API_KEY: API_KEY },
      }).chat(ask)
    await send({ thinking: 'Low' })
    await send({ thinkingBudgetTokens: 2_000 })
    await send({ thinking: 'off' })
    await send({ thinking: 'off', thinkingBudgetTokens: 0 })

    const thinking = requests.map((request) => request.body.generationConfig.thinkingConfig)
    expect(thinking).toEqual([
      { includeThoughts: true, thinkingLevel: 'low' },
      { includeThoughts: true, thinkingBudget: 2_000 },
      undefined,
      { thinkingBudget: 0 },
    ])
  })
})

describe('response', () => {
  it('streams thought summaries and text across awkward chunk boundaries', async () => {
    const body = sse([
      chunk([{ text: 'Let me ', thought: true }]),
      chunk([{ text: 'think.', thought: true }, { text: 'Héllo ' }]),
      chunk([{ text: '世界', thoughtSignature: 'final-sig' }], 'STOP', {
        promptTokenCount: 100,
        cachedContentTokenCount: 60,
        toolUsePromptTokenCount: 5,
        candidatesTokenCount: 7,
        thoughtsTokenCount: 30,
        totalTokenCount: 142,
      }),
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
    expect(response.usage).toEqual({ inputTokens: 105, outputTokens: 37, cachedInputTokens: 60 })
  })

  it('returns function calls as tool calls and echoes their thought signatures', async () => {
    const turn = sse([
      chunk([
        {
          functionCall: { id: 'fc_1', name: 'read', args: { path: 'a.ts' } },
          thoughtSignature: 'SIG-A',
        },
      ]),
      chunk([{ functionCall: { name: 'glob', args: {} } }], 'STOP'),
    ])
    const { provider, requests } = await setup([stream([turn]), textReply()])
    const first = await provider.chat(ask)
    const calls = first.message.toolCalls!

    expect(first.finishReason).toBe('tool_calls')
    expect(calls[0]).toEqual({ id: 'fc_1', name: 'read', arguments: '{"path":"a.ts"}' })
    expect(calls[1]).toMatchObject({ name: 'glob', arguments: '{}' })
    expect(calls[1]!.id).toMatch(/^call_[0-9a-f]{32}$/)

    expect(first.message.providerData).toEqual({
      provider: 'gemini',
      data: JSON.stringify({ signatures: { fc_1: 'SIG-A' } }),
    })
    // As after a restart: the message comes back from the JSON log, to a provider that never saw the turn.
    const resumed = createProvider({
      config: { ...base, baseUrl: server!.url },
      env: { TEST_API_KEY: API_KEY },
    })
    await resumed.chat({
      messages: [
        ...ask.messages,
        JSON.parse(JSON.stringify(first.message)) as Message,
        { role: 'tool', toolCallId: 'fc_1', name: 'read', content: 'x' },
        { role: 'tool', toolCallId: calls[1]!.id, name: 'glob', content: 'y' },
      ],
    })
    expect(requests[1]!.body.contents[1].parts).toEqual([
      {
        functionCall: { id: 'fc_1', name: 'read', args: { path: 'a.ts' } },
        thoughtSignature: 'SIG-A',
      },
      { functionCall: { id: calls[1]!.id, name: 'glob', args: {} } },
    ])
  })

  it.each([
    ['none', undefined],
    ['from another provider', { provider: 'anthropic', data: '{"signatures":{"old_1":"S"}}' }],
    ['not JSON', { provider: 'gemini', data: 'nope' }],
    ['of the wrong shape', { provider: 'gemini', data: '{"signatures":{"old_1":7}}' }],
  ])(
    'sends the documented placeholder for a logged tool call whose provider data is %s',
    async (_, providerData) => {
      const { provider, requests } = await setup([textReply()])
      await provider.chat({
        messages: [
          ...ask.messages,
          {
            role: 'assistant',
            content: '',
            ...(providerData ? { providerData } : {}),
            toolCalls: [
              { id: 'old_1', name: 'read', arguments: '{}' },
              { id: 'old_2', name: 'read', arguments: '{}' },
            ],
          },
          { role: 'tool', toolCallId: 'old_1', name: 'read', content: 'x' },
          { role: 'tool', toolCallId: 'old_2', name: 'read', content: 'y' },
        ],
      })
      expect(requests[0]!.body.contents[1].parts).toEqual([
        {
          functionCall: { id: 'old_1', name: 'read', args: {} },
          thoughtSignature: 'skip_thought_signature_validator',
        },
        { functionCall: { id: 'old_2', name: 'read', args: {} } },
      ])
    },
  )

  it.each([
    ['MAX_TOKENS', 'length'],
    ['SAFETY', 'content_filter'],
    ['RECITATION', 'content_filter'],
    ['PROHIBITED_CONTENT', 'content_filter'],
    ['OTHER', 'stop'],
  ])('maps finish reason %s to %s', async (reason, expected) => {
    const { provider } = await setup([stream([sse([chunk([{ text: 'x' }], reason)])])])
    expect((await provider.chat(ask)).finishReason).toBe(expected)
  })

  it('reports a blocked prompt instead of an empty answer', async () => {
    const { provider, requests } = await setup([
      stream([sse([{ promptFeedback: { blockReason: 'SAFETY' } }])]),
    ])
    const error = await rejection(provider.chat(ask))

    expect(error).toBeInstanceOf(ProviderError)
    expect(error.message).toContain('SAFETY')
    expect(requests).toHaveLength(1)
  })
})

describe('errors and retries', () => {
  const unavailable = json(503, {
    error: { code: 503, message: 'The model is overloaded.', status: 'UNAVAILABLE' },
  })

  it('retries an unavailable model and waits as long as RetryInfo asks', async () => {
    const limited = json(429, {
      error: {
        code: 429,
        message: 'Quota exceeded.',
        status: 'RESOURCE_EXHAUSTED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '9s' }],
      },
    })
    const { provider, requests, sleeps } = await setup([unavailable, limited, textReply('done')])
    const response = await provider.chat(ask)

    expect(response.message.content).toBe('done')
    expect(requests).toHaveLength(3)
    expect(sleeps[1]).toBe(9_000)
  })

  it('gives up after maxRetries with a retryable error', async () => {
    const { provider, requests } = await setup([unavailable, unavailable], { maxRetries: 1 })
    const error = await rejection(provider.chat(ask))

    expect(error).toBeInstanceOf(ProviderError)
    expect(error.retryable).toBe(true)
    expect(error.status).toBe(503)
    expect(requests).toHaveLength(2)
  })

  it('does not retry a rejected key and never echoes it', async () => {
    const { provider, requests } = await setup([
      json(400, [
        {
          error: {
            code: 400,
            message: `API key not valid: ${API_KEY}. Please pass a valid API key.`,
            status: 'INVALID_ARGUMENT',
          },
        },
      ]),
    ])
    const error = await rejection(provider.chat(ask))

    expect(error).toBeInstanceOf(ProviderError)
    expect(error.message).toContain('TEST_API_KEY')
    expect(error.message).not.toContain(API_KEY)
    expect(requests).toHaveLength(1)
  })

  it('reports an input over the token limit as a context overflow', async () => {
    const { provider } = await setup([
      json(400, {
        error: {
          code: 400,
          message:
            'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).',
          status: 'INVALID_ARGUMENT',
        },
      }),
    ])
    expect(await rejection(provider.chat(ask))).toBeInstanceOf(ContextOverflowError)
  })

  it('asks again when the model produced a malformed function call', async () => {
    const malformed = stream([sse([chunk([], 'MALFORMED_FUNCTION_CALL')])])
    const { provider, requests } = await setup([malformed, textReply('second')])
    expect((await provider.chat(ask)).message.content).toBe('second')
    expect(requests).toHaveLength(2)
  })

  it('retries an error object sent inside the stream before any content', async () => {
    const broken = stream([
      sse([{ error: { code: 500, message: 'Internal error', status: 'INTERNAL' } }]),
    ])
    const { provider, requests } = await setup([broken, textReply('second')])
    expect((await provider.chat(ask)).message.content).toBe('second')
    expect(requests).toHaveLength(2)
  })

  it('does not retry once a delta was emitted', async () => {
    const cut = stream([sse([chunk([{ text: 'par' }])])], 'reset')
    const { provider, requests } = await setup([cut, textReply()])
    const deltas: ChatDelta[] = []
    const error = await rejection(provider.chat(ask, (delta) => deltas.push(delta)))

    expect(error).toBeInstanceOf(ProviderError)
    expect(error.retryable).toBe(true)
    expect(deltas).toEqual([{ type: 'text', text: 'par' }])
    expect(requests).toHaveLength(1)
  })
})

describe('abort', () => {
  it('rejects with the usage the server reported when aborted mid-stream', async () => {
    const hanging = stream(
      [
        sse([
          chunk([{ text: 'partial' }], undefined, {
            promptTokenCount: 50,
            candidatesTokenCount: 2,
          }),
        ]),
      ],
      'hang',
    )
    const { provider } = await setup([hanging])
    const controller = new AbortController()
    const error = await rejection(
      provider.chat({ ...ask, signal: controller.signal }, () => controller.abort()),
    )

    expect(error).toMatchObject({
      code: 'aborted',
      estimated: false,
      usage: { inputTokens: 50, outputTokens: 2 },
    })
  })

  it('rejects at once when aborted before the response starts', async () => {
    const { provider } = await setup([() => {}])
    const controller = new AbortController()
    const pending = provider.chat({ ...ask, signal: controller.signal })
    setTimeout(() => controller.abort(), 20)

    expect(await rejection(pending)).toMatchObject({ code: 'aborted' })
  })
})
