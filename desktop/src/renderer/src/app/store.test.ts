import { expect, test } from 'vitest'
import type { DesktopApi } from '../../../shared/api.ts'
import type {
  ApprovalAnswer,
  SessionEvent,
  SessionEventBody,
  ToolCall,
} from '../../../../../src/core/types.ts'
import { createFake } from '../preview/fake.ts'
import { PROJECTS, scriptFor, seed } from '../preview/scenarios.ts'
import type { ToolRow } from '../state/view.ts'
import { Store } from './store.ts'

const T0 = Date.parse('2026-11-23T04:51:00Z')

async function open(sessionId = 's-discount', mode?: 'read-only' | 'yolo') {
  let t = T0
  const now = (): number => t
  const fake = createFake({
    now,
    projects: PROJECTS,
    sessions: seed('approval', T0),
    script: scriptFor,
    pace: 0,
    elapse: (ms) => (t += ms),
  })
  const store = new Store(fake.api, now)
  await store.init()
  await store.openSession(sessionId, mode)
  return { store, ...fake }
}

async function until(test: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !test(); i++) await new Promise((r) => setTimeout(r, 0))
  if (!test()) throw new Error('condition never became true')
}

const view = (store: Store) => {
  const live = store.current()
  if (!live) throw new Error('no session is open')
  return live.state.view
}
const rows = (store: Store): ToolRow[] =>
  view(store).turns.flatMap((t) => t.items.flatMap((i) => (i.kind === 'tools' ? i.rows : [])))

async function answerNext(store: Store, answer: ApprovalAnswer): Promise<void> {
  await until(() => view(store).approval !== undefined)
  const ask = view(store).approval
  if (ask) await store.answer(ask.requestId, answer)
}

const BUG = '测试挂了。找到 bug 并修复，然后重跑测试确认。'

test('a turn streams into tool rows, stops at an approval with the diff, and finishes once allowed', async () => {
  const { store } = await open()
  const turn = store.send(BUG)
  await answerNext(store, { decision: 'allow' })
  await until(() => view(store).approval?.request.kind === 'write')

  const waiting = view(store)
  expect(waiting.running).toBe(true)
  expect(waiting.turns[0]?.user).toBe(BUG)
  expect(rows(store).map((r) => [r.kind, r.state])).toEqual([
    ['bash', 'error'],
    ['glob', 'done'],
    ['read', 'done'],
    ['read', 'done'],
    ['edit', 'waiting'],
  ])
  expect(rows(store)[0]).toMatchObject({ summary: '退出码 1 · 1 个测试失败', durationMs: 1900 })
  expect(rows(store)[2]?.summary).toBe('19 行')
  expect(waiting.files).toMatchObject([
    { path: 'src/cart.js', added: 1, removed: 1, pending: true },
  ])

  await answerNext(store, { decision: 'allow' })
  await answerNext(store, { decision: 'allow' })
  await turn
  const done = view(store)
  expect(done.running).toBe(false)
  expect(done.approval).toBeUndefined()
  expect(done.files).toMatchObject([{ path: 'src/cart.js', pending: false }])
  expect(rows(store).find((r) => r.kind === 'edit')).toMatchObject({
    state: 'done',
    approval: 'approved',
  })
  expect(done.turns[0]?.answer).toContain('已修复')
  expect(done.usage.input).toBeGreaterThan(0)
})

test('what the live turn showed equals what the log shows after reopening', async () => {
  const { store } = await open()
  const turn = store.send(BUG)
  for (let i = 0; i < 3; i++) await answerNext(store, { decision: 'allow' })
  await turn
  const strip = (r: ToolRow) => ({
    kind: r.kind,
    code: r.code,
    state: r.state,
    summary: r.summary,
    approval: r.approval,
    durationMs: r.durationMs,
  })
  const live = {
    rows: rows(store).map(strip),
    commands: view(store).commands,
    usage: view(store).usage,
    files: view(store).files,
  }
  await store.reconnect()
  expect({
    rows: rows(store).map(strip),
    commands: view(store).commands,
    usage: view(store).usage,
    files: view(store).files,
  }).toEqual(live)
})

test('deny with feedback reaches the process and the row shows the refusal', async () => {
  const { store, control } = await open()
  const turn = store.send(BUG)
  await answerNext(store, { decision: 'deny', feedback: '先别跑测试' })
  await answerNext(store, { decision: 'deny' })
  await answerNext(store, { decision: 'allow' })
  await turn
  expect(control.calls.filter((c) => c.method === 'answer').map((c) => c.params)).toEqual([
    { decision: 'deny', feedback: '先别跑测试' },
    { decision: 'deny' },
    { decision: 'allow' },
  ])
  const bash = rows(store)[0]
  expect(bash).toMatchObject({ state: 'error', approval: 'denied' })
  expect(bash?.output).toContain('先别跑测试')
  expect(view(store).files).toEqual([])
})

