import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG } from '../core/config.ts'
import { ContextOverflowError, HarnessError, RequestAbortedError } from '../core/errors.ts'
import { runTurn } from '../core/loop.ts'
import { COMPACTION_SUMMARY_PREFIX, projectMessages } from '../core/projection.ts'
import { estimateTokens } from '../core/tokens.ts'
import { ToolRegistry } from '../core/tool.ts'
import type { ChatRequest, Message, Session, SessionEvent } from '../core/types.ts'
import {
  MemorySession,
  ScriptedLLM,
  StaticPermissions,
  noContext,
  staticApprover,
} from '../testing/fakes.ts'
import { createCompactor, createSessionStore, rebuildSummaryRequests } from './index.ts'

const config = { thresholdRatio: 0.8, keepRecentTokens: 100 }

/** ~104 estimated tokens per message. */
const filler = (label: string): string => `${label} `.padEnd(400, '.')

async function add(session: Session, message: Message): Promise<SessionEvent> {
  return session.append({ type: 'message', message })
}

/** system prompt, then `rounds` × (user, assistant+2 calls, usage, tool, tool, assistant, usage). */
async function seed(session: Session, rounds: number, first = 1): Promise<void> {
  if (session.events().length === 0)
    await add(session, { role: 'system', content: 'SYSTEM PROMPT' })
  for (let round = first; round < first + rounds; round += 1) {
    await add(session, { role: 'user', content: filler(`ask-${round}`) })
    await add(session, {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: `c${round}a`, name: 'read', arguments: `{"path":"/src/a${round}.ts"}` },
        { id: `c${round}b`, name: 'read', arguments: `{"path":"/src/b${round}.ts"}` },
      ],
    })
    await session.append({ type: 'usage', usage: { inputTokens: 1, outputTokens: 1 }, model: 'm' })
    for (const suffix of ['a', 'b']) {
      await add(session, {
        role: 'tool',
        toolCallId: `c${round}${suffix}`,
        name: 'read',
        content: filler(`result-${round}${suffix}`),
      })
    }
    await add(session, { role: 'assistant', content: filler(`answer-${round}`) })
    await session.append({ type: 'usage', usage: { inputTokens: 1, outputTokens: 1 }, model: 'm' })
  }
}

/** The fake with the output limit a configured provider reports. */
function limited(llm: ScriptedLLM, maxOutputTokens: number): ScriptedLLM {
  return Object.assign(llm, { maxOutputTokens })
}

function compactionUsage(session: Session): SessionEvent[] {
  return session.events().filter((each) => each.type === 'usage' && each.source === 'compaction')
}

/** What tells two sendings apart: the messages and the output limit asked for. */
function sendings(
  requests: readonly { messages: Message[]; maxOutputTokens?: number }[],
): { messages: Message[]; maxOutputTokens: number | undefined }[] {
  return requests.map(({ messages, maxOutputTokens }) => ({ messages, maxOutputTokens }))
}

function requestText(llm: ScriptedLLM, index: number): string {
  const request = llm.requests[index]
  if (request === undefined) throw new Error(`no request ${index}`)
  return request.messages.map((message) => message.content).join('\n')
}

/** Asserts the projection is a well-formed conversation: no orphaned or missing tool messages. */
function expectWellFormed(messages: Message[]): void {
  const open = new Set<string>()
  for (const message of messages) {
    if (message.role === 'tool') {
      expect(open.has(message.toolCallId)).toBe(true)
      open.delete(message.toolCallId)
      continue
    }
    expect([...open]).toEqual([])
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) open.add(call.id)
    }
  }
  expect([...open]).toEqual([])
}

describe('shouldCompact', () => {
  const compactor = createCompactor({ config })
  const big: Message[] = [{ role: 'user', content: 'x'.repeat(4000) }]

  it('uses real usage when the last request reported it', () => {
    const base = { messages: big, contextWindow: 10_000 }
    expect(
      compactor.shouldCompact({ ...base, lastUsage: { inputTokens: 7000, outputTokens: 500 } }),
    ).toBe(false)
    expect(
      compactor.shouldCompact({ ...base, lastUsage: { inputTokens: 7900, outputTokens: 200 } }),
    ).toBe(true)
    expect(
      compactor.shouldCompact({
        messages: big,
        contextWindow: 1000,
        lastUsage: { inputTokens: 10, outputTokens: 5 },
      }),
    ).toBe(false)
  })

  it('falls back to the estimate without usage', () => {
    expect(estimateTokens(big)).toBe(1004)
    expect(compactor.shouldCompact({ messages: big, contextWindow: 1255 })).toBe(false)
    expect(compactor.shouldCompact({ messages: big, contextWindow: 1250 })).toBe(true)
  })
})

