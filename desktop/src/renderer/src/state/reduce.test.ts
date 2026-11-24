import { expect, test } from 'vitest'
import type { ServerInfo } from '../../../../../src/core/protocol.ts'
import type { SessionEvent, SessionEventBody, ToolCall } from '../../../../../src/core/types.ts'
import { messageAction, openSession, reduce, type SessionState } from './reduce.ts'

const INFO: ServerInfo = {
  protocolVersion: 1,
  version: '0.3.0',
  cwd: '/p',
  projectRoot: '/p',
  provider: { id: 'openai', model: 'm', contextWindow: 1000 },
  permissionMode: 'default',
  sandbox: { active: true, backend: 'bubblewrap', mode: 'workspace-write', network: false },
  mcp: [],
  pricing: { inputPerMillion: 1, cachedInputPerMillion: 0.1, outputPerMillion: 2, currency: 'USD' },
  checkpoints: true,
  warnings: [],
}

const AT = '2026-11-23T04:51:00.000Z'
const log = (...bodies: SessionEventBody[]): SessionEvent[] =>
  bodies.map((body, i) => ({ ...body, seq: i + 1, ts: AT }))
const READ: ToolCall = { id: 'c1', name: 'read', arguments: '{"path":"/p/a.js"}' }

const start = (events: SessionEvent[] = []): SessionState => openSession({ info: INFO, events })
const texts = (s: SessionState): string[] =>
  s.view.turns.flatMap((t) => t.items.flatMap((i) => (i.kind === 'text' ? [i.text] : [])))

test('the view of a reopened session comes from its log alone', () => {
  const s = start(
    log(
      { type: 'checkpoint', id: 'k', turnStart: true },
      { type: 'message', message: { role: 'user', content: 'hi' } },
      { type: 'message', message: { role: 'assistant', content: 'looking', toolCalls: [READ] } },
      {
        type: 'usage',
        usage: { inputTokens: 400, outputTokens: 100, cachedInputTokens: 100 },
        model: 'm',
      },
      {
        type: 'message',
        message: { role: 'tool', toolCallId: 'c1', name: 'read', content: '     1\tx\n     2\ty' },
      },
      { type: 'message', message: { role: 'assistant', content: 'done' } },
    ),
  )
  expect(s.view.running).toBe(false)
  expect(s.view.turns).toHaveLength(1)
  expect(s.view.turns[0]?.user).toBe('hi')
  expect(texts(s)).toEqual(['looking', 'done'])
  const tools = s.view.turns[0]?.items.find((i) => i.kind === 'tools')
  expect(tools?.kind === 'tools' && tools.rows[0]).toMatchObject({
    kind: 'read',
    code: 'a.js',
    state: 'done',
    summary: '2 行',
  })
  expect(s.view.usage).toMatchObject({
    input: 400,
    cached: 100,
    output: 100,
    contextUsed: 500,
    contextRatio: 0.5,
  })
  expect(s.view.usage.cost).toBeCloseTo((300 * 1 + 100 * 0.1 + 100 * 2) / 1e6)
  expect(s.view.snapshots).toHaveLength(1)
})

test('streamed text shows at once and is replaced, not doubled, by the logged message', () => {
  let s = reduce(start(), { type: 'turn_started', input: 'hi', at: AT })
  expect(s.view.running).toBe(true)
  expect(s.view.turns[0]?.user).toBe('hi')
  s = reduce(s, { type: 'turn_event', event: { type: 'reasoning_delta', text: 'hm' }, at: AT })
  s = reduce(s, { type: 'turn_event', event: { type: 'text_delta', text: 'Hel' }, at: AT })
  s = reduce(s, { type: 'turn_event', event: { type: 'text_delta', text: 'lo' }, at: AT })
  expect(texts(s)).toEqual(['Hello'])
  expect(s.view.turns[0]?.items[0]).toMatchObject({ kind: 'think', text: 'hm' })
  const message = { role: 'assistant' as const, content: 'Hello' }
  const usage = { inputTokens: 10, outputTokens: 2 }
  s = reduce(s, {
    type: 'turn_event',
    event: { type: 'assistant_message', message, usage },
    at: AT,
  })
  expect(texts(s)).toEqual(['Hello'])
  s = reduce(s, {
    type: 'appended',
    events: log(
      { type: 'message', message: { role: 'user', content: 'hi' } },
      { type: 'message', message },
      { type: 'usage', usage, model: 'm' },
    ),
  })
  expect(texts(s)).toEqual(['Hello'])
  expect(s.view.turns).toHaveLength(1)
  expect(s.view.usage.input).toBe(10)
  s = reduce(s, { type: 'turn_event', event: { type: 'turn_end', reason: 'done' }, at: AT })
  s = reduce(s, { type: 'turn_finished', reason: 'done' })
  expect(s.view.running).toBe(false)
  expect(texts(s)).toEqual(['Hello'])
})