test('allow for the session is not asked again; allow for the project carries to another session', async () => {
  const { store, control } = await open()
  const turn = store.send(BUG)
  await answerNext(store, { decision: 'allow', remember: 'session' })
  await answerNext(store, { decision: 'allow', remember: 'project' })
  await turn
  const answers = control.calls.filter((c) => c.method === 'answer')
  expect(answers.map((c) => c.params)).toEqual([
    { decision: 'allow', remember: 'session' },
    { decision: 'allow', remember: 'project' },
  ])
  expect(view(store).running).toBe(false)

  await store.openSession('s-format')
  const second = store.send(BUG)
  await answerNext(store, { decision: 'allow' })
  await answerNext(store, { decision: 'allow' })
  await second
  expect(control.calls.filter((c) => c.method === 'answer')).toHaveLength(4)
  expect(rows(store).find((r) => r.kind === 'edit')?.state).toBe('done')
})

test('a write waiting for approval brings the diff tab up; a command waiting does not', async () => {
  const { store } = await open()
  store.set({ pane: false, paneTab: 'usage' })
  const turn = store.send(BUG)
  await until(() => view(store).approval?.request.kind === 'exec')
  expect(store.state).toMatchObject({ pane: false, paneTab: 'usage' })

  await answerNext(store, { decision: 'allow' })
  await until(() => view(store).approval?.request.kind === 'write')
  expect(store.state).toMatchObject({ pane: true, paneTab: 'diff', terminal: false })

  await store.abort()
  await turn
})

test('abort withdraws the pending approval and ends the turn as stopped', async () => {
  const { store } = await open()
  const turn = store.send(BUG)
  await until(() => view(store).approval !== undefined)
  await store.abort()
  await turn
  const v = view(store)
  expect(v.approval).toBeUndefined()
  expect(v.running).toBe(false)
  expect(v.turns[0]?.end).toBe('aborted')
  expect(rows(store)[0]?.state).toBe('interrupted')
})

test('undo restores the last turn and marks it undone', async () => {
  const { store, control } = await open()
  const turn = store.send(BUG)
  for (let i = 0; i < 3; i++) await answerNext(store, { decision: 'allow' })
  await turn
  expect(view(store).canUndo).toBe(true)
  expect(view(store).snapshots).toHaveLength(1)
  await store.undo(1)
  expect(control.calls.some((c) => c.method === 'session/undo')).toBe(true)
  expect(view(store).turns[0]?.undone).toBe(true)
  expect(view(store).canUndo).toBe(false)
  expect(view(store).turns).toHaveLength(1)
  expect(store.state.toast).toBe('已恢复 1 个文件')
})

test('switching the mode reconnects the same session, but not while a turn runs', async () => {
  const { store, control } = await open()
  const first = store.current()?.connectionId
  await store.setMode('yolo')
  expect(store.current()?.state.info.permissionMode).toBe('yolo')
  expect(store.current()?.summary.meta.id).toBe('s-discount')
  expect(store.current()?.connectionId).not.toBe(first)
  expect(control.calls.filter((c) => c.method === 'connect').at(-1)?.params).toEqual({
    projectId: 'p-cart',
    sessionId: 's-discount',
    mode: 'yolo',
  })
  expect(control.connections()).toHaveLength(1)

  await store.setMode('default')
  const turn = store.send(BUG)
  await until(() => view(store).approval !== undefined)
  const during = store.current()?.connectionId
  await store.setMode('yolo')
  expect(store.current()?.connectionId).toBe(during)
  expect(store.current()?.state.info.permissionMode).toBe('default')
  await store.abort()
  await turn
})

test('read-only mode shows refused calls as blocked without asking', async () => {
  const { store, control } = await open('s-discount', 'read-only')
  await store.send(BUG)
  expect(control.calls.some((c) => c.method === 'answer')).toBe(false)
  expect(rows(store)[0]).toMatchObject({ state: 'error', approval: 'blocked' })
})

test('a connection that closes ends the turn, drops approvals and can be reopened', async () => {
  const { store, control } = await open()
  const turn = store.send(BUG)
  await until(() => view(store).approval !== undefined)
  control.crash(store.current()?.connectionId ?? '')
  await turn
  const state = store.current()?.state
  expect(state?.closed?.error).toContain('退出')
  expect(state?.view.running).toBe(false)
  expect(state?.view.approval).toBeUndefined()

  await store.send('再试一次')
  expect(control.calls.filter((c) => c.method === 'turn/run')).toHaveLength(1)

  await store.reconnect()
  expect(store.current()?.state.closed).toBeUndefined()
  expect(view(store).turns[0]?.user).toBe(BUG)
})

