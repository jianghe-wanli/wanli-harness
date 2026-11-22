import { describe, expect, it } from 'vitest'
import { MemorySession } from '../testing/fakes.ts'
import { costOf } from './tokens.ts'
import { undoTarget } from './undo.ts'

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

  it('is unknown when no price is configured', () => {
    const none = { ...pricing, inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 }
    expect(costOf({ inputTokens: 10, outputTokens: 10 }, none)).toBeUndefined()
  })
})
