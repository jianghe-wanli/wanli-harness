import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ContextOverflowError } from '../core/errors.ts'
import { COMPACTION_SUMMARY_PREFIX, projectMessages } from '../core/projection.ts'
import { estimateTokens } from '../core/tokens.ts'
import type { Message, Session, SessionEvent } from '../core/types.ts'
import { MemorySession, ScriptedLLM } from '../testing/fakes.ts'
import { createCompactor, createSessionStore } from './index.ts'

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
      await rm(root, { recursive: true, force: true })
    }
  })
})