test('the first message of the new-session page starts a session in the chosen mode', async () => {
  const { store, control } = await open()
  store.goHome('p-cart')
  await store.setMode('yolo')
  await store.send('随便做点什么')
  expect(store.state.route.kind).toBe('session')
  expect(control.calls.filter((c) => c.method === 'connect').at(-1)?.params).toEqual({
    projectId: 'p-cart',
    mode: 'yolo',
  })
  expect(view(store).running).toBe(false)
  expect(rows(store).map((r) => r.kind)).toEqual(['read', 'bash', 'edit', 'mcp'])
  expect(control.connections()).toHaveLength(1)
})

test('a session that closes during its first turn can be reconnected', async () => {
  const { store, control } = await open()
  store.goHome('p-cart')
  const turn = store.send('随便做点什么')
  await until(() => store.current()?.state.view.approval !== undefined)
  const id = store.current()?.summary.meta.id
  control.crash(store.current()?.connectionId ?? '')
  await until(() => store.current()?.state.closed !== undefined)
  await store.reconnect()
  await turn
  expect(store.current()?.summary.meta.id).toBe(id)
  expect(store.current()?.state.closed).toBeUndefined()
  expect(store.state.opening).toBeUndefined()
})

test('settings never hold the key; saving passes it on once', async () => {
  const { store, control } = await open()
  await store.saveSettings({ theme: 'light' }, 'not-a-real-key')
  expect(JSON.stringify(store.state)).not.toContain('not-a-real-key')
  expect(control.calls.find((c) => c.method === 'setApiKey')?.params).toEqual({
    length: 14,
    api: '',
  })
  expect(store.state.settings).toMatchObject({ theme: 'light', hasApiKey: true })
})

test('a key saved with another API choice is kept as the key of that choice', async () => {
  const { store, control } = await open()
  await store.saveSettings({ provider: { api: 'gemini', baseUrl: '', model: '' } }, 'gemini-key')
  expect(control.calls.findLast((c) => c.method === 'setApiKey')?.params).toEqual({
    length: 10,
    api: 'gemini',
  })
  expect(store.state.settings).toMatchObject({ hasApiKey: true, savedApiKeys: ['', 'gemini'] })
  // Switching without typing a key keeps both, and shows whether the new choice has one.
  await store.saveSettings({ provider: { api: 'anthropic', baseUrl: '', model: '' } })
  expect(store.state.settings).toMatchObject({ hasApiKey: false, savedApiKeys: ['', 'gemini'] })
  await store.saveSettings({ provider: { api: 'gemini', baseUrl: '', model: '' } })
  expect(store.state.settings?.hasApiKey).toBe(true)
})

test('a save that fails changes neither the key nor the settings', async () => {
  const { store, api, control } = await open()
  const before = structuredClone(store.state.settings)
  const setSettings = api.setSettings
  api.setSettings = async (patch) => {
    if (patch.provider?.baseUrl === 'bad') throw new Error('rejected')
    return setSettings(patch)
  }
  expect(await store.saveSettings({ provider: { api: '', baseUrl: 'bad', model: '' } }, 'k')).toBe(
    false,
  )
  expect(control.calls.some((c) => c.method === 'setApiKey')).toBe(false)

  api.setApiKey = async () => {
    throw new Error('no secure storage')
  }
  expect(await store.saveSettings({ theme: 'light' }, 'k')).toBe(false)
  expect(await api.getSettings()).toEqual(before)
})

async function openMultiTurn() {
  let t = T0
  const now = (): number => t
  const fake = createFake({
    now,
    projects: PROJECTS,
    sessions: seed('finished', T0),
    script: scriptFor,
    pace: 0,
    elapse: (ms) => (t += ms),
  })
  const store = new Store(fake.api, now)
  await store.init()
  await store.openSession('s-format')
  const turn = store.send(
    '给 format.js 加一个 percent()。先让子 agent 查一下 money() 在哪些地方被调用。',
  )
  await answerNext(store, { decision: 'allow' })
  await answerNext(store, { decision: 'allow' })
  await turn
  return { store, ...fake }
}

test('askUndo opens confirmation without sending session/undo; cancelling sends zero requests', async () => {
  const { store, control } = await openMultiTurn()
  const snaps = view(store).snapshots
  expect(snaps).toHaveLength(2)
  const oldest = snaps[1]
  expect(oldest).toMatchObject({ turn: 1, steps: 2, undone: false })

  store.set({ popover: 'session' })
  store.askUndo(oldest!.steps, oldest)
  expect(store.state.popover).toBeUndefined()
  expect(store.state.undoConfirm).toEqual({
    sessionId: 's-format',
    steps: 2,
    turn: 1,
    ts: oldest!.ts,
    label: oldest!.label,
  })
  expect(control.calls.filter((c) => c.method === 'session/undo')).toHaveLength(0)

  store.cancelUndo()
  expect(store.state.undoConfirm).toBeUndefined()
  expect(control.calls.filter((c) => c.method === 'session/undo')).toHaveLength(0)
  expect(view(store).turns.every((t) => !t.undone)).toBe(true)
})

