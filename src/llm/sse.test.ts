import { describe, expect, it } from 'vitest'
import { SseDecoder } from './sse.ts'

function decode(pieces: string[]): string[] {
  const decoder = new SseDecoder()
  const events = pieces.flatMap((piece) => decoder.feed(piece))
  return [...events, ...decoder.flush()]
}

describe('SseDecoder', () => {
  const stream = 'data: {"a":1}\n\n: keep-alive\n\nevent: x\ndata: two\n\ndata: [DONE]\n\n'
  const expected = ['{"a":1}', 'two', '[DONE]']

  it('yields the same events wherever the input is split', () => {
    for (let i = 0; i <= stream.length; i++) {
      for (let j = i; j <= stream.length; j += 7) {
        expect(decode([stream.slice(0, i), stream.slice(i, j), stream.slice(j)])).toEqual(expected)
      }
    }
    expect(decode([...stream])).toEqual(expected)
  })

  it('accepts CRLF and bare CR line endings, even when a CRLF is split', () => {
    const crlf = stream.replaceAll('\n', '\r\n')
    for (let i = 0; i <= crlf.length; i++) {
      expect(decode([crlf.slice(0, i), crlf.slice(i)])).toEqual(expected)
    }
    expect(decode([stream.replaceAll('\n', '\r')])).toEqual(expected)
  })

  it('joins multi-line data and tolerates a missing space after the colon', () => {
    expect(decode(['data:one\ndata: two\n\n'])).toEqual(['one\ntwo'])
  })

  it('ignores comments, other fields and a leading byte-order mark', () => {
    expect(decode(['\uFEFFdata: x\n\n:data: no\nid: 3\nretry: 5\n\n'])).toEqual(['x'])
  })

  it('emits a final event that lacks its terminating blank line', () => {
    expect(decode(['data: a\n\ndata: tail'])).toEqual(['a', 'tail'])
    expect(decode(['data: tail\r'])).toEqual(['tail'])
  })

  it('releases an event as soon as its bare-CR terminator arrives', () => {
    const decoder = new SseDecoder()
    expect(decoder.feed('data: [DONE]\r\r')).toEqual(['[DONE]'])
    expect(decoder.feed('\ndata: next\r\n\r')).toEqual(['next'])
    expect(decoder.feed('\n')).toEqual([])
  })
})
