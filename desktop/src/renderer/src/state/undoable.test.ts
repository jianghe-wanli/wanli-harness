import { expect, test } from 'vitest'
import type { ServerInfo } from '../../../../../src/core/protocol.ts'
import type { SessionEvent, SessionEventBody } from '../../../../../src/core/types.ts'
import { buildView, type Overlay } from './view.ts'

const INFO = {
  cwd: '/work/shop',
  projectRoot: '/work/shop',
  checkpoints: true,
  pricing: { currency: 'USD' },
  provider: { model: 'm', contextWindow: 1000 },
} as unknown as ServerInfo

const IDLE: Overlay = {
  pending: [],
  stream: { text: '', reasoning: '' },
  started: {},
  durations: {},
  subs: {},
  approvals: [],
  running: false,
}

const log = (bodies: SessionEventBody[]): SessionEvent[] =>
  bodies.map((body, seq) => ({ ...body, seq, ts: '2026-12-04T20:00:00Z' }) as SessionEvent)

/** One finished turn in which the model called `tool` once, if it called any. */
function turn(tool?: { name: string; args: Record<string, unknown> }): SessionEventBody[] {
  const call = tool && { id: 'c1', name: tool.name, arguments: JSON.stringify(tool.args) }
  return [
    { type: 'checkpoint', id: 'a', turnStart: true },
    { type: 'message', message: { role: 'user', content: 'go' } },
    ...(call
      ? ([
          { type: 'message', message: { role: 'assistant', content: '', toolCalls: [call] } },
          { type: 'message', message: { role: 'tool', toolCallId: 'c1', content: 'ok' } },
        ] as SessionEventBody[])
      : []),
    { type: 'message', message: { role: 'assistant', content: 'done' } },
  ]
}

const last = (bodies: SessionEventBody[]) => {
  const view = buildView(INFO, log(bodies), IDLE)
  return { undoable: view.turns.at(-1)?.undoable, canUndo: view.canUndo }
}

test('a turn that only answered, read or fetched does not offer to undo its changes', () => {
  expect(last(turn()).undoable).toBe(false)
  expect(last(turn({ name: 'read', args: { path: 'a.py' } })).undoable).toBe(false)
  expect(last(turn({ name: 'fetch', args: { url: 'https://example.com' } })).undoable).toBe(false)
})

test('a turn that edited a file or ran a command offers to undo its changes', () => {
  expect(last(turn({ name: 'bash', args: { command: 'rm a.py' } })).undoable).toBe(true)
  expect(last(turn({ name: 'write', args: { path: 'a.py', content: 'x' } })).undoable).toBe(true)
})

test('/undo still reaches a turn that changed nothing', () => {
  expect(last(turn()).canUndo).toBe(true)
})