describe('compact', () => {
  it('returns undefined and asks nothing when there is too little to compact', async () => {
    const llm = new ScriptedLLM([])

    const short = new MemorySession()
    await seed(short, 1)
    const roomy = createCompactor({ config: { ...config, keepRecentTokens: 10_000 } })
    expect(await roomy.compact({ session: short, llm })).toBeUndefined()

    const tiny = new MemorySession()
    await add(tiny, { role: 'user', content: 'hi' })
    await add(tiny, { role: 'assistant', content: filler('long answer') })
    expect(await createCompactor({ config }).compact({ session: tiny, llm })).toBeUndefined()
    expect(await createCompactor({ config }).compact({ session: new MemorySession(), llm })).toBe(
      undefined,
    )

    expect(llm.requests).toHaveLength(0)
    expect(short.events().some((event) => event.type === 'compaction')).toBe(false)
  })

  it('appends one compaction event, logs the summary usage, and sends no tools', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const before = session.events().length
    const tokensBefore = estimateTokens(session.messages())
    const llm = new ScriptedLLM([{ text: '  ## Goal\nship it\n' }])

    const event = await createCompactor({ config }).compact({ session, llm })

    expect(event).toMatchObject({ type: 'compaction', summary: '## Goal\nship it', tokensBefore })
    expect(session.events().slice(before)).toEqual([
      expect.objectContaining({
        type: 'usage',
        model: 'scripted-model',
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
      event,
    ])
    expect(llm.requests).toHaveLength(1)
    expect(llm.requests[0]?.tools).toBeUndefined()

    const prompt = requestText(llm, 0)
    for (const section of [
      'Goal',
      'Constraints',
      'Progress',
      'Key decisions',
      'Files',
      'Next steps',
    ]) {
      expect(prompt).toContain(`## ${section}`)
    }
    expect(prompt).toContain('ask-1')
    expect(prompt).toContain('/src/a1.ts')
    expect(prompt).not.toContain('SYSTEM PROMPT')

    const messages = session.messages()
    expect(messages[0]).toEqual({ role: 'system', content: 'SYSTEM PROMPT' })
    expect(messages[1]).toEqual({
      role: 'user',
      content: `${COMPACTION_SUMMARY_PREFIX}## Goal\nship it`,
    })
    expect(estimateTokens(messages)).toBeLessThan(tokensBefore)
  })

  it('keeps about keepRecentTokens and never cuts through a tool exchange', async () => {
    for (let keepRecentTokens = 0; keepRecentTokens <= 1400; keepRecentTokens += 50) {
      const session = new MemorySession()
      await seed(session, 3)
      const llm = new ScriptedLLM([{ text: 'SUMMARY' }])
      const compactor = createCompactor({
        config: { ...config, keepRecentTokens },
        minCompactTokens: 0,
      })

      const event = await compactor.compact({ session, llm })
      if (event === undefined) {
        expect(estimateTokens(session.messages())).toBeLessThanOrEqual(keepRecentTokens + 10)
        continue
      }
      if (event.type !== 'compaction') throw new Error('expected a compaction event')

      const kept = session
        .events()
        .filter((each) => each.type === 'message' && each.seq >= event.firstKeptSeq)
        .map((each) => (each.type === 'message' ? each.message : undefined))
        .filter((message) => message !== undefined)
      expect(kept[0]?.role).not.toBe('tool')
      expect(estimateTokens(kept)).toBeLessThanOrEqual(keepRecentTokens)
      // The next legal cut further back would overshoot the budget.
      const all = projectMessages(session.events().filter((each) => each.type !== 'compaction'))
      const earlier = all.slice(0, all.length - kept.length)
      const previousStart = earlier.findLastIndex((message) => message.role !== 'tool')
      expect(estimateTokens(all.slice(previousStart))).toBeGreaterThan(keepRecentTokens)

      expectWellFormed(session.messages())
    }
  })

  it('merges the previous summary with only the messages added since', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const llm = new ScriptedLLM([{ text: 'FIRST SUMMARY' }, { text: 'SECOND SUMMARY' }])
    const compactor = createCompactor({ config: { ...config, keepRecentTokens: 150 } })

    const first = await compactor.compact({ session, llm })
    if (first?.type !== 'compaction') throw new Error('expected a compaction event')
    expect(requestText(llm, 0)).toContain('(none')

    await seed(session, 2, 4)
    const second = await compactor.compact({ session, llm })
    if (second?.type !== 'compaction') throw new Error('expected a compaction event')

    const prompt = requestText(llm, 1)
    expect(prompt).toContain('FIRST SUMMARY')
    expect(prompt).toContain('ask-4')
    expect(prompt).toContain('answer-3')
    expect(prompt).not.toContain('ask-1')
    expect(prompt).not.toContain('result-2a')
    expect(second.firstKeptSeq).toBeGreaterThan(first.firstKeptSeq)

    const messages = session.messages()
    expect(messages.slice(0, 2)).toEqual([
      { role: 'system', content: 'SYSTEM PROMPT' },
      { role: 'user', content: `${COMPACTION_SUMMARY_PREFIX}SECOND SUMMARY` },
    ])
    expectWellFormed(messages)

    expect(await compactor.compact({ session, llm })).toBeUndefined()
    expect(llm.requests).toHaveLength(2)
  })

  it('truncates tool results and arguments sent to the summariser', async () => {
    const session = new MemorySession()
    await add(session, { role: 'user', content: 'read the big file' })
    await add(session, {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c', name: 'write', arguments: `{"content":"${'A'.repeat(30_000)}"}` }],
    })
    await add(session, {
      role: 'tool',
      toolCallId: 'c',
      name: 'write',
      content: `HEAD${'B'.repeat(50_000)}TAIL`,
      isError: true,
    })
    await add(session, { role: 'assistant', content: 'kept' })
    const llm = new ScriptedLLM([{ text: 'SUMMARY' }])

    const event = await createCompactor({ config }).compact({ session, llm })

    expect(event).toMatchObject({ type: 'compaction', firstKeptSeq: 4 })
    const prompt = requestText(llm, 0)
    expect(prompt.length).toBeLessThan(8000)
    expect(prompt).toContain('HEAD')
    expect(prompt).toContain('TAIL')
    expect(prompt).toMatch(/\d+ characters omitted/)
    expect(prompt).toContain('tool error')
  })

  it('summarises in segments when the old history does not fit one request', async () => {
    const session = new MemorySession()
    await seed(session, 6)
    const llm = new ScriptedLLM(
      Array.from({ length: 20 }, (_, index) => ({ text: `SUMMARY ${index + 1}` })),
      2000,
    )

    const event = await createCompactor({ config }).compact({ session, llm })

    const count = llm.requests.length
    expect(count).toBeGreaterThan(1)
    expect(event).toMatchObject({ type: 'compaction', summary: `SUMMARY ${count}` })
    for (let index = 0; index < count; index += 1) {
      const prompt = requestText(llm, index)
      expect(estimateTokens(llm.requests[index]?.messages ?? [])).toBeLessThan(2000)
      if (index > 0) expect(prompt).toContain(`SUMMARY ${index}\n`)
    }
    const everything = llm.requests.map((_, index) => requestText(llm, index)).join('\n')
    for (const label of ['ask-1', 'result-3b', 'answer-5']) {
      expect(everything.split(label)).toHaveLength(2)
    }
    expect(
      session.events().filter((each) => each.type === 'usage' && each.model === llm.model),
    ).toHaveLength(count)
  })

  it('retries with smaller excerpts when the summary request overflows', async () => {
    const session = new MemorySession()
    await add(session, { role: 'user', content: 'go' })
    await add(session, { role: 'assistant', content: filler('thinking').repeat(40) })
    await add(session, { role: 'assistant', content: 'kept' })
    const overflow = { error: new ContextOverflowError() }
    const llm = new ScriptedLLM([overflow, overflow, { text: 'SUMMARY' }])

    const event = await createCompactor({ config }).compact({ session, llm })

    expect(event).toMatchObject({ type: 'compaction', summary: 'SUMMARY' })
    const sizes = llm.requests.map((_, index) => requestText(llm, index).length)
    expect(sizes).toHaveLength(3)
    expect(sizes[1]).toBeLessThan(sizes[0] ?? 0)
    expect(sizes[2]).toBeLessThan(sizes[1] ?? 0)
  })

  it('gives up with the overflow error, leaving the log uncompacted, when nothing fits', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const before = [...session.events()]
    const llm = new ScriptedLLM(
      Array.from({ length: 30 }, () => ({ error: new ContextOverflowError() })),
    )

    await expect(createCompactor({ config }).compact({ session, llm })).rejects.toBeInstanceOf(
      ContextOverflowError,
    )
    expect(llm.requests.length).toBeLessThan(10)
    expect(session.events()).toEqual(before)
  })

  it('passes other provider failures through and rejects an empty summary', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const compactor = createCompactor({ config })

    const failing = new ScriptedLLM([{ error: new Error('boom') }])
    await expect(compactor.compact({ session, llm: failing })).rejects.toThrow('boom')

    const silent = new ScriptedLLM([{ text: '   ' }])
    await expect(compactor.compact({ session, llm: silent })).rejects.toMatchObject({
      code: 'compaction_failed',
    })
    expect(session.events().some((event) => event.type === 'compaction')).toBe(false)
  })

  it('asks once more with twice the output limit when the limit was spent before any summary text', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const llm = limited(
      new ScriptedLLM([{ text: '', finishReason: 'length' }, { text: 'SUMMARY' }]),
      4096,
    )

    const event = await createCompactor({ config }).compact({ session, llm })

    if (event?.type !== 'compaction') throw new Error('expected a compaction event')
    expect(event.summary).toBe('SUMMARY')
    expect(llm.requests).toHaveLength(2)
    expect(llm.requests[0]?.maxOutputTokens).toBeUndefined()
    expect(llm.requests[1]?.maxOutputTokens).toBe(8192)
    expect(llm.requests[1]?.messages).toEqual(llm.requests[0]?.messages)
    // Both requests are in the log: a usage record each, and the limit of the second on the event.
    expect(compactionUsage(session)).toHaveLength(2)
    expect(event.request?.retryMaxOutputTokens).toBe(8192)
    expect(sendings(rebuildSummaryRequests(session.events()))).toEqual(sendings(llm.requests))
  })

  it('doubles the configured limit, not the tokens counted, when the provider reported no usage', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    // The fake's 5 output tokens stand for an estimate far below what the model really spent.
    const llm = limited(
      new ScriptedLLM([{ text: '', finishReason: 'length' }, { text: 'SUMMARY' }]),
      6000,
    )

    await createCompactor({ config }).compact({ session, llm })

    expect(llm.requests[1]?.maxOutputTokens).toBe(12_000)
  })

  it('doubles the tokens spent when the provider does not tell its limit', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const llm = new ScriptedLLM([{ text: '', finishReason: 'length' }, { text: 'SUMMARY' }])

    await createCompactor({ config }).compact({ session, llm })

    expect(llm.requests[1]?.maxOutputTokens).toBe(10)
  })

  it('never asks for more than 32768 output tokens', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const llm = limited(
      new ScriptedLLM([{ text: '', finishReason: 'length' }, { text: 'SUMMARY' }]),
      20_000,
    )

    await createCompactor({ config }).compact({ session, llm })

    expect(llm.requests[1]?.maxOutputTokens).toBe(32_768)
  })

  it('names the setting to raise when the retry spends its larger limit without text as well', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const llm = limited(
      new ScriptedLLM([
        { text: '', finishReason: 'length' },
        { text: '', finishReason: 'length' },
      ]),
      4096,
    )

    const failure = await createCompactor({ config })
      .compact({ session, llm })
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(HarnessError)
    expect(failure).toMatchObject({ code: 'compaction_failed' })
    const message = (failure as HarnessError).message
    expect(message).toContain('provider.maxOutputTokens')
    expect(message).toContain('5 output tokens')
    expect(message).toContain('left uncompacted')
    expect(message).toContain('8192')
    expect(llm.requests).toHaveLength(2)
    expect(session.events().some((event) => event.type === 'compaction')).toBe(false)
    expect(compactionUsage(session)).toHaveLength(2)
    // No summary event follows, yet the log alone gives both requests back.
    expect(sendings(rebuildSummaryRequests(session.events()))).toEqual(sendings(llm.requests))
  })

  it('has logged the first request by the time the retry is sent', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    let loggedAtRetry: SessionEvent[] = []
    const llm = limited(
      new ScriptedLLM([
        { text: '', finishReason: 'length' },
        () => {
          loggedAtRetry = compactionUsage(session)
          // The process goes away here: nothing after this point reaches the log.
          return { error: new Error('killed') }
        },
      ]),
      4096,
    )

    await expect(createCompactor({ config }).compact({ session, llm })).rejects.toThrow('killed')

    expect(loggedAtRetry).toHaveLength(1)
    expect(loggedAtRetry[0]).toMatchObject({ usage: { inputTokens: 10, outputTokens: 5 } })
    expect(sendings(rebuildSummaryRequests(session.events()))).toEqual(
      sendings(llm.requests.slice(0, 1)),
    )
  })

  it('rebuilds a failed retry and the compaction that later succeeded from a reopened file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wanli-compaction-'))
    try {
      const store = createSessionStore({ sessionsDir: join(root, 'sessions') })
      const session = await store.create({ cwd: root })
      await seed(session, 6)
      const spent = limited(
        new ScriptedLLM(
          [
            { text: 'PARTIAL' },
            { error: new ContextOverflowError() },
            { text: '', finishReason: 'length' },
            { text: '', finishReason: 'length' },
          ],
          2000,
        ),
        400,
      )
      await expect(createCompactor({ config }).compact({ session, llm: spent })).rejects.toThrow(
        'A retry with a limit of 800 ended the same way.',
      )
      await seed(session, 1, 7)
      const llm = limited(
        new ScriptedLLM(
          Array.from({ length: 30 }, (_, index) => ({ text: `SUMMARY ${index + 1}` })),
          2000,
        ),
        400,
      )
      const event = await createCompactor({ config }).compact({ session, llm })
      await session.close()

      expect(event?.type).toBe('compaction')
      const reopened = await store.open(session.meta.id)
      const rebuilt = rebuildSummaryRequests(reopened.events())
      expect(sendings(rebuilt)).toEqual(sendings([...spent.requests, ...llm.requests]))
      expect(rebuilt.filter((request) => request.maxOutputTokens === 800)).toHaveLength(1)
      expect(rebuilt.filter((request) => request.overflowed)).toHaveLength(1)
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  it('does not retry or blame the output limit for an empty summary that was not cut off', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const llm = limited(new ScriptedLLM([{ text: '' }, { text: 'NEVER ASKED' }]), 4096)

    await expect(createCompactor({ config }).compact({ session, llm })).rejects.toThrow(
      'The model returned an empty summary; the session was left uncompacted.',
    )
    expect(llm.requests).toHaveLength(1)
    expect(sendings(rebuildSummaryRequests(session.events()))).toEqual(sendings(llm.requests))
  })

  it('does not retry when the context window cannot hold a larger output limit', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    // 10 input tokens leave 3990 of the window: less than the limit the request already had.
    const llm = limited(
      new ScriptedLLM([{ text: '', finishReason: 'length' }, { text: 'NEVER ASKED' }], 4000),
      4096,
    )

    await expect(createCompactor({ config }).compact({ session, llm })).rejects.toThrow(
      'Raise provider.maxOutputTokens in the config and try again.',
    )
    expect(llm.requests).toHaveLength(1)
    expect(compactionUsage(session)).toHaveLength(1)
    expect(sendings(rebuildSummaryRequests(session.events()))).toEqual(sendings(llm.requests))
  })

  it('leaves the limit alone for a summary that was cut off after some text', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const llm = new ScriptedLLM([{ text: '## Goal', finishReason: 'length' }])

    const event = await createCompactor({ config }).compact({ session, llm })

    expect(llm.requests).toHaveLength(1)
    expect(event?.type === 'compaction' && event.request?.retryMaxOutputTokens).toBeUndefined()
  })

  it('marks a summary that hit the output limit as incomplete', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const llm = new ScriptedLLM([{ text: '## Goal\nship', finishReason: 'length' }])

    const event = await createCompactor({ config }).compact({ session, llm })

    if (event?.type !== 'compaction') throw new Error('expected a compaction event')
    expect(event.summary.startsWith('## Goal\nship\n\n[')).toBe(true)
    expect(event.summary).toContain('cut off')
    expect(session.messages()[1]?.content).toContain('cut off')
  })

  it('forwards the abort signal and stops when already aborted', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const compactor = createCompactor({ config })

    const live = new AbortController()
    const llm = new ScriptedLLM([{ text: 'SUMMARY' }])
    await compactor.compact({ session, llm, signal: live.signal })
    expect(llm.requests[0]?.signal).toBe(live.signal)

    const other = new MemorySession()
    await seed(other, 3)
    const idle = new ScriptedLLM([])
    await expect(
      compactor.compact({ session: other, llm: idle, signal: AbortSignal.abort() }),
    ).rejects.toThrow()
    expect(idle.requests).toHaveLength(0)
  })

  it('logs what an aborted summary request used before giving up', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const aborted = new RequestAbortedError(undefined, {
      usage: { inputTokens: 30, outputTokens: 4 },
      estimated: true,
    })
    const llm = new ScriptedLLM([{ error: aborted }])

    await expect(createCompactor({ config }).compact({ session, llm })).rejects.toBe(aborted)

    expect(
      session
        .events()
        .filter((event) => event.type === 'usage')
        .slice(-1),
    ).toMatchObject([
      {
        usage: { inputTokens: 30, outputTokens: 4 },
        source: 'compaction',
        aborted: true,
        estimated: true,
      },
    ])
  })

  it('survives a reopen of a JSONL session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wanli-compaction-'))
    try {
      const store = createSessionStore({ sessionsDir: join(root, 'sessions') })
      const session = await store.create({ cwd: root })
      await seed(session, 3)
      const llm = new ScriptedLLM([{ text: 'SUMMARY' }])

      const event = await createCompactor({ config }).compact({ session, llm })

      expect(event?.type).toBe('compaction')
      const reopened = await store.open(session.meta.id)
      expect(reopened.messages()).toEqual(session.messages())
      expect(reopened.messages()).toEqual(projectMessages(reopened.events()))
      expectWellFormed(reopened.messages())
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
})

