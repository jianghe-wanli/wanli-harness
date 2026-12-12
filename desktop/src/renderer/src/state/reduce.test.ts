import { expect, test } from 'vitest'
import type { ServerInfo } from '../../../../../src/core/protocol.ts'
import type {
  AgentEvent,
  PermissionRequest,
  PermissionVerdict,
  SessionEvent,
  SessionEventBody,
  ToolCall,
} from '../../../../../src/core/types.ts'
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
  lsp: [],
  background: [],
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

test('cache writes are counted apart, and the cost is marked approximate while they have no price', () => {
  const events = log({
    type: 'usage',
    usage: {
      inputTokens: 1000,
      outputTokens: 0,
      cachedInputTokens: 500,
      cacheWriteInputTokens: 200,
    },
    model: 'm',
  })
  const view = (cacheWriteInputPerMillion?: number) =>
    openSession({
      info: {
        ...INFO,
        pricing: {
          ...INFO.pricing,
          ...(cacheWriteInputPerMillion === undefined ? {} : { cacheWriteInputPerMillion }),
        },
      },
      events,
    }).view.usage

  expect(view()).toMatchObject({ input: 1000, cached: 500, cacheWrite: 200, costApproximate: true })
  expect(view().cost).toBeCloseTo((300 * 1 + 500 * 0.1 + 200 * 1) / 1e6)
  expect(view(1.25)).toMatchObject({ cacheWrite: 200, costApproximate: false })
  expect(view(1.25).cost).toBeCloseTo((300 * 1 + 500 * 0.1 + 200 * 1.25) / 1e6)
  expect(view(0).cost).toBeCloseTo((300 * 1 + 500 * 0.1) / 1e6)
  expect(view(0).costApproximate).toBe(false)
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

const tsAt = (offsetMs: number): string => new Date(Date.parse(AT) + offsetMs).toISOString()

const timed = (seq: number, offsetMs: number, body: SessionEventBody): SessionEvent => ({
  ...body,
  seq,
  ts: tsAt(offsetMs),
})

const allRows = (s: SessionState) =>
  s.view.turns.flatMap((t) => t.items.flatMap((i) => (i.kind === 'tools' ? i.rows : [])))

test('approved command duration matches between live stream and log reconstruction in both delivery orders', () => {
  const bash: ToolCall = { id: 'b1', name: 'bash', arguments: '{"command":"npm test"}' }
  const assistant = { role: 'assistant' as const, content: '', toolCalls: [bash] }
  const usage = { inputTokens: 20, outputTokens: 5 }
  const request: PermissionRequest = { kind: 'exec', tool: 'bash', command: 'npm test', cwd: '/p' }
  const verdict: PermissionVerdict = { decision: 'ask', reason: 'asks' }
  const answer = { decision: 'allow' as const }
  const result = { content: 'ok\n[Exit code: 0]', isError: false }
  const events: SessionEvent[] = [
    timed(1, 0, { type: 'checkpoint', id: 'ck0', turnStart: true }),
    timed(2, 1, { type: 'message', message: { role: 'user', content: 'run tests' } }),
    timed(3, 500, { type: 'message', message: assistant }),
    timed(4, 501, { type: 'usage', usage, model: 'm' }),
    // User takes 12.5 s to approve; checkpoint runs just before tool.execute() (493 ms).
    timed(5, 13_000, { type: 'permission', request, verdict, answer }),
    timed(6, 13_007, { type: 'checkpoint', id: 'ck1', beforeTools: true }),
    timed(7, 13_500, {
      type: 'message',
      message: { role: 'tool', toolCallId: 'b1', name: 'bash', ...result },
    }),
    timed(8, 13_502, { type: 'checkpoint', id: 'ck2', beforeTools: false }),
    timed(9, 14_000, { type: 'message', message: { role: 'assistant', content: 'all good' } }),
    timed(10, 14_001, { type: 'usage', usage, model: 'm' }),
  ]

  // Order 1 (server.ts): session/appended arrives before turn/event(tool_end).
  let s1 = reduce(start(), { type: 'turn_started', input: 'run tests', at: tsAt(0) })
  s1 = reduce(s1, { type: 'appended', events: events.slice(0, 4) })
  s1 = reduce(s1, {
    type: 'turn_event',
    event: { type: 'assistant_message', message: assistant, usage },
    at: tsAt(501),
  })
  s1 = reduce(s1, { type: 'turn_event', event: { type: 'tool_start', call: bash }, at: tsAt(502) })
  s1 = reduce(s1, {
    type: 'approval_asked',
    requestId: 1,
    request,
    verdict,
  })
  s1 = reduce(s1, { type: 'approval_answered', requestId: 1 })
  s1 = reduce(s1, { type: 'appended', events: events.slice(4, 7) })
  s1 = reduce(s1, {
    type: 'turn_event',
    event: { type: 'permission', request, verdict, answer },
    at: tsAt(13_000),
  })
  // loop.ts measures tool_end.durationMs from before authorize(), so it reports ~13 s.
  s1 = reduce(s1, {
    type: 'turn_event',
    event: { type: 'tool_end', call: bash, result, durationMs: 12_998 },
    at: tsAt(13_500),
  })
  expect(allRows(s1)[0]?.durationMs).toBe(493)
  expect(s1.view.commands[0]?.durationMs).toBe(493)

  s1 = reduce(s1, { type: 'appended', events: events.slice(7) })
  s1 = reduce(s1, {
    type: 'turn_event',
    event: {
      type: 'assistant_message',
      message: { role: 'assistant', content: 'all good' },
      usage,
    },
    at: tsAt(14_001),
  })
  s1 = reduce(s1, {
    type: 'turn_event',
    event: { type: 'turn_end', reason: 'done' },
    at: tsAt(14_001),
  })
  s1 = reduce(s1, { type: 'turn_finished', reason: 'done' })

  const reopened = openSession({ info: INFO, events })
  expect(allRows(s1)[0]?.durationMs).toBe(493)
  expect(s1.view.commands[0]?.durationMs).toBe(493)
  expect(allRows(s1)).toEqual(allRows(reopened))
  expect(s1.view.commands).toEqual(reopened.view.commands)

  // Order 2: turn/event(tool_end) arrives while tool is still provisional, then appended confirms it.
  let s2 = reduce(start(), { type: 'turn_started', input: 'run tests', at: tsAt(0) })
  s2 = reduce(s2, {
    type: 'turn_event',
    event: { type: 'assistant_message', message: assistant, usage },
    at: tsAt(501),
  })
  s2 = reduce(s2, { type: 'turn_event', event: { type: 'tool_start', call: bash }, at: tsAt(502) })
  s2 = reduce(s2, {
    type: 'turn_event',
    event: { type: 'permission', request, verdict, answer },
    at: tsAt(13_000),
  })
  s2 = reduce(s2, {
    type: 'turn_event',
    event: { type: 'tool_end', call: bash, result, durationMs: 12_998 },
    at: tsAt(13_500),
  })
  // Before appended arrives, both the tool row and command list fall back consistently.
  expect(allRows(s2)[0]?.durationMs).toBe(12_998)
  expect(s2.view.commands[0]?.durationMs).toBe(12_998)

  s2 = reduce(s2, { type: 'appended', events })
  s2 = reduce(s2, {
    type: 'turn_event',
    event: {
      type: 'assistant_message',
      message: { role: 'assistant', content: 'all good' },
      usage,
    },
    at: tsAt(14_001),
  })
  s2 = reduce(s2, {
    type: 'turn_event',
    event: { type: 'turn_end', reason: 'done' },
    at: tsAt(14_001),
  })
  s2 = reduce(s2, { type: 'turn_finished', reason: 'done' })
  expect(allRows(s2)).toEqual(allRows(reopened))
  expect(s2.view.commands).toEqual(reopened.view.commands)
})

test('live and reopened durations match without checkpoints, across multi-tool batches, subagents, and denials', () => {
  const noCkInfo: ServerInfo = { ...INFO, checkpoints: false }
  const readCall: ToolCall = { id: 'r1', name: 'read', arguments: '{"path":"/p/a.js"}' }
  const taskCall: ToolCall = {
    id: 't1',
    name: 'task',
    arguments: '{"description":"inspect","agent":"explore","prompt":"check"}',
  }
  const bashAllow: ToolCall = { id: 'b1', name: 'bash', arguments: '{"command":"npm test"}' }
  const bashDeny: ToolCall = { id: 'b2', name: 'bash', arguments: '{"command":"rm -rf tmp"}' }
  const assistant = {
    role: 'assistant' as const,
    content: '',
    toolCalls: [readCall, taskCall, bashAllow, bashDeny],
  }
  const usage = { inputTokens: 50, outputTokens: 15 }
  const subSpent = { inputTokens: 120, outputTokens: 30 }
  const askAllow: PermissionRequest = { kind: 'exec', tool: 'bash', command: 'npm test', cwd: '/p' }
  const askDeny: PermissionRequest = {
    kind: 'exec',
    tool: 'bash',
    command: 'rm -rf tmp',
    cwd: '/p',
  }
  const verdict: PermissionVerdict = { decision: 'ask', reason: 'asks' }

  const events: SessionEvent[] = [
    timed(1, 0, { type: 'message', message: { role: 'user', content: 'go' } }),
    timed(2, 200, { type: 'message', message: assistant }),
    timed(3, 201, { type: 'usage', usage, model: 'm' }),
    // 1) auto-allowed read: 25 ms
    timed(4, 226, {
      type: 'message',
      message: { role: 'tool', toolCallId: 'r1', name: 'read', content: '     1\tx' },
    }),
    // 2) auto-allowed task subagent: 1000 ms, followed by subagent usage at +10 ms
    timed(5, 1226, {
      type: 'message',
      message: { role: 'tool', toolCallId: 't1', name: 'task', content: 'report' },
    }),
    timed(6, 1236, { type: 'usage', usage: subSpent, model: 'm', source: 'subagent' }),
    // 3) approved bash (no checkpoints): 12.5 s wait, then 493 ms execution
    timed(7, 13_736, {
      type: 'permission',
      request: askAllow,
      verdict,
      answer: { decision: 'allow' },
    }),
    timed(8, 14_229, {
      type: 'message',
      message: { role: 'tool', toolCallId: 'b1', name: 'bash', content: '[Exit code: 0]' },
    }),
    // 4) denied bash: 5 s wait before deny, 1 ms to record error result
    timed(9, 19_229, {
      type: 'permission',
      request: askDeny,
      verdict,
      answer: { decision: 'deny', feedback: 'no' },
    }),
    timed(10, 19_230, {
      type: 'message',
      message: {
        role: 'tool',
        toolCallId: 'b2',
        name: 'bash',
        content: 'Permission denied by the user. User feedback: no',
        isError: true,
      },
    }),
  ]

  let s = reduce(openSession({ info: noCkInfo, events: [] }), {
    type: 'turn_started',
    input: 'go',
    at: tsAt(0),
  })
  s = reduce(s, { type: 'appended', events: events.slice(0, 3) })
  s = reduce(s, {
    type: 'turn_event',
    event: { type: 'assistant_message', message: assistant, usage },
    at: tsAt(201),
  })
  s = reduce(s, { type: 'appended', events: events.slice(3, 4) })
  s = reduce(s, {
    type: 'turn_event',
    event: { type: 'tool_end', call: readCall, result: { content: '     1\tx' }, durationMs: 25 },
    at: tsAt(226),
  })
  s = reduce(s, { type: 'appended', events: events.slice(4, 6) })
  s = reduce(s, {
    type: 'turn_event',
    event: {
      type: 'tool_end',
      call: taskCall,
      result: { content: 'report', spent: [{ usage: subSpent, model: 'm' }] },
      durationMs: 1010,
    },
    at: tsAt(1236),
  })
  s = reduce(s, { type: 'appended', events: events.slice(6, 8) })
  s = reduce(s, {
    type: 'turn_event',
    event: { type: 'permission', request: askAllow, verdict, answer: { decision: 'allow' } },
    at: tsAt(13_736),
  })
  s = reduce(s, {
    type: 'turn_event',
    event: {
      type: 'tool_end',
      call: bashAllow,
      result: { content: '[Exit code: 0]' },
      durationMs: 12_993,
    },
    at: tsAt(14_229),
  })
  s = reduce(s, { type: 'appended', events: events.slice(8, 10) })
  s = reduce(s, {
    type: 'turn_event',
    event: {
      type: 'permission',
      request: askDeny,
      verdict,
      answer: { decision: 'deny', feedback: 'no' },
    },
    at: tsAt(19_229),
  })
  s = reduce(s, {
    type: 'turn_event',
    event: {
      type: 'tool_end',
      call: bashDeny,
      result: { content: 'Permission denied by the user. User feedback: no', isError: true },
      durationMs: 5001,
    },
    at: tsAt(19_230),
  })
  s = reduce(s, {
    type: 'turn_event',
    event: { type: 'turn_end', reason: 'done' },
    at: tsAt(19_230),
  })
  s = reduce(s, { type: 'turn_finished', reason: 'done' })

  const reopened = openSession({ info: noCkInfo, events })
  expect(allRows(s).map((r) => r.durationMs)).toEqual([25, 1000, 493, 1])
  expect(allRows(s)).toEqual(allRows(reopened))
  expect(s.view.commands).toEqual(reopened.view.commands)
})

test('an approval asked by one of several subagents marks the card of that one', () => {
  const task = (id: string, description: string): ToolCall => ({
    id,
    name: 'task',
    arguments: JSON.stringify({ description, prompt: 'p', agent: 'explore' }),
  })
  const calls = [task('t1', 'look at a'), task('t2', 'look at b')]
  let s = reduce(start(), { type: 'turn_started', input: 'go', at: AT })
  s = reduce(s, {
    type: 'appended',
    events: log(
      { type: 'message', message: { role: 'user', content: 'go' } },
      { type: 'message', message: { role: 'assistant', content: '', toolCalls: calls } },
    ),
  })
  for (const call of calls) {
    s = reduce(s, { type: 'turn_event', event: { type: 'tool_start', call }, at: AT })
  }
  const request: PermissionRequest = { kind: 'read', tool: 'read', path: '/elsewhere/x' }
  const verdict: PermissionVerdict = { decision: 'ask', reason: 'outside the project' }
  s = reduce(
    s,
    messageAction(
      {
        kind: 'request',
        connectionId: 'c',
        requestId: 7,
        method: 'approval/ask',
        params: { request, verdict, origin: { toolCallId: 't2' } },
      },
      AT,
    ),
  )

  const rows = s.view.turns[0]?.items.flatMap((i) => (i.kind === 'tools' ? i.rows : [])) ?? []
  expect(rows.map((row) => [row.id, row.state])).toEqual([
    ['t1', 'running'],
    ['t2', 'waiting'],
  ])
  expect(s.view.approval).toMatchObject({ requestId: 7, origin: { toolCallId: 't2' } })
  expect(s.view.approval?.from).toBe(rows[1]?.code)
})

test('diagnostics of an edit show on its row, from the log and from the live result, and stay out of its diff', () => {
  const edit: ToolCall = { id: 'e1', name: 'edit', arguments: '{"path":"/p/a.ts"}' }
  const feedback = '<diagnostics server="ts" file="a.ts">\nerror 1:7 2322: no\n</diagnostics>'
  const run = {
    server: 'ts',
    file: 'a.ts',
    outcome: 'ok' as const,
    durationMs: 40,
    errors: 1,
    warnings: 0,
    shown: [{ severity: 'error' as const, line: 1, column: 7, message: 'no', code: '2322' }],
    feedback,
  }
  const content = `Edited /p/a.ts\n@@ -1 +1 @@\n-a\n+b\n\n${feedback}`
  const logged = start(
    log(
      { type: 'checkpoint', id: 'k', turnStart: true },
      { type: 'message', message: { role: 'user', content: 'fix' } },
      { type: 'message', message: { role: 'assistant', content: '', toolCalls: [edit] } },
      { type: 'diagnostics', run, toolCallId: 'e1' },
      { type: 'message', message: { role: 'tool', toolCallId: 'e1', name: 'edit', content } },
    ),
  )
  const turn = logged.view.turns[0]
  const tools = turn?.items.find((i) => i.kind === 'tools')
  expect(tools?.kind === 'tools' && tools.rows[0]?.diagnostics).toEqual([run])
  expect(turn?.files[0]).toMatchObject({ path: 'a.ts', added: 1, removed: 1 })
  expect(turn?.files[0]?.diffs[0]?.lines.some((line) => line.text.includes('diagnostics'))).toBe(
    false,
  )

  let live = reduce(start(), { type: 'turn_started', input: 'fix', at: AT })
  live = reduce(live, {
    type: 'turn_event',
    event: {
      type: 'assistant_message',
      message: { role: 'assistant', content: '', toolCalls: [edit] },
      usage: { inputTokens: 1, outputTokens: 1 },
    },
    at: AT,
  })
  live = reduce(live, { type: 'turn_event', event: { type: 'tool_start', call: edit }, at: AT })
  live = reduce(live, {
    type: 'turn_event',
    event: {
      type: 'tool_end',
      call: edit,
      result: { content, diagnostics: [run] },
      durationMs: 50,
    },
    at: AT,
  })
  const row = live.view.turns[0]?.items.flatMap((i) => (i.kind === 'tools' ? i.rows : []))[0]
  expect(row?.diagnostics).toEqual([run])

  const told = messageAction(
    {
      kind: 'notification',
      connectionId: 'c',
      method: 'lsp/changed',
      params: { lsp: [{ name: 'ts', state: 'ready', extensions: ['.ts'], sandbox: 'sandboxed' }] },
    },
    AT,
  )
  expect(reduce(live, told).info.lsp).toEqual([
    { name: 'ts', state: 'ready', extensions: ['.ts'], sandbox: 'sandboxed' },
  ])
})