test('the log announcing an event before its live event does not double it either', () => {
  let s = reduce(start(), { type: 'turn_started', input: 'hi', at: AT })
  const message = { role: 'assistant' as const, content: 'ok', toolCalls: [READ] }
  const usage = { inputTokens: 10, outputTokens: 2 }
  const result = { content: '     1\tx' }
  const events = log(
    { type: 'message', message: { role: 'user', content: 'hi' } },
    { type: 'message', message },
    { type: 'usage', usage, model: 'm' },
    { type: 'message', message: { role: 'tool', toolCallId: 'c1', name: 'read', ...result } },
  )
  const rows = (): number =>
    s.view.turns.flatMap((t) => t.items.flatMap((i) => (i.kind === 'tools' ? i.rows : []))).length
  s = reduce(s, { type: 'appended', events: events.slice(0, 3) })
  s = reduce(s, {
    type: 'turn_event',
    event: { type: 'assistant_message', message, usage },
    at: AT,
  })
  expect([texts(s), rows(), s.view.usage.input]).toEqual([['ok'], 1, 10])
  s = reduce(s, { type: 'turn_event', event: { type: 'tool_start', call: READ }, at: AT })
  s = reduce(s, { type: 'appended', events: events.slice(3) })
  s = reduce(s, {
    type: 'turn_event',
    event: { type: 'tool_end', call: READ, result, durationMs: 5 },
    at: AT,
  })
  expect([texts(s), rows(), s.pending]).toEqual([['ok'], 1, []])
})

test('an approval request marks its call as waiting; a cancellation withdraws it', () => {
  const edit: ToolCall = { id: 'e1', name: 'edit', arguments: '{"path":"/p/a.js"}' }
  let s = reduce(start(), { type: 'turn_started', input: 'fix', at: AT })
  s = reduce(s, {
    type: 'turn_event',
    event: {
      type: 'assistant_message',
      message: { role: 'assistant', content: '', toolCalls: [edit] },
      usage: { inputTokens: 1, outputTokens: 1 },
    },
    at: AT,
  })
  s = reduce(s, { type: 'turn_event', event: { type: 'tool_start', call: edit }, at: AT })
  s = reduce(
    s,
    messageAction(
      {
        kind: 'request',
        connectionId: 'c',
        requestId: 7,
        method: 'approval/ask',
        params: {
          request: { kind: 'write', tool: 'edit', path: '/p/a.js', preview: '@@ -1 +1 @@\n-a\n+b' },
          verdict: { decision: 'ask', reason: 'asks' },
        },
      },
      AT,
    ),
  )
  expect(s.view.approval?.requestId).toBe(7)
  expect(s.view.files).toMatchObject([{ path: 'a.js', added: 1, removed: 1, pending: true }])
  const row = (st: SessionState) =>
    st.view.turns[0]?.items.flatMap((i) => (i.kind === 'tools' ? i.rows : []))[0]
  expect(row(s)?.state).toBe('waiting')

  s = reduce(
    s,
    messageAction(
      { kind: 'notification', connectionId: 'c', method: 'approval/cancelled', params: { id: 7 } },
      AT,
    ),
  )
  expect(s.view.approval).toBeUndefined()
  expect(s.view.files).toEqual([])
})

test('events of a subagent fold into the card of its task call', () => {
  const task: ToolCall = {
    id: 't1',
    name: 'task',
    arguments: '{"description":"look","agent":"explore","prompt":"x"}',
  }
  let s = reduce(start(), { type: 'turn_started', input: 'go', at: AT })
  const ev = (event: Parameters<typeof reduce>[1] & { type: 'turn_event' }) =>
    (s = reduce(s, event))
  ev({
    type: 'turn_event',
    event: {
      type: 'assistant_message',
      message: { role: 'assistant', content: '', toolCalls: [task] },
      usage: { inputTokens: 1, outputTokens: 1 },
    },
    at: AT,
  })
  ev({ type: 'turn_event', event: { type: 'tool_start', call: task }, at: AT })
  ev({
    type: 'turn_event',
    event: {
      type: 'subagent',
      call: task,
      event: {
        type: 'assistant_message',
        message: { role: 'assistant', content: '', toolCalls: [READ] },
        usage: { inputTokens: 90, outputTokens: 10 },
      },
    },
    at: AT,
  })
  ev({
    type: 'turn_event',
    event: {
      type: 'subagent',
      call: task,
      event: {
        type: 'tool_end',
        call: READ,
        result: { content: '     1\tx', isError: false },
        durationMs: 5,
      },
    },
    at: AT,
  })
  const card = s.view.turns[0]?.items.flatMap((i) => (i.kind === 'tools' ? i.rows : []))[0]
  expect(card).toMatchObject({ kind: 'task', label: 'look', state: 'running' })
  expect(card?.sub).toMatchObject({ readOnly: true, steps: 1, tokens: 100 })
  expect(card?.sub?.rows).toMatchObject([{ kind: 'read', state: 'done', summary: '1 行' }])
})

test('arguments that are not JSON are shown as they came, not trusted', () => {
  const bad: ToolCall = { id: 'x', name: 'bash', arguments: '{"command": <script>' }
  const s = start(
    log(
      { type: 'message', message: { role: 'user', content: 'q' } },
      { type: 'message', message: { role: 'assistant', content: '', toolCalls: [bad] } },
    ),
  )
  const row = s.view.turns[0]?.items.flatMap((i) => (i.kind === 'tools' ? i.rows : []))[0]
  expect(row).toMatchObject({
    kind: 'bash',
    code: '',
    args: '{"command": <script>',
    state: 'interrupted',
  })
})

test('once closed, a connection takes no more messages', () => {
  let s = reduce(start(), { type: 'turn_started', input: 'hi', at: AT })
  s = reduce(s, messageAction({ kind: 'closed', connectionId: 'c', error: 'exit 1' }, AT))
  expect(s.closed).toEqual({ error: 'exit 1' })
  expect(s.view.running).toBe(false)
  const after = reduce(s, {
    type: 'turn_event',
    event: { type: 'text_delta', text: 'late' },
    at: AT,
  })
  expect(after).toBe(s)
})
