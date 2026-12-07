import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionEvent, SessionEventBody } from '../../core/types.ts'
import { describeRequest, permissionTitle, replayUpdates, toolCallFields } from './updates.ts'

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
