import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import type { ApprovalAnswer } from '../../../../../src/core/types.ts'
import { Store } from '../app/store.ts'
import { createFake } from '../preview/fake.ts'
import { PROJECTS, scriptFor, seed } from '../preview/scenarios.ts'
import { App } from './App.tsx'
import { StoreContext } from './context.tsx'
import { Conversation } from './Conversation.tsx'
import { RewindConfirmDialog, UndoConfirmDialog } from './Dialogs.tsx'
import { Pane } from './Pane.tsx'

const T0 = Date.parse('2026-11-23T04:51:00Z')

async function setupMultiTurnStore() {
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
  for (let i = 0; i < 2; i++) {
    for (let k = 0; k < 2000 && !store.current()?.state.view.approval; k++) {
      await new Promise((r) => setTimeout(r, 0))
    }
    const ask = store.current()?.state.view.approval
    if (ask) await store.answer(ask.requestId, { decision: 'allow' } satisfies ApprovalAnswer)
  }
  await turn
  return { store, ...fake }
}

const render = (store: Store, node: React.ReactElement): string =>
  renderToStaticMarkup(createElement(StoreContext.Provider, { value: store }, node))

test('Pane, Conversation, UndoConfirmDialog and App render undo triggers and confirmation dialog states', async () => {
  const { store, control } = await setupMultiTurnStore()
  const live = store.current()!
  store.set({ paneTab: 'snapshots' })

  const paneHtml = render(store, createElement(Pane, { live }))
  expect(paneHtml).toContain('回合 2 之前')
  expect(paneHtml).toContain('回合 1 之前')
  expect(paneHtml).toContain('恢复到这里')
  expect(paneHtml).toContain('会依次撤销 2 个回合的文件改动')

  const convHtml = render(store, createElement(Conversation, { live }))
  expect(convHtml).toContain('撤销这一回合的改动')

  const closedAppHtml = render(store, createElement(App))
  expect(closedAppHtml).not.toContain('role="alertdialog"')

  // Single-step trigger preview (turn 2)
  store.askUndo(1)
  const singleHtml = render(
    store,
    createElement(UndoConfirmDialog, { confirm: store.state.undoConfirm! }),
  )
  expect(singleHtml).toContain('会撤销最近 <b>1</b> 个回合对文件做的改动')
  expect(singleHtml).toContain('回合 2 之前')
  expect(singleHtml).toContain('回退 1 个回合')
  store.cancelUndo()
  expect(control.calls.filter((c) => c.method === 'session/undo')).toHaveLength(0)

  // Multi-step timeline trigger preview (turn 1, 2 steps)
  const oldest = live.state.view.snapshots[1]!
  store.askUndo(oldest.steps, oldest)
  const multiHtml = render(store, createElement(App))
  expect(multiHtml).toContain('role="alertdialog"')
  expect(multiHtml).toContain('确认恢复工作区文件')
  expect(multiHtml).toContain('会撤销最近 <b>2</b> 个回合对文件做的改动')
  expect(multiHtml).toContain('回合 1 之前')
  expect(multiHtml).toContain('回退 2 个回合')
  expect(multiHtml).toContain('恢复只还原工作区文件，不回退对话记录')
  expect(multiHtml).toContain('class="btn g"')
  expect(multiHtml).toContain('取消')
  expect(multiHtml).toContain('class="btn p"')
  expect(multiHtml).toContain('确认恢复')

  store.cancelUndo()
  expect(render(store, createElement(App))).not.toContain('role="alertdialog"')
  expect(control.calls.filter((c) => c.method === 'session/undo')).toHaveLength(0)
})

test('Conversation offers going back from every logged turn, and the dialog explains both ways', async () => {
  const { store, control } = await setupMultiTurnStore()
  const live = store.current()!

  const convHtml = render(store, createElement(Conversation, { live }))
  expect(convHtml).toContain('aria-label="回到回合 1 之前"')
  expect(convHtml).toContain('aria-label="回到回合 2 之前"')

  store.askRewind(1)
  const html = render(store, createElement(App))
  expect(html).toContain('role="alertdialog"')
  expect(html).toContain('回到回合 1 之前')
  expect(html).toContain('不带上之后 2 个回合')
  expect(html).toContain('回退：恢复文件并回到这里')
  expect(html).toContain('先撤销之后 2 个回合的文件改动')
  expect(html).toContain('分叉：只回到这里的对话')
  expect(html).toContain('原会话的记录不会被截断或改写')
  expect(html).toContain('确认回退')
  store.cancelRewind()
  expect(render(store, createElement(App))).not.toContain('role="alertdialog"')

  // Without a checkpoint for every later turn the restore is not offered: fork only.
  store.askRewind(2)
  const forkOnly = render(
    store,
    createElement(RewindConfirmDialog, {
      confirm: { ...store.state.rewindConfirm!, restorable: false },
    }),
  )
  expect(forkOnly).toContain('文件无法完整恢复')
  expect(forkOnly).toMatch(/<input[^>]*disabled=""[^>]*>/)
  expect(forkOnly).toContain('确认分叉')
  expect(control.calls.filter((c) => c.method === 'session/fork')).toHaveLength(0)
})
