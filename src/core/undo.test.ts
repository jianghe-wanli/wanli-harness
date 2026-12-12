import { describe, expect, it } from 'vitest'
import { MemorySession } from '../testing/fakes.ts'
import { addUsage, cacheWritePriceMissing, costOf } from './tokens.ts'
import { undoSpans, undoTarget } from './undo.ts'

describe('undoTarget', () => {
  it('is the checkpoint taken before the latest turn', async () => {
    const session = new MemorySession()
    expect(undoTarget(session.events())).toBeUndefined()

    await session.append({ type: 'checkpoint', id: 'a', turnStart: true })
    await session.append({ type: 'checkpoint', id: 'a2' })
    const second = await session.append({ type: 'checkpoint', id: 'b', turnStart: true })
    await session.append({ type: 'checkpoint', id: 'b2' })

    expect(undoTarget(session.events())).toEqual({ id: 'b', seq: second.seq })
  })

  it('steps back one turn per undo and starts over after a new turn', async () => {
    const session = new MemorySession()
    const first = await session.append({ type: 'checkpoint', id: 'a', turnStart: true })
    const second = await session.append({ type: 'checkpoint', id: 'b', turnStart: true })

    await session.append({ type: 'restore', checkpointSeq: second.seq, files: [] })
    expect(undoTarget(session.events())).toEqual({ id: 'a', seq: first.seq })

    await session.append({ type: 'restore', checkpointSeq: first.seq, files: [] })
    expect(undoTarget(session.events())).toBeUndefined()

    const third = await session.append({ type: 'checkpoint', id: 'c', turnStart: true })
    expect(undoTarget(session.events())).toEqual({ id: 'c', seq: third.seq })
  })
})

describe('costOf', () => {
  const pricing = {
    inputPerMillion: 2,
    cachedInputPerMillion: 0.5,
    outputPerMillion: 8,
    currency: 'USD',
  }

  it('bills cached input at its own rate', () => {
    const usage = { inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 500_000 }
    expect(costOf(usage, pricing)).toBeCloseTo(0.6 * 2 + 0.4 * 0.5 + 0.5 * 8)
  })

  it('bills cache writes at their own rate, and a price of 0 for them means free', () => {
    const usage = {
      inputTokens: 1_000_000,
      cachedInputTokens: 400_000,
      cacheWriteInputTokens: 200_000,
      outputTokens: 0,
    }
    const at = (cacheWriteInputPerMillion: number) => ({ ...pricing, cacheWriteInputPerMillion })
    expect(costOf(usage, at(2.5))).toBeCloseTo(0.4 * 2 + 0.4 * 0.5 + 0.2 * 2.5)
    expect(costOf(usage, at(0))).toBeCloseTo(0.4 * 2 + 0.4 * 0.5)
    expect(cacheWritePriceMissing(usage, at(0))).toBe(false)
  })

  it('counts cache writes without a price at the input rate and says the price is missing', () => {
    const usage = { inputTokens: 1_000_000, cacheWriteInputTokens: 200_000, outputTokens: 0 }
    expect(costOf(usage, pricing)).toBeCloseTo(2)
    expect(cacheWritePriceMissing(usage, pricing)).toBe(true)
    expect(cacheWritePriceMissing({ inputTokens: 10, outputTokens: 1 }, pricing)).toBe(false)
    // The model's own entry decides, not the default list.
    const perModel = {
      ...pricing,
      cacheWriteInputPerMillion: 2.5,
      models: { big: { inputPerMillion: 10, cachedInputPerMillion: 1, outputPerMillion: 40 } },
    }
    expect(cacheWritePriceMissing(usage, perModel, 'big')).toBe(true)
    expect(cacheWritePriceMissing(usage, perModel, 'small')).toBe(false)
  })

  it('has a cost when only cache writes have a price', () => {
    const only = {
      inputPerMillion: 0,
      cachedInputPerMillion: 0,
      outputPerMillion: 0,
      cacheWriteInputPerMillion: 5,
      currency: 'USD',
    }
    expect(costOf({ inputTokens: 100, cacheWriteInputTokens: 100, outputTokens: 0 }, only)).toBe(
      0.0005,
    )
  })

  it('sums cache writes and leaves the field out when there were none', () => {
    const plain = { inputTokens: 1, outputTokens: 1 }
    expect(addUsage(plain, plain)).not.toHaveProperty('cacheWriteInputTokens')
    expect(
      addUsage({ ...plain, cacheWriteInputTokens: 3 }, { ...plain, cacheWriteInputTokens: 4 }),
    ).toMatchObject({ inputTokens: 2, cacheWriteInputTokens: 7 })
  })

  it('is unknown when no price is configured', () => {
    const none = { ...pricing, inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 }
    expect(costOf({ inputTokens: 10, outputTokens: 10 }, none)).toBeUndefined()
  })

  it('prices a model by its own entry and any other model by the default list', () => {
    const perModel = {
      ...pricing,
      models: { big: { inputPerMillion: 10, cachedInputPerMillion: 1, outputPerMillion: 40 } },
    }
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 }
    expect(costOf(usage, perModel, 'big')).toBeCloseTo(50)
    expect(costOf(usage, perModel, 'small')).toBeCloseTo(10)
    expect(costOf(usage, perModel)).toBeCloseTo(10)
    expect(costOf(usage, perModel, 'toString')).toBeCloseTo(10)
  })

  it('is unknown for a model whose own entry is all zero', () => {
    const free = { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 }
    const perModel = { ...pricing, models: { local: free } }
    expect(costOf({ inputTokens: 10, outputTokens: 10 }, perModel, 'local')).toBeUndefined()
  })
})

