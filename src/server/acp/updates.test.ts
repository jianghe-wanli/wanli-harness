import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionEvent, SessionEventBody } from '../../core/types.ts'
import {
  describeRequest,
  diffRegions,
  permissionTitle,
  replacedRegions,
  replayUpdates,
  toolCallFields,
} from './updates.ts'

function log(bodies: SessionEventBody[]): SessionEvent[] {
  return bodies.map((body, index) => ({ ...body, seq: index + 1, ts: '2026-01-01T00:00:00.000Z' }))
}

describe('replayUpdates', () => {
  it('replays thoughts, skips the system prompt and marks a call without a result as failed', () => {
    const updates = replayUpdates(
      log([
        { type: 'message', message: { role: 'system', content: 'system' } },
        { type: 'message', message: { role: 'user', content: 'go' } },
        {
          type: 'message',
          message: {
            role: 'assistant',
            content: '',
            reasoning: 'hm',
            toolCalls: [
              { id: 'a', name: 'bash', arguments: '{"command":"ls\\nrm x"}' },
              { id: 'b', name: 'read', arguments: 'not json' },
            ],
          },
        },
        {
          type: 'message',
          message: { role: 'tool', toolCallId: 'a', name: 'bash', content: 'no', isError: true },
        },
      ]),
      '/work',
    )
    expect(updates).toMatchObject([
      { sessionUpdate: 'user_message_chunk', content: { text: 'go' } },
      { sessionUpdate: 'agent_thought_chunk', content: { text: 'hm' } },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'a',
        title: 'ls',
        kind: 'execute',
        status: 'failed',
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'b',
        title: 'read',
        kind: 'read',
        status: 'failed',
        rawInput: { arguments: 'not json' },
      },
    ])
  })
})

describe('toolCallFields', () => {
  it('names what a call does and where', () => {
    const fields = (name: string, args: unknown): Record<string, unknown> =>
      toolCallFields({ id: 'x', name, arguments: JSON.stringify(args) }, '/work')
    expect(fields('read', { path: '/abs/a.ts', offset: 12 })).toMatchObject({
      title: 'Read /abs/a.ts',
      kind: 'read',
      locations: [{ path: '/abs/a.ts', line: 12 }],
    })
    expect(fields('read', { path: '~/notes.md' })).toMatchObject({
      locations: [{ path: join(homedir(), 'notes.md') }],
    })
    expect(fields('grep', { pattern: 'TODO' })).toMatchObject({
      title: 'Search for TODO',
      kind: 'search',
    })
    expect(fields('task', { description: 'Look around', prompt: 'p' })).toMatchObject({
      title: 'Look around',
      kind: 'think',
    })
    expect(fields('mcp__x__y', {})).toMatchObject({ title: 'mcp__x__y', kind: 'other' })
  })
})