describe('intermediate summaries', () => {
  const parts = (session: Session) =>
    session.events().filter((event) => event.type === 'compaction_part')

  it('logs the summary of every segment but the last as a compaction_part event', async () => {
    const session = new MemorySession()
    await seed(session, 6)
    const llm = new ScriptedLLM(
      Array.from({ length: 20 }, (_, index) => ({ text: `SUMMARY ${index + 1}` })),
      2000,
    )

    const event = await createCompactor({ config }).compact({ session, llm })

    const count = llm.requests.length
    expect(count).toBeGreaterThan(2)
    if (event?.type !== 'compaction') throw new Error('expected a compaction event')
    expect(parts(session).map((part) => part.summary)).toEqual(
      Array.from({ length: count - 1 }, (_, index) => `SUMMARY ${index + 1}`),
    )
    let last = 0
    for (const part of parts(session)) {
      if (part.type !== 'compaction_part') continue
      const covered = session.events().find((each) => each.seq === part.throughSeq)
      expect(covered?.type).toBe('message')
      expect(part.throughSeq).toBeGreaterThan(last)
      expect(part.throughSeq).toBeLessThan(event.firstKeptSeq)
      // The request that follows a part starts right after the messages the part covers.
      const next = llm.requests[parts(session).indexOf(part) + 1]?.messages[1]?.content ?? ''
      expect(next).toContain(`<previous_summary>\n${part.summary}\n</previous_summary>`)
      last = part.throughSeq
    }
    expect(session.events().filter((each) => each.type === 'compaction')).toEqual([event])
    expect(session.events().at(-1)).toBe(event)
  })

  it('marks the usage of summary requests with the compaction source', async () => {
    const session = new MemorySession()
    await seed(session, 6)
    const before = session.events().length
    const llm = new ScriptedLLM(
      Array.from({ length: 20 }, () => ({ text: 'SUMMARY' })),
      2000,
    )

    await createCompactor({ config }).compact({ session, llm })

    const usage = session
      .events()
      .slice(before)
      .filter((event) => event.type === 'usage')
    expect(usage).toHaveLength(llm.requests.length)
    for (const event of usage) {
      expect(event).toMatchObject({ source: 'compaction', model: llm.model })
    }
    for (const event of session.events().slice(0, before)) {
      expect(event).not.toHaveProperty('source')
    }
  })

  it('does not change what the model sees', async () => {
    const session = new MemorySession()
    await seed(session, 6)
    const llm = new ScriptedLLM(
      Array.from({ length: 20 }, (_, index) => ({ text: `SUMMARY ${index + 1}` })),
      2000,
    )
    const boom = { error: new Error('boom') }
    const failing = new ScriptedLLM([{ text: 'PARTIAL' }, boom], 2000)
    const before = session.messages()

    await expect(createCompactor({ config }).compact({ session, llm: failing })).rejects.toThrow(
      'boom',
    )
    expect(parts(session)).toHaveLength(1)
    expect(session.messages()).toEqual(before)

    await createCompactor({ config }).compact({ session, llm })
    expect(parts(session).length).toBeGreaterThan(1)
    const withoutParts = session.events().filter((event) => event.type !== 'compaction_part')
    expect(session.messages()).toEqual(projectMessages(withoutParts))
    expect(session.messages().some((message) => message.content.includes('PARTIAL'))).toBe(false)
    expectWellFormed(session.messages())
  })

  it('continues from the intermediate summary of a run that stopped half-way', async () => {
    const session = new MemorySession()
    await seed(session, 6)
    const failing = new ScriptedLLM([{ text: 'PARTIAL' }, { error: new Error('boom') }], 2000)
    await expect(createCompactor({ config }).compact({ session, llm: failing })).rejects.toThrow()
    const part = parts(session)[0]
    if (part?.type !== 'compaction_part') throw new Error('expected a compaction_part event')

    const llm = new ScriptedLLM(
      Array.from({ length: 20 }, (_, index) => ({ text: `SUMMARY ${index + 1}` })),
      2000,
    )
    await createCompactor({ config }).compact({ session, llm })

    // The second run asks again for what failed, not for what the part already covers.
    expect(llm.requests[0]?.messages).toEqual(failing.requests[1]?.messages)
    expect(requestText(llm, 0)).toContain('<previous_summary>\nPARTIAL\n')
    const everything = llm.requests.map((_, index) => requestText(llm, index)).join('\n')
    expect(everything).not.toContain('ask-1')
    expect(everything.split('answer-5')).toHaveLength(2)
  })

  it('finishes from the logged part once a summary cut off before any text can be written', async () => {
    const session = new MemorySession()
    await seed(session, 6)
    const spent = new ScriptedLLM(
      [
        { text: 'PARTIAL' },
        { text: '', finishReason: 'length' },
        { text: '', finishReason: 'length' },
      ],
      2000,
    )
    await expect(createCompactor({ config }).compact({ session, llm: spent })).rejects.toThrow(
      'provider.maxOutputTokens',
    )
    expect(parts(session)).toHaveLength(1)
    expect(
      session.events().filter((each) => each.type === 'usage' && each.source === 'compaction'),
    ).toHaveLength(3)
    expect(spent.requests[2]?.maxOutputTokens).toBe(10)

    // The user raised the limit: the same request now yields text.
    const llm = new ScriptedLLM(
      Array.from({ length: 20 }, (_, index) => ({ text: `SUMMARY ${index + 1}` })),
      2000,
    )
    const event = await createCompactor({ config }).compact({ session, llm })

    expect(event?.type).toBe('compaction')
    expect(llm.requests[0]?.messages).toEqual(spent.requests[1]?.messages)
    const rebuilt = rebuildSummaryRequests(session.events())
    expect(sendings(rebuilt)).toEqual(sendings([...spent.requests, ...llm.requests]))
  })

  it('ignores an intermediate summary that an old run left beyond the new cut', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    const kept = (await add(session, { role: 'user', content: 'short and recent' })).seq
    await session.append({ type: 'compaction_part', summary: 'TOO FAR', throughSeq: kept })
    const llm = new ScriptedLLM([{ text: 'SUMMARY' }])

    const event = await createCompactor({ config }).compact({ session, llm })

    if (event?.type !== 'compaction') throw new Error('expected a compaction event')
    expect(event.firstKeptSeq).toBe(kept)
    expect(requestText(llm, 0)).not.toContain('TOO FAR')
    expect(requestText(llm, 0)).toContain('ask-1')
  })
})