describe('undoSpans', () => {
  it('is what changed between a checkpoint before tool calls and the next checkpoint', async () => {
    const session = new MemorySession()
    const start = await session.append({
      type: 'checkpoint',
      id: 'a',
      turnStart: true,
      beforeTools: false,
    })
    // Somebody else changed files while the model was answering.
    await session.append({ type: 'checkpoint', id: 'b', beforeTools: true })
    await session.append({ type: 'checkpoint', id: 'c', beforeTools: false })
    // And again while a person was deciding on the next call.
    await session.append({ type: 'checkpoint', id: 'd', beforeTools: true })
    await session.append({ type: 'checkpoint', id: 'e', beforeTools: false })
    // Tools that changed nothing.
    await session.append({ type: 'checkpoint', id: 'e', beforeTools: true })
    await session.append({ type: 'checkpoint', id: 'e', beforeTools: false })
    await session.append({ type: 'checkpoint', id: 'f', turnStart: true, beforeTools: false })
    await session.append({ type: 'checkpoint', id: 'f', beforeTools: true })
    await session.append({ type: 'checkpoint', id: 'g', beforeTools: false })

    expect(undoSpans(session.events(), { id: 'a', seq: start.seq })).toEqual([
      { from: 'b', to: 'c' },
      { from: 'd', to: 'e' },
    ])
  })

  it('is empty when the run died before a tool call ran, and reaches up to now once one had started', async () => {
    const session = new MemorySession()
    const start = await session.append({
      type: 'checkpoint',
      id: 'a',
      turnStart: true,
      beforeTools: false,
    })
    await session.append({
      type: 'message',
      message: {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c', name: 't', arguments: '{}' }],
      },
    })
    const target = { id: 'a', seq: start.seq }
    // Killed while a person was asked: nothing ran, whatever changed since is somebody else's.
    expect(undoSpans(session.events(), target)).toEqual([])

    // Killed while the call ran, before its result could be logged.
    await session.append({ type: 'checkpoint', id: 'b', beforeTools: true })
    expect(undoSpans(session.events(), target)).toEqual([{ from: 'b' }])

    // The next turn closes it.
    await session.append({ type: 'checkpoint', id: 'c', turnStart: true, beforeTools: false })
    expect(undoSpans(session.events(), target)).toEqual([{ from: 'b', to: 'c' }])
  })
})