test('confirmUndo closes dialog at once and sends session/undo point.steps times', async () => {
  const { store, control } = await openMultiTurn()
  const oldest = view(store).snapshots[1]!
  store.askUndo(oldest.steps, oldest)
  expect(store.state.undoConfirm?.steps).toBe(2)

  let openDuringRequest: unknown = 'unset'
  const origRequest = store['api'].request.bind(store['api'])
  store['api'].request = (async (connId, method, params) => {
    if (method === 'session/undo' && openDuringRequest === 'unset') {
      openDuringRequest = store.state.undoConfirm
    }
    return origRequest(connId, method, params)
  }) as (typeof store)['api']['request']

  await store.confirmUndo()
  expect(openDuringRequest).toBeUndefined()
  expect(store.state.undoConfirm).toBeUndefined()
  expect(control.calls.filter((c) => c.method === 'session/undo')).toHaveLength(2)
  expect(view(store).turns.every((t) => t.undone)).toBe(true)
  expect(view(store).snapshots.every((s) => s.undone)).toBe(true)
  expect(view(store).canUndo).toBe(false)
})

test('single-step undo triggers (turn-end / menu / Ctrl+Z / /undo) confirm before sending session/undo', async () => {
  const { store, control } = await openMultiTurn()

  await store.send('/undo')
  expect(store.state.undoConfirm).toMatchObject({ sessionId: 's-format', steps: 1, turn: 2 })
  expect(control.calls.filter((c) => c.method === 'session/undo')).toHaveLength(0)

  store.cancelUndo()
  expect(store.state.undoConfirm).toBeUndefined()
  expect(control.calls.filter((c) => c.method === 'session/undo')).toHaveLength(0)

  store.askUndo(1)
  expect(store.state.undoConfirm).toMatchObject({ sessionId: 's-format', steps: 1, turn: 2 })
  await store.confirmUndo()
  expect(control.calls.filter((c) => c.method === 'session/undo')).toHaveLength(1)
  expect(view(store).turns[0]?.undone).toBe(false)
  expect(view(store).turns[1]?.undone).toBe(true)
  expect(view(store).canUndo).toBe(true)
})

test('askUndo refuses non-undoable or running sessions and route navigation clears undoConfirm', async () => {
  const { store, control } = await openMultiTurn()
  store.askUndo(1)
  expect(store.state.undoConfirm).toBeDefined()
  store.goHome()
  expect(store.state.undoConfirm).toBeUndefined()

  await store.openSession('s-format')
  const turn = store.send(BUG)
  await until(() => view(store).approval !== undefined)
  store.askUndo(1)
  expect(store.state.undoConfirm).toBeUndefined()
  await store.abort()
  await turn

  // Undo all remaining turns and verify askUndo shows a toast without opening the dialog.
  await store.undo(3)
  expect(view(store).canUndo).toBe(false)
  const before = control.calls.filter((c) => c.method === 'session/undo').length
  store.askUndo(1)
  expect(store.state.undoConfirm).toBeUndefined()
  expect(store.state.toast).toBe('没有可以撤销的回合')
  expect(control.calls.filter((c) => c.method === 'session/undo')).toHaveLength(before)
})