describe('rebuilding summary requests from the log', () => {
  it('rebuilds every request of segmented, degraded and repeated compactions from a reopened file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wanli-compaction-'))
    try {
      const store = createSessionStore({ sessionsDir: join(root, 'sessions') })
      const session = await store.create({ cwd: root })
      const compactor = createCompactor({ config })
      const overflow = { error: new ContextOverflowError() }
      const sent: Message[][] = []
      const run = async (llm: ScriptedLLM): Promise<void> => {
        await compactor.compact({ session, llm }).catch((error: unknown) => {
          if (!(error instanceof Error) || error.message !== 'boom') throw error
        })
        sent.push(...llm.requests.map((request) => request.messages))
      }

      await seed(session, 6)
      // Segments, with the second segment refused twice as too long before it fits.
      await run(
        new ScriptedLLM(
          [
            { text: 'S1' },
            overflow,
            overflow,
            ...Array.from({ length: 30 }, (_, i) => ({
              text: `S${i + 2}`,
              finishReason: 'length' as const,
            })),
          ],
          2000,
        ),
      )
      await seed(session, 5, 7)
      // A run that dies after its first segment, in another context window.
      await run(new ScriptedLLM([{ text: 'HALF' }, { error: new Error('boom') }], 2400))
      // The request that failed left nothing in the log; the next run asks afresh.
      sent.pop()
      await seed(session, 1, 12)
      // The run that picks the half-done one up, and a later one in a single request.
      await run(
        new ScriptedLLM(
          Array.from({ length: 30 }, (_, index) => ({ text: `T${index + 1}` })),
          2000,
        ),
      )
      await seed(session, 3, 13)
      await run(new ScriptedLLM([overflow, { text: 'FINAL' }]))
      await session.close()

      const reopened = await store.open(session.meta.id)
      const rebuilt = rebuildSummaryRequests(reopened.events())

      expect(rebuilt.map((request) => request.messages)).toEqual(sent)
      expect(sent.length).toBeGreaterThan(8)
      expect(rebuilt.filter((request) => request.overflowed)).toHaveLength(3)
      expect(new Set(rebuilt.map((request) => request.level)).size).toBeGreaterThan(2)
      // One event per summary that was produced; refused requests belong to the event that followed.
      const summaries = reopened
        .events()
        .filter((event) => event.type === 'compaction' || event.type === 'compaction_part')
      expect(new Set(rebuilt.map((request) => request.seq))).toEqual(
        new Set(summaries.map((event) => event.seq)),
      )
      expect(reopened.events().filter((event) => event.type === 'compaction')).toHaveLength(3)
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  it('leaves out summaries logged without a usable request record', async () => {
    const session = new MemorySession()
    await seed(session, 3)
    await session.append({ type: 'compaction', summary: 'OLD', firstKeptSeq: 8, tokensBefore: 1 })
    const broken = { type: 'compaction_part', summary: 'X', throughSeq: 9, request: { level: -1 } }
    await session.append(broken as never)
    const dangling = {
      type: 'compaction_part',
      summary: 'Y',
      throughSeq: 9,
      request: { previousSeq: 2, cutSeq: 12, level: 0, overflows: 0, contextWindow: 1000 },
    }
    await session.append(dangling as never)

    expect(rebuildSummaryRequests(session.events())).toEqual([])
  })
})