describe('undoSpans with background commands', () => {
  it('covers the time a background command was running, up to the next turn', async () => {
    const session = new MemorySession()
    const start = await session.append({
      type: 'checkpoint',
      id: 'a',
      turnStart: true,
      beforeTools: false,
    })
    await session.append({ type: 'checkpoint', id: 'b', beforeTools: true })
    // The call that started the command is over; the command is not.
    await session.append({ type: 'checkpoint', id: 'c', beforeTools: false, background: true })
    await session.append({ type: 'checkpoint', id: 'd', beforeTools: true, background: true })
    await session.append({ type: 'checkpoint', id: 'e', beforeTools: false, background: true })
    const target = { id: 'a', seq: start.seq }
    // Still running after the turn: up to now.
    expect(undoSpans(session.events(), target)).toEqual([
      { from: 'b', to: 'c' },
      { from: 'c', to: 'd' },
      { from: 'd', to: 'e' },
      { from: 'e' },
    ])

    // It ended, and the checkpoint taken then keeps later changes out.
    await session.append({ type: 'checkpoint', id: 'f', beforeTools: false })
    await session.append({ type: 'checkpoint', id: 'g', turnStart: true, beforeTools: false })
    expect(undoSpans(session.events(), target)).toEqual([
      { from: 'b', to: 'c' },
      { from: 'c', to: 'd' },
      { from: 'd', to: 'e' },
      { from: 'e', to: 'f' },
    ])
  })

  it('gives what a command writes during a later turn to that turn', async () => {
    const session = new MemorySession()
    const first = await session.append({
      type: 'checkpoint',
      id: 'a',
      turnStart: true,
      beforeTools: false,
    })
    await session.append({ type: 'checkpoint', id: 'a', beforeTools: true })
    await session.append({ type: 'checkpoint', id: 'a', beforeTools: false, background: true })
    const second = await session.append({
      type: 'checkpoint',
      id: 'b',
      turnStart: true,
      beforeTools: false,
      background: true,
    })
    expect(undoSpans(session.events(), { id: 'a', seq: first.seq })).toEqual([
      { from: 'a', to: 'b' },
    ])
    // No tool call ran in the second turn, yet the command did.
    expect(undoSpans(session.events(), { id: 'b', seq: second.seq })).toEqual([{ from: 'b' }])
    await session.append({ type: 'checkpoint', id: 'c', beforeTools: false })
    expect(undoSpans(session.events(), { id: 'b', seq: second.seq })).toEqual([
      { from: 'b', to: 'c' },
    ])
  })

  it('stops at an undo', async () => {
    const session = new MemorySession()
    const start = await session.append({
      type: 'checkpoint',
      id: 'a',
      turnStart: true,
      beforeTools: false,
      background: true,
    })
    await session.append({ type: 'restore', checkpointSeq: start.seq, files: [] })
    await session.append({ type: 'checkpoint', id: 'b', beforeTools: false })
    expect(undoSpans(session.events(), { id: 'a', seq: start.seq })).toEqual([{ from: 'a' }])
  })
})

describe('undoSpans for a turn logged before checkpoints said whether tool calls follow', () => {
  const tool = {
    type: 'message',
    message: { role: 'tool', toolCallId: 'c', name: 't', content: '' },
  } as const

  it('is one span per batch of tool calls, leaving out what changed between them', async () => {
    const session = new MemorySession()
    const start = await session.append({ type: 'checkpoint', id: 'a', turnStart: true })
    await session.append(tool)
    await session.append({ type: 'checkpoint', id: 'b' })
    // Somebody else changed files while the model was answering.
    await session.append({ type: 'checkpoint', id: 'c' })
    await session.append(tool)
    await session.append({ type: 'checkpoint', id: 'd' })
    await session.append({ type: 'checkpoint', id: 'e', turnStart: true })
    await session.append(tool)
    await session.append({ type: 'checkpoint', id: 'f' })

    expect(undoSpans(session.events(), { id: 'a', seq: start.seq })).toEqual([
      { from: 'a', to: 'b' },
      { from: 'c', to: 'd' },
    ])
  })

  it('is empty for a turn whose tools changed nothing, or that ran none', async () => {
    const session = new MemorySession()
    const first = await session.append({ type: 'checkpoint', id: 'a', turnStart: true })
    await session.append(tool)
    await session.append({ type: 'checkpoint', id: 'a' })
    const second = await session.append({ type: 'checkpoint', id: 'b', turnStart: true })

    expect(undoSpans(session.events(), { id: 'a', seq: first.seq })).toEqual([])
    expect(undoSpans(session.events(), { id: 'b', seq: second.seq })).toEqual([])
  })

  it('spans up to now when the run died before a tool call was answered', async () => {
    const session = new MemorySession()
    const start = await session.append({ type: 'checkpoint', id: 'a', turnStart: true })
    await session.append({
      type: 'message',
      message: {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c', name: 't', arguments: '{}' }],
      },
    })
    const target = { id: 'a', seq: start.seq }
    // The call may have changed files before its result could be logged.
    expect(undoSpans(session.events(), target)).toEqual([{ from: 'a' }])

    await session.append({ type: 'checkpoint', id: 'b' })
    expect(undoSpans(session.events(), target)).toEqual([{ from: 'b' }])

    await session.append(tool)
    await session.append({ type: 'checkpoint', id: 'c' })
    expect(undoSpans(session.events(), target)).toEqual([{ from: 'b', to: 'c' }])
  })

  it('ends a batch that was cut short at the next turn, or now when there is none', async () => {
    const session = new MemorySession()
    const start = await session.append({ type: 'checkpoint', id: 'a', turnStart: true })
    await session.append(tool)
    await session.append({ type: 'checkpoint', id: 'b' })
    await session.append({ type: 'checkpoint', id: 'c' })
    await session.append(tool)
    const target = { id: 'a', seq: start.seq }
    expect(undoSpans(session.events(), target)).toEqual([{ from: 'a', to: 'b' }, { from: 'c' }])

    await session.append({ type: 'checkpoint', id: 'd', turnStart: true })
    expect(undoSpans(session.events(), target)).toEqual([
      { from: 'a', to: 'b' },
      { from: 'c', to: 'd' },
    ])
  })
})