test('approved command duration matches between a live server turn and reopening the session', async () => {
  let t = T0
  const now = (): number => t
  const sessions = seed('approval', T0)
  const fake = createFake({
    now,
    projects: PROJECTS,
    sessions,
    script: scriptFor,
    pace: 0,
    elapse: (ms) => (t += ms),
  })
  const listeners = new Set<Parameters<DesktopApi['onMessage']>[0]>()
  fake.api.onMessage((m) => {
    for (const listener of listeners) listener(m)
  })
  const stored: SessionEvent[] = []
  let settleAsk: ((answer: ApprovalAnswer) => void) | undefined
  const api: DesktopApi = {
    ...fake.api,
    onMessage: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    connect: async (input) => {
      const conn = await fake.api.connect(input)
      return { ...conn, events: structuredClone(stored) }
    },
    answer: async (_connectionId, _requestId, result) => {
      settleAsk?.(result)
      settleAsk = undefined
    },
    request: (async (connectionId: string, method: string) => {
      if (method !== 'turn/run') throw new Error(`unexpected ${method}`)
      const emit = (message: Parameters<Parameters<DesktopApi['onMessage']>[0]>[0]) => {
        for (const listener of listeners) listener(message)
      }
      const append = (body: SessionEventBody) => {
        const ev: SessionEvent = {
          ...body,
          seq: stored.length + 1,
          ts: new Date(t).toISOString(),
        }
        stored.push(ev)
        emit({
          kind: 'notification',
          connectionId,
          method: 'session/appended',
          params: { events: [ev] },
        })
      }
      const bash: ToolCall = { id: 'b1', name: 'bash', arguments: '{"command":"npm test"}' }
      const usage = { inputTokens: 100, outputTokens: 20 }
      const assistant = { role: 'assistant' as const, content: '', toolCalls: [bash] }
      const req = {
        kind: 'exec' as const,
        tool: 'bash',
        command: 'npm test',
        cwd: '/home/jianghe/code/cart',
      }
      const verdict = { decision: 'ask' as const, reason: 'asks' }

      append({ type: 'checkpoint', id: 'ck0', turnStart: true })
      append({ type: 'message', message: { role: 'user', content: 'run tests' } })
      t += 200
      append({ type: 'message', message: assistant })
      append({ type: 'usage', usage, model: 'm' })
      emit({
        kind: 'notification',
        connectionId,
        method: 'turn/event',
        params: { event: { type: 'assistant_message', message: assistant, usage } },
      })
      const startedAt = t
      emit({
        kind: 'notification',
        connectionId,
        method: 'turn/event',
        params: { event: { type: 'tool_start', call: bash } },
      })
      const answer = await new Promise<ApprovalAnswer>((resolve) => {
        settleAsk = resolve
        emit({
          kind: 'request',
          connectionId,
          requestId: 1,
          method: 'approval/ask',
          params: { request: req, verdict },
        })
      })
      append({ type: 'permission', request: req, verdict, answer })
      emit({
        kind: 'notification',
        connectionId,
        method: 'turn/event',
        params: { event: { type: 'permission', request: req, verdict, answer } },
      })
      t += 7
      append({ type: 'checkpoint', id: 'ck1', beforeTools: true })
      t += 493
      const result = { content: 'ok\n[Exit code: 0]' }
      append({
        type: 'message',
        message: { role: 'tool', toolCallId: 'b1', name: 'bash', ...result },
      })
      emit({
        kind: 'notification',
        connectionId,
        method: 'turn/event',
        params: {
          event: { type: 'tool_end', call: bash, result, durationMs: t - startedAt },
        },
      })
      append({ type: 'checkpoint', id: 'ck2', beforeTools: false })
      emit({
        kind: 'notification',
        connectionId,
        method: 'turn/event',
        params: { event: { type: 'turn_end', reason: 'done' } },
      })
      return { reason: 'done', text: '', steps: 1, usage }
    }) as DesktopApi['request'],
  }

  const store = new Store(api, now)
  await store.init()
  await store.openSession('s-discount')
  const turn = store.send('run tests')
  await until(() => view(store).approval !== undefined)
  // User takes 12.5 s to approve; tool then executes in 493 ms.
  t += 12_500
  await answerNext(store, { decision: 'allow' })
  await turn

  expect(rows(store)[0]?.durationMs).toBe(493)
  expect(view(store).commands[0]?.durationMs).toBe(493)

  await store.reconnect()
  expect(rows(store)[0]?.durationMs).toBe(493)
  expect(view(store).commands[0]?.durationMs).toBe(493)
})

test('askRewind opens confirmation without sending session/fork; cancelling sends nothing', async () => {
  const { store, control } = await openMultiTurn()
  const first = view(store).turns[0]
  expect(first).toMatchObject({ index: 1, restorable: true })
  expect(first?.forkSeq).toBeTypeOf('number')

  store.askRewind(1)
  expect(store.state.rewindConfirm).toMatchObject({
    sessionId: 's-format',
    turn: 1,
    forkSeq: first?.forkSeq,
    user: first?.user,
    restorable: true,
    turns: 2,
  })
  store.cancelRewind()
  expect(store.state.rewindConfirm).toBeUndefined()
  await store.confirmRewind(true)
  expect(control.calls.filter((c) => c.method === 'session/fork')).toHaveLength(0)
})

test('a confirmed rewind restores files, opens the fork and leaves the first session as it was', async () => {
  const { store, control } = await openMultiTurn()
  const second = view(store).turns[1]
  const before = structuredClone(store.current()?.state.log)
  store.askRewind(2)
  await store.confirmRewind(true)

  expect(control.calls.filter((c) => c.method === 'session/fork').map((c) => c.params)).toEqual([
    { uptoSeq: second?.forkSeq, restoreFiles: true },
  ])
  const fork = store.current()
  expect(fork?.summary.meta.id).not.toBe('s-format')
  expect(fork?.summary.meta.parentId).toBe('s-format')
  expect(fork?.state.view.turns.map((t) => t.index)).toEqual([1])
  expect(store.state.drafts[fork?.summary.meta.id ?? '']).toBe(second?.user)
  expect(store.state.toast).toContain('已回退到回合 2 之前')
  expect(store.state.busy).toBeUndefined()
  expect(store.state.sessions['p-cart']?.some((s) => s.meta.id === fork?.summary.meta.id)).toBe(
    true,
  )

  // The first session is still there; its log only grew by the restore the rewind did.
  await store.openSession('s-format')
  const after = store.current()?.state.log ?? []
  expect(after.slice(0, before?.length)).toEqual(before)
  expect(after.slice(before?.length).map((e) => e.type)).toEqual(['restore', 'message'])
  expect(view(store).turns).toHaveLength(2)
})

