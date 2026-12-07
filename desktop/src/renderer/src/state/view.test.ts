import { expect, test } from 'vitest'
import type { ServerInfo } from '../../../../../src/core/protocol.ts'
import type { SessionEvent, SessionEventBody } from '../../../../../src/core/types.ts'
import { buildView, type Overlay } from './view.ts'

const INFO = {
  cwd: '/work/shop',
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
  questions: [],
  running: false,
}

const T0 = Date.parse('2026-12-04T20:00:00Z')

/** A log from bodies and the second each one is written at. */
function log(entries: [number, SessionEventBody][]): SessionEvent[] {
  return entries.map(
    ([second, body], seq) =>
      ({ ...body, seq, ts: new Date(T0 + second * 1000).toISOString() }) as SessionEvent,
  )
}

const checkpoint = (id: string): SessionEventBody => ({ type: 'checkpoint', id, turnStart: true })
const user = (content: string): SessionEventBody => ({
  type: 'message',
  message: { role: 'user', content },
})
const assistant = (content: string): SessionEventBody => ({
  type: 'message',
  message: { role: 'assistant', content },
})
const UNDO_NOTE = 'The user undid the file changes of your last turn.'

const notices = (events: SessionEvent[]): string[] =>
  buildView(INFO, events, IDLE).turns.flatMap((t) =>
    t.items.flatMap((i) => (i.kind === 'notice' ? [i.text] : [])),
  )

test('undoing a turn later does not add to the time the turn took', () => {
  const events = log([
    [0, checkpoint('a')],
    [0, user('fix the bug')],
    [4, assistant('done')],
    [55, { type: 'restore', checkpointSeq: 0, files: ['a.py'] }],
    [55, user(UNDO_NOTE)],
  ])
  const turn = buildView(INFO, events, IDLE).turns[0]
  expect(turn?.undone).toBe(true)
  expect(turn?.durationMs).toBe(4000)
})

test('going back several turns is told once, with every file and the turn it went back to', () => {
  const events = log([
    [0, checkpoint('a')],
    [0, user('one')],
    [1, assistant('ok')],
    [2, checkpoint('b')],
    [2, user('two')],
    [3, assistant('ok')],
    [4, checkpoint('c')],
    [4, user('three')],
    [5, assistant('ok')],
    [9, { type: 'restore', checkpointSeq: 6, files: ['c.py'] }],
    [9, user(UNDO_NOTE)],
    [9, { type: 'restore', checkpointSeq: 3, files: [] }],
    [9, { type: 'restore', checkpointSeq: 0, files: ['a.py', 'c.py'] }],
    [9, user(UNDO_NOTE)],
  ])
  expect(notices(events)).toEqual(['已把 2 个文件恢复到回合 1 之前：c.py、a.py'])
})

test('undoing one turn is told as before', () => {
  const head: [number, SessionEventBody][] = [
    [0, checkpoint('a')],
    [0, user('one')],
    [1, assistant('ok')],
  ]
  expect(
    notices(log([...head, [9, { type: 'restore', checkpointSeq: 0, files: ['a.py'] }]])),
  ).toEqual(['已把 1 个文件恢复到这一回合之前：a.py'])
  expect(notices(log([...head, [9, { type: 'restore', checkpointSeq: 0, files: [] }]]))).toEqual([
    '已恢复到这一回合之前，没有文件需要还原。',
  ])
})

test('the snapshot taken after a plan was approved has a label', () => {
  const events = log([
    [0, checkpoint('a')],
    [0, user('[Plan mode off: plan approved]\nCarry out the plan.')],
    [1, assistant('done')],
    [2, checkpoint('b')],
    [2, user('next')],
    [3, assistant('ok')],
  ])
  expect(buildView(INFO, events, IDLE).snapshots.map((s) => s.label)).toEqual([
    '按计划执行',
    '会话开始时的工作区',
  ])
})

const ROOTED = { ...INFO, projectRoot: '/work/shop' } as ServerInfo
const todoCall = (id: string, todos: unknown): SessionEventBody => ({
  type: 'message',
  message: {
    role: 'assistant',
    content: '',
    toolCalls: [{ id, name: 'todo', arguments: JSON.stringify({ todos }) }],
  },
})
const todoResult = (id: string, isError = false): SessionEventBody => ({
  type: 'message',
  message: { role: 'tool', toolCallId: id, name: 'todo', content: 'ok', isError },
})

test('the todo list is the one of the last call that succeeded', () => {
  const list = [
    { content: 'look', status: 'completed' },
    { content: '<img src=x>', status: 'in_progress' },
  ]
  const events = log([
    [0, user('go')],
    [1, todoCall('a', list)],
    [1, todoResult('a')],
    [2, todoCall('b', [{ content: 'refused', status: 'pending' }])],
    [2, todoResult('b', true)],
    [3, todoCall('c', [{ content: 'bad', status: 'unknown' }])],
    [3, todoResult('c')],
  ])
  const view = buildView(ROOTED, events, IDLE)
  expect(view.todos).toEqual(list)
  const rows = view.turns[0]?.items.flatMap((i) => (i.kind === 'tools' ? i.rows : []))
  expect(rows?.[0]).toMatchObject({ label: '更新待办', summary: '1/2 完成', state: 'done' })
  expect(rows?.[1]).toMatchObject({ state: 'error' })
  expect(buildView(ROOTED, log([[0, user('go')]]), IDLE).todos).toEqual([])
})

test('the todo list repeated after a compaction starts no turn', () => {
  const note = '[Todo list after compaction] Older history was summarised.'
  const events = log([
    [0, user('go')],
    [1, todoCall('a', [{ content: 'look', status: 'pending' }])],
    [1, todoResult('a')],
    [2, { type: 'compaction', summary: 's', firstKeptSeq: 3, tokensBefore: 9 }],
    [2, user(note)],
    [3, assistant('done')],
    [4, user(note)],
  ])
  const view = buildView(ROOTED, events, IDLE)
  expect(view.turns.map((t) => t.user)).toEqual(['go', note])
  expect(view.todos).toHaveLength(1)
})
