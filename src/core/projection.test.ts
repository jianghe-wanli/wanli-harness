import { describe, expect, it } from 'vitest'
import { MemorySession } from '../testing/fakes.ts'
import { COMPACTION_SUMMARY_PREFIX, projectMessages } from './projection.ts'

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