test('a confirmed fork keeps the conversation before the turn and touches no file', async () => {
  const { store, control } = await openMultiTurn()
  const before = structuredClone(store.current()?.state.log)
  const cut = view(store).turns[1]?.forkSeq
  store.askRewind(2)
  await store.confirmRewind(false)

  expect(control.calls.find((c) => c.method === 'session/fork')?.params).toEqual({ uptoSeq: cut })
  expect(store.state.toast).toContain('文件保持现状')
  expect(view(store).turns).toHaveLength(1)
  await store.openSession('s-format')
  expect(store.current()?.state.log).toEqual(before)
})

test('a turn after one without a checkpoint cannot restore files, only fork', async () => {
  const { store, control } = await openMultiTurn()
  const live = store.current()
  if (!live) throw new Error('no session')
  // A third turn the harness could take no checkpoint for.
  store['dispatch']('s-format', {
    type: 'appended',
    events: [
      {
        seq: (live.state.log.at(-1)?.seq ?? 0) + 1,
        ts: new Date(T0).toISOString(),
        type: 'message',
        message: { role: 'user', content: '再来一次' },
      },
    ],
  })
  expect(view(store).turns.map((t) => t.restorable)).toEqual([false, false, false])
  store.askRewind(2)
  expect(store.state.rewindConfirm).toMatchObject({ turn: 2, restorable: false })
  await store.confirmRewind(true)
  expect(control.calls.filter((c) => c.method === 'session/fork')).toHaveLength(0)
})

test('a refused rewind is reported in the session and nothing is opened', async () => {
  const { store } = await openMultiTurn()
  store['api'].request = (async () => {
    throw new Error('The files cannot be put back: disk full.')
  }) as (typeof store)['api']['request']
  store.askRewind(1)
  await store.confirmRewind(true)
  expect(store.current()?.summary.meta.id).toBe('s-format')
  expect(store.state.busy).toBeUndefined()
  expect(store.current()?.state.error).toContain('回退失败：The files cannot be put back')
})

async function openWindows(options: Partial<Parameters<typeof createFake>[0]> = {}) {
  const fake = createFake({
    now: () => T0,
    projects: PROJECTS,
    sessions: seed('approval', T0),
    script: scriptFor,
    pace: 0,
    ...options,
  })
  const store = new Store(fake.api, () => T0)
  await store.init()
  return { store, ...fake }
}

test('WSL 2 is the engine until the notice is accepted; choosing native only shows it', async () => {
  const { store, control } = await openWindows()
  expect(store.state.settings?.sandboxEngine).toBe('wsl2')
  await store.chooseEngine('native')
  expect(store.state.nativeNotice).toBe(true)
  expect(store.state.native?.notice).toContain('capture the screen')
  expect(store.state.settings?.sandboxEngine).toBe('wsl2')
  expect(control.calls.map((c) => c.method)).not.toContain('acknowledgeNativeSandbox')
  expect(control.calls.map((c) => c.method)).not.toContain('setSettings')

  // Declining leaves everything as it was.
  store.set({ nativeNotice: undefined })
  expect(store.state.native?.acknowledged).toBe(false)

  await store.chooseEngine('native')
  await store.acceptNativeNotice()
  expect(store.state.nativeNotice).toBeUndefined()
  expect(store.state.native?.acknowledged).toBe(true)
  expect(store.state.settings?.sandboxEngine).toBe('native')
  expect(control.calls.map((c) => c.method).filter((m) => /Native|setSettings/.test(m))).toEqual([
    'acknowledgeNativeSandbox',
    'setSettings',
  ])
  await store.openSession('s-discount')
  expect(store.current()).toMatchObject({ engine: 'native' })
  expect(store.current()?.state.info.sandbox.native).toMatchObject({ active: true })
})

test('turning native off keeps the acknowledgement; revoking it is its own action', async () => {
  const { store, api, control } = await openWindows({
    settings: { sandboxEngine: 'native' },
    native: { acknowledged: true },
  })
  await store.loadNative()
  await store.chooseEngine('wsl2')
  expect(store.state.settings?.sandboxEngine).toBe('wsl2')
  expect(store.state.toast).toContain('确认仍然保留')
  expect((await api.nativeSandbox()).acknowledged).toBe(true)
  expect(control.calls.map((c) => c.method)).not.toContain('revokeNativeSandbox')

  // Acknowledged before: no notice the second time.
  await store.chooseEngine('native')
  expect(store.state.nativeNotice).toBeUndefined()
  expect(store.state.settings?.sandboxEngine).toBe('native')

  await store.revokeNative()
  expect(store.state.native?.acknowledged).toBe(false)
  expect(store.state.settings?.sandboxEngine).toBe('wsl2')
})

