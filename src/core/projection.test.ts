import { describe, expect, it } from 'vitest'
import { MemorySession } from '../testing/fakes.ts'
import {
  COMPACTION_SUMMARY_PREFIX,
  diffTools,
  projectMessages,
  projectTools,
} from './projection.ts'
import type { ToolSpec } from './types.ts'

describe('projectMessages', () => {
  it('returns every message in order when there is no compaction', async () => {
    const session = new MemorySession()
    await session.append({ type: 'message', message: { role: 'system', content: 'sys' } })
    await session.append({ type: 'message', message: { role: 'user', content: 'u1' } })
    await session.append({ type: 'usage', usage: { inputTokens: 1, outputTokens: 1 }, model: 'm' })
    await session.append({ type: 'message', message: { role: 'assistant', content: 'a1' } })

    expect(projectMessages(session.events()).map((message) => message.content)).toEqual([
      'sys',
      'u1',
      'a1',
    ])
  })

  it('keeps system messages, the latest summary and the kept tail', async () => {
    const session = new MemorySession()
    await session.append({ type: 'message', message: { role: 'system', content: 'sys' } }) // 1
    await session.append({ type: 'message', message: { role: 'user', content: 'u1' } }) // 2
    await session.append({ type: 'message', message: { role: 'assistant', content: 'a1' } }) // 3
    await session.append({ type: 'compaction', summary: 'old', firstKeptSeq: 3, tokensBefore: 9 })
    await session.append({ type: 'message', message: { role: 'user', content: 'u2' } }) // 5
    await session.append({ type: 'message', message: { role: 'assistant', content: 'a2' } }) // 6
    await session.append({ type: 'compaction', summary: 'new', firstKeptSeq: 6, tokensBefore: 9 })
    await session.append({ type: 'message', message: { role: 'user', content: 'u3' } }) // 8

    expect(projectMessages(session.events()).map((message) => message.content)).toEqual([
      'sys',
      COMPACTION_SUMMARY_PREFIX + 'new',
      'a2',
      'u3',
    ])
  })
})

describe('projectTools', () => {
  const spec = (name: string, description = name): ToolSpec => ({
    name,
    description,
    parameters: { type: 'object' },
  })

  it('is empty for a log without tools events', async () => {
    const session = new MemorySession()
    await session.append({ type: 'message', message: { role: 'user', content: 'u1' } })
    expect(projectTools(session.events())).toEqual([])
  })

  it('applies the tools events in order: a changed tool keeps its place, a new one goes last', async () => {
    const session = new MemorySession()
    await session.append({ type: 'tools', added: [spec('a'), spec('b'), spec('c')], removed: [] })
    await session.append({ type: 'message', message: { role: 'user', content: 'u1' } })
    await session.append({
      type: 'tools',
      added: [spec('b', 'changed'), spec('d')],
      removed: ['a'],
    })
    // Compaction leaves the tool list alone.
    await session.append({ type: 'compaction', summary: 's', firstKeptSeq: 4, tokensBefore: 9 })

    expect(projectTools(session.events())).toEqual([spec('b', 'changed'), spec('c'), spec('d')])
    expect(projectTools(session.events().slice(0, 2))).toEqual([spec('a'), spec('b'), spec('c')])
  })

  it('diffTools names what was added, changed and removed, and nothing for the same list in another order', () => {
    const recorded = [spec('a'), spec('b'), spec('c')]
    expect(diffTools(recorded, [spec('c'), spec('a'), spec('b')])).toBeUndefined()
    expect(diffTools(recorded, [spec('b', 'changed'), spec('c'), spec('d')])).toEqual({
      added: [spec('b', 'changed'), spec('d')],
      removed: ['a'],
    })
    expect(diffTools([], [])).toBeUndefined()
  })
})