describe('describeRequest', () => {
  it('shows the command and the reason', () => {
    expect(
      describeRequest(
        { kind: 'exec', tool: 'bash', command: 'rm -rf x', cwd: '/work' },
        { decision: 'ask', reason: 'Deletes files.' },
      ),
    ).toBe('Run in /work:\n\nrm -rf x\n\nDeletes files.')
  })

  it('says when the command would keep running in the background', () => {
    const request = {
      kind: 'exec',
      tool: 'bash',
      command: 'npm run dev',
      cwd: '/work',
      background: true,
    } as const
    expect(describeRequest(request, { decision: 'ask', reason: 'Runs a script.' })).toMatch(
      /^Start in the background in \/work \(it keeps running until/,
    )
    expect(permissionTitle(request)).toBe('Background: npm run dev')
  })
})

describe('replace_all regions', () => {
  it('lists each changed run of lines once, at its line in the new file', () => {
    const before = 'a x\nb\nx x\nmulti\nline\nend x\n'
    expect(replacedRegions({ before, after: before.split('x').join('1\n2') }, 'x', '1\n2')).toEqual(
      [
        { oldText: 'a x\n', newText: 'a 1\n2\n', line: 1 },
        { oldText: 'x x\n', newText: '1\n2 1\n2\n', line: 4 },
        { oldText: 'end x\n', newText: 'end 1\n2\n', line: 9 },
      ],
    )
  })

  it('joins matches that share a line and handles matches that span lines', () => {
    const before = 'one\ntwo\nthree\ntwo\nthree'
    expect(replacedRegions({ before, after: 'one\n2-3\n2-3' }, 'two\nthree', '2-3')).toEqual([
      { oldText: 'two\nthree\n', newText: '2-3\n', line: 2 },
      { oldText: 'two\nthree', newText: '2-3', line: 3 },
    ])
    expect(replacedRegions({ before: 'ab\nab\n', after: 'ab\n' }, 'ab\n', '')).toBeUndefined()
    expect(replacedRegions({ before: 'ab\nab\nc', after: 'c' }, 'ab\n', '')).toEqual([
      { oldText: 'ab\n', newText: '', line: 1 },
      { oldText: 'ab\n', newText: '', line: 1 },
    ])
  })

  it('walks a long line full of matches once', () => {
    const before = `${'ab'.repeat(300_000)}\nab`
    const started = Date.now()
    const regions = replacedRegions({ before, after: before.split('a').join('cc') }, 'a', 'cc')
    expect(regions?.map(({ line, newText }) => [line, newText.length])).toEqual([
      [1, 900_001],
      [2, 3],
    ])
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('gives nothing when the file changed some other way, or in too many places', () => {
    expect(replacedRegions({ before: 'a a', after: 'b a' }, 'a', 'b')).toBeUndefined()
    expect(replacedRegions({ before: 'c', after: 'c' }, 'a', 'b')).toBeUndefined()
    const before = 'a\n'.repeat(201)
    expect(replacedRegions({ before, after: 'b\n'.repeat(201) }, 'a', 'b')).toBeUndefined()
  })

  const result = [
    'Edited a.ts (2 replacements).',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1,3 +1,3 @@',
    '-foo()',
    '+bar()',
    ' ',
    ' keep',
    '@@ -10,2 +10,3 @@',
    ' x',
    '-foo()',
    '+bar()',
    '+more',
  ]

  it('reads the hunks of the diff a result ends with', () => {
    expect(diffRegions(result.join('\n'))).toEqual([
      { oldText: 'foo()\n\nkeep\n', newText: 'bar()\n\nkeep\n', line: 1 },
      { oldText: 'x\nfoo()\n', newText: 'x\nbar()\nmore\n', line: 10 },
    ])
    expect(diffRegions('Edited a.ts (1 replacement).\nNo line of a.ts changes, but x.')).toEqual([])
  })

  it('leaves out a hunk the tool cut short', () => {
    const cut = [...result.slice(0, -1), '[... 9 more diff lines ...]'].join('\n')
    expect(diffRegions(cut)).toHaveLength(1)
    const long = result.join('\n').replace('-foo()\n+bar()\n ', `-${'f'.repeat(300)}…\n+bar()\n `)
    expect(diffRegions(long)).toEqual([
      { oldText: 'x\nfoo()\n', newText: 'x\nbar()\nmore\n', line: 10 },
    ])
  })

  it('a replayed replace_all edit shows the hunks of its logged result', () => {
    const edit = (replaceAll: boolean) =>
      replayUpdates(
        log([
          {
            type: 'message',
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [
                {
                  id: 'e',
                  name: 'edit',
                  arguments: JSON.stringify({
                    path: 'a.ts',
                    old_string: 'foo',
                    new_string: 'bar',
                    replace_all: replaceAll,
                  }),
                },
              ],
            },
          },
          {
            type: 'message',
            message: { role: 'tool', toolCallId: 'e', name: 'edit', content: result.join('\n') },
          },
        ]),
        '/work',
      )[0] as unknown as { content: Array<Record<string, unknown>>; locations: unknown }
    const path = resolve('/work', 'a.ts')
    expect(edit(true).content.map((item) => item.type)).toEqual(['diff', 'diff', 'content'])
    expect(edit(true).content[1]).toEqual({
      type: 'diff',
      path,
      oldText: 'x\nfoo()\n',
      newText: 'x\nbar()\nmore\n',
    })
    expect(edit(true).locations).toEqual([
      { path, line: 1 },
      { path, line: 10 },
    ])
    expect(edit(false).content[0]).toMatchObject({ oldText: 'foo', newText: 'bar' })
    expect(edit(false).content).toHaveLength(2)
  })
})