test('native that does not start is reported with its reason and WSL 2 is one choice away', async () => {
  const { store } = await openWindows({
    settings: { sandboxEngine: 'native' },
    native: { acknowledged: true },
    nativeFailure: 'no usable process container',
  })
  await store.openSession('s-discount')
  const sandbox = store.current()?.state.info.sandbox
  expect(sandbox).toMatchObject({
    active: false,
    native: { requested: true, active: false, reason: 'no usable process container' },
  })
  // Nothing switches by itself.
  expect(store.state.settings?.sandboxEngine).toBe('native')
  await store.chooseEngine('wsl2')
  expect(store.state.settings?.sandboxEngine).toBe('wsl2')
})

test('native is not offered where it is unavailable or the main process refuses it', async () => {
  const absent = await openWindows({
    native: { unavailable: '这个版本不带原生 Windows 运行环境。' },
  })
  await absent.store.chooseEngine('native')
  expect(absent.store.state.nativeNotice).toBeUndefined()
  expect(absent.store.state.toast).toContain('不带原生')
  expect(absent.control.calls.map((c) => c.method)).not.toContain('setSettings')

  const refused = await openWindows()
  await refused.store.loadNative()
  refused.api.acknowledgeNativeSandbox = async () => {
    throw new Error('EPERM')
  }
  await refused.store.chooseEngine('native')
  await refused.store.acceptNativeNotice()
  expect(refused.store.state.settings?.sandboxEngine).toBe('wsl2')
  expect(refused.store.state.toast).toContain('EPERM')
})

test('a session is not reopened in the other engine, which keeps its own sessions', async () => {
  const { store, control } = await openWindows({
    settings: { sandboxEngine: 'native' },
    native: { acknowledged: true },
  })
  await store.openSession('s-discount')
  expect(store.current()).toMatchObject({ engine: 'native' })
  await store.chooseEngine('wsl2')
  const connects = control.calls.filter((c) => c.method === 'connect').length

  await store.reconnect()
  expect(store.state.toast).toContain('这个会话属于 原生 MXC')
  expect(control.calls.filter((c) => c.method === 'connect')).toHaveLength(connects)
  expect(store.current()).toMatchObject({ engine: 'native' })

  // Plan mode needs a reconnect too; refused, the session is not left marked as planning.
  await store.setMode('plan')
  expect(store.state.plans['s-discount']).toBeUndefined()
  expect(control.calls.filter((c) => c.method === 'connect')).toHaveLength(connects)
})

test('retrying a failed MCP server reconnects it in place: the session stays open', async () => {
  const { store, control } = await open()
  const mcp = () => store.current()?.state.info.mcp.map((server) => [server.name, server.state])
  expect(mcp()).toEqual([
    ['everything', 'connected'],
    ['remote', 'failed'],
  ])
  const connection = store.current()?.connectionId

  await store.reconnectMcp('remote')
  expect(mcp()).toEqual([
    ['everything', 'connected'],
    ['remote', 'connected'],
  ])
  expect(store.current()?.connectionId).toBe(connection)
  expect(control.calls.filter((call) => call.method === 'mcp/reconnect')).toEqual([
    { method: 'mcp/reconnect', params: { server: 'remote' } },
  ])
})

test('background commands show as they start, and the user can stop one', async () => {
  const { store, control } = await open()
  const jobs = () => store.current()?.state.info.background.map((job) => [job.id, job.state])
  expect(jobs()).toEqual([])
  const connection = store.current()?.connectionId ?? ''

  const id = control.startBackground(connection, 'npm run dev')
  expect(jobs()).toEqual([[id, 'running']])

  await store.stopBackground(id)
  expect(jobs()).toEqual([[id, 'stopped']])
  expect(store.current()?.state.info.background[0]?.stoppedBy).toBe('user')
  expect(store.current()?.connectionId).toBe(connection)

  await store.stopBackground(id)
  expect(store.state.toast).toContain('已经结束')
  expect(control.calls.filter((call) => call.method === 'background/stop')).toHaveLength(2)
})

test('a question of the model waits for the user; the answer is in the log and the row', async () => {
  const { store } = await open()
  const turn = store.send('有不确定的就问我')
  await until(() => view(store).question !== undefined)
  const asked = view(store).question
  expect(asked).toMatchObject({
    question: '折扣要按哪种方式取整？',
    options: ['四舍五入到分', '向下取整到分'],
  })
  expect(view(store).approval).toBeUndefined()
  expect(view(store).running).toBe(true)

  await store.answerQuestion(asked?.requestId ?? -1, '向下取整到分')
  await turn
  expect(view(store).question).toBeUndefined()
  expect(rows(store)).toMatchObject([
    { label: '提问', code: '折扣要按哪种方式取整？', state: 'done' },
  ])
  const live = store.current()
  expect(
    live?.state.log.some(
      (event) =>
        event.type === 'message' &&
        event.message.role === 'tool' &&
        event.message.content === 'The user answered: 向下取整到分',
    ),
  ).toBe(true)
})