describe('a resumed session', () => {
  it('compacts a mostly Chinese conversation on the first check, as it would have before the restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wanli-compaction-'))
    try {
      const store = createSessionStore({ sessionsDir: join(root, 'sessions') })
      const session = await store.create({ cwd: root })
      await add(session, { role: 'user', content: '请为调度服务写一份设计文档。' })
      await add(session, { role: 'assistant', content: '调度服务的设计要点如下。'.repeat(660) })
      // What the provider counted for this conversation; the character estimate is far lower.
      const measured = { inputTokens: 3587, outputTokens: 163 }
      await session.append({ type: 'usage', usage: measured, model: 'scripted-model' })
      const contextWindow = 4000
      const compactor = createCompactor({ config })
      const messages = session.messages()
      expect(estimateTokens(messages)).toBeLessThan(config.thresholdRatio * contextWindow)
      expect(compactor.shouldCompact({ messages, contextWindow })).toBe(false)
      expect(compactor.shouldCompact({ messages, contextWindow, lastUsage: measured })).toBe(true)
      await session.close()

      const reopened = await store.open(session.meta.id)
      const llm = new ScriptedLLM(
        Array.from({ length: 10 }, () => (request: ChatRequest) => ({
          text: request.tools === undefined ? 'SUMMARY' : '好的',
        })),
        contextWindow,
      )
      const result = await runTurn(
        {
          llm,
          tools: new ToolRegistry([]),
          permissions: new StaticPermissions('allow'),
          approver: staticApprover({ decision: 'allow' }),
          context: noContext,
          compactor,
          limits: { ...DEFAULT_CONFIG.limits },
        },
        reopened,
        '继续',
      )
      await reopened.close()

      expect(result.reason).toBe('done')
      expect(reopened.events().filter((event) => event.type === 'compaction')).toHaveLength(1)
      expect(llm.requests.at(-1)?.messages[0]?.content).toContain('SUMMARY')
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
})