test('a declined question ends as a failed call, and stopping the turn takes the card away', async () => {
  const { store } = await open()
  const turn = store.send('有不确定的就问我')
  await until(() => view(store).question !== undefined)
  await store.answerQuestion(view(store).question?.requestId ?? -1, undefined)
  await turn
  expect(rows(store)).toMatchObject([{ label: '提问', state: 'error' }])

  const again = store.send('有不确定的就问我')
  await until(() => view(store).question !== undefined)
  await store.abort()
  await again
  expect(view(store).question).toBeUndefined()
  expect(view(store).running).toBe(false)
})

test('saved prices are read back and price what open sessions already used', async () => {
  let t = T0
  const { api, control } = createFake({
    now: () => t,
    projects: PROJECTS,
    sessions: seed('finished', T0),
    script: scriptFor,
    pace: 0,
    elapse: (ms) => (t += ms),
  })
  const store = new Store(api, () => t)
  await store.init()
  await store.openSession('s-format')
  const before = view(store).usage
  expect(before.currency).toBe('USD')
  expect(before.input).toBeGreaterThan(0)
  // The model the seeded requests were logged with.
  const model = 'gemini-3.8-flash'

  await store.openPricing()
  expect(store.state.pricing).toMatchObject({ pricing: { currency: 'USD' } })
  const pricing = {
    currency: 'CNY',
    inputPerMillion: 0,
    cachedInputPerMillion: 0,
    outputPerMillion: 0,
  }
  expect(await store.savePricing(pricing)).toBe(true)
  expect(control.calls.at(-1)).toEqual({
    method: 'setPricing',
    params: [pricing, { engine: 'wsl2' }],
  })
  // All zero: the price is unknown, so no cost is shown.
  expect(view(store).usage.cost).toBeUndefined()

  // Only a model nobody used has a price: what was used is still of unknown cost, not free.
  expect(
    await store.savePricing({
      ...pricing,
      models: {
        'unused-model': { inputPerMillion: 1, cachedInputPerMillion: 0, outputPerMillion: 1 },
      },
    }),
  ).toBe(true)
  expect(view(store).usage.cost).toBeUndefined()

  const perModel = {
    ...pricing,
    models: {
      [model]: { inputPerMillion: 1_000_000, cachedInputPerMillion: 0, outputPerMillion: 0 },
    },
  }
  expect(await store.savePricing(perModel)).toBe(true)
  const after = view(store).usage
  expect(after.currency).toBe('CNY')
  expect(after.cost).toBeCloseTo(after.input - after.cached)
  expect(store.state.lastInfo[store.current()?.projectId ?? '']?.pricing).toEqual(perModel)
})

test('prices that cannot be saved leave the cost display as it was', async () => {
  let t = T0
  const fake = createFake({
    now: () => t,
    projects: PROJECTS,
    sessions: seed('approval', T0),
    script: scriptFor,
    pace: 0,
    elapse: (ms) => (t += ms),
    pricingFails: '没能保存单价，原来的配置没有改动。',
  })
  const store = new Store(fake.api, () => t)
  await store.init()
  await store.openSession('s-discount')
  const before = view(store).usage.cost
  await store.openPricing()
  const ok = await store.savePricing({
    currency: 'CNY',
    inputPerMillion: 9,
    cachedInputPerMillion: 9,
    outputPerMillion: 9,
  })
  expect(ok).toBe(false)
  expect(store.state.toast).toContain('原来的配置没有改动')
  expect(view(store).usage.cost).toBe(before)
})

test('prices of another WSL distribution do not price the sessions of this one', async () => {
  let t = T0
  const fake = createFake({
    now: () => t,
    projects: PROJECTS,
    sessions: seed('approval', T0),
    script: scriptFor,
    pace: 0,
    elapse: (ms) => (t += ms),
    pricingDistro: 'Debian',
  })
  const store = new Store(fake.api, () => t)
  await store.init()
  await store.openSession('s-discount')
  const before = view(store).usage
  await store.openPricing()
  const pricing = {
    currency: 'CNY',
    inputPerMillion: 9,
    cachedInputPerMillion: 9,
    outputPerMillion: 9,
  }
  expect(await store.savePricing(pricing)).toBe(true)
  expect(fake.control.calls.at(-1)).toEqual({
    method: 'setPricing',
    params: [pricing, { engine: 'wsl2', distro: 'Debian' }],
  })
  expect(view(store).usage).toEqual(before)
})
