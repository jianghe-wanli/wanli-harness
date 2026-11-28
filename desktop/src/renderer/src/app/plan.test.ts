import { expect, test } from 'vitest'
import type { SessionEvent } from '../../../../../src/core/types.ts'
import { createFake } from '../preview/fake.ts'
import { PROJECTS, scriptFor, seed, type ScenarioName } from '../preview/scenarios.ts'
import { PLAN_ON_NOTE, planLogged, planOffNote } from '../state/plan.ts'
import { Store } from './store.ts'

const T0 = Date.parse('2026-11-23T04:51:00Z')

async function boot(scenario: ScenarioName = 'approval') {
  let t = T0
  const now = (): number => t
  const fake = createFake({
    now,
    projects: PROJECTS,
    sessions: seed(scenario, T0),
    script: scriptFor,
    pace: 0,
    elapse: (ms) => (t += ms),
  })
  const store = new Store(fake.api, now)
  await store.init()
  return { store, ...fake }
}

const live = (store: Store) => {
  const current = store.current()
  if (!current) throw new Error('no session is open')
  return current
}
const users = (events: SessionEvent[]): string[] =>
  events.flatMap((e) =>
    e.type === 'message' && e.message.role === 'user' ? [e.message.content] : [],
  )
const connects = (calls: { method: string; params: unknown }[]) =>
  calls.filter((c) => c.method === 'connect').map((c) => (c.params as { mode?: string }).mode)

async function until(test: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !test(); i++) await new Promise((r) => setTimeout(r, 0))
  if (!test()) throw new Error('condition never became true')
}

test('plan mode reconnects the session read-only and logs the instruction with the next message', async () => {
  const { store, control } = await boot()
  await store.openSession('s-format')
  expect(store.dockMode()).toBe('default')

  await store.setMode('plan')
  expect(store.dockMode()).toBe('plan')
  expect(live(store).state.info.permissionMode).toBe('read-only')
  expect(store.planBack()).toBe('default')
  expect(store.planReady()).toBe(false)

  await store.send('修一下折扣')
  const state = live(store).state
  // The demo turn tries a command, an edit and an MCP call: the engine refuses all three, nothing asks.
  expect(state.view.approval).toBeUndefined()
  const denied = state.log.filter((e) => e.type === 'permission' && e.verdict.decision === 'deny')
  expect(denied.map((e) => e.type === 'permission' && e.request.kind)).toEqual([
    'exec',
    'write',
    'mcp',
  ])
  expect(users(state.log).at(-1)).toBe(`修一下折扣\n\n${PLAN_ON_NOTE}`)
  expect(control.calls.findLast((c) => c.method === 'turn/run')?.params).toEqual({
    input: `修一下折扣\n\n${PLAN_ON_NOTE}`,
  })
  // The person sees what they typed, and that the mode changed.
  const turn = state.view.turns.at(-1)
  expect(turn?.user).toBe('修一下折扣')
  expect(turn?.plan).toBe('on')
  expect(store.planReady()).toBe(true)

  await store.send('再短一点')
  expect(users(live(store).state.log).at(-1)).toBe('再短一点')
})

test('approving the plan goes back to the mode before plan mode and tells the model', async () => {
  const { store, control } = await boot('plan')
  await store.openSession('s-format', 'accept-edits')
  await store.setMode('plan')
  await store.send('修一下折扣')
  expect(store.planBack()).toBe('accept-edits')

  const approved = store.approvePlan()
  await until(() => store.current()?.state.running === true)
  expect(store.dockMode()).toBe('accept-edits')
  expect(live(store).state.info.permissionMode).toBe('accept-edits')
  expect(store.planBack()).toBeUndefined()
  expect(control.calls.findLast((c) => c.method === 'turn/run')?.params).toEqual({
    input: planOffNote('accept-edits', true),
  })
  const turn = live(store).state.view.turns.at(-1)
  expect(turn?.user).toBe('')
  expect(turn?.plan).toBe('approved')
  await store.abort()
  await approved
  expect(connects(control.calls)).toEqual(['accept-edits', 'read-only', 'accept-edits'])
})

test('there is nothing to approve before the model has answered', async () => {
  const { store, control } = await boot()
  await store.openSession('s-format')
  await store.setMode('plan')
  await store.approvePlan()
  expect(store.state.toast).toBe('还没有可以批准的计划')
  expect(store.dockMode()).toBe('plan')
  expect(control.calls.some((c) => c.method === 'turn/run')).toBe(false)
})

test('leaving plan mode without approval restores the mode, and the next message says so', async () => {
  const { store } = await boot()
  await store.openSession('s-format')
  await store.setMode('plan')
  await store.send('修一下折扣')
  await store.setMode('yolo')
  expect(store.dockMode()).toBe('yolo')
  expect(store.planBack()).toBeUndefined()

  const turn = store.send('算了')
  await until(() => store.current()?.state.running === true)
  expect(live(store).state.view.turns.at(-1)).toMatchObject({ user: '算了', plan: 'off' })
  await store.abort()
  await turn
  expect(users(live(store).state.log).at(-1)).toBe(`算了\n\n${planOffNote('yolo', false)}`)
})

test('leaving plan mode entered from read-only stays read-only', async () => {
  const { store } = await boot()
  await store.openSession('s-format', 'read-only')
  await store.setMode('plan')
  await store.send('修一下折扣')
  // Approving would go to default, since nothing can be carried out read-only; leaving must not.
  expect(store.planBack()).toBe('default')
  await store.leavePlan()
  expect(store.dockMode()).toBe('read-only')
  expect(live(store).state.info.permissionMode).toBe('read-only')
})

test('a session whose log says plan mode opens read-only with the plan ready to approve', async () => {
  const { store, control } = await boot('plan')
  await store.openSession('s-plan')
  expect(connects(control.calls)).toEqual([undefined, 'read-only'])
  expect(control.connections()).toHaveLength(1)
  expect(store.dockMode()).toBe('plan')
  expect(live(store).state.info.permissionMode).toBe('read-only')
  expect(store.planReady()).toBe(true)
  expect(store.planBack()).toBe('default')
  expect(live(store).state.view.turns[0]).toMatchObject({
    user: '给 format.js 加一个 percent()，保留一位小数。',
    plan: 'on',
  })

  // Coming back to it later does not lose the mode.
  await store.openSession('s-format')
  await store.openSession('s-plan')
  expect(live(store).state.info.permissionMode).toBe('read-only')
  expect(store.dockMode()).toBe('plan')
})

test('a new session started in plan mode is read-only from its first message', async () => {
  const { store, control } = await boot()
  store.goHome('p-cart')
  await store.setMode('accept-edits')
  await store.setMode('plan')
  expect(store.dockMode()).toBe('plan')

  await store.send('修一下折扣')
  expect(connects(control.calls)).toEqual(['read-only'])
  expect(store.dockMode()).toBe('plan')
  expect(store.planBack()).toBe('accept-edits')
  expect(users(live(store).state.log)[0]).toBe(`修一下折扣\n\n${PLAN_ON_NOTE}`)
})

test('Shift+Tab walks plan, read-only, default, accept-edits, yolo', async () => {
  const { store } = await boot()
  store.goHome('p-cart')
  const seen: string[] = []
  for (let i = 0; i < 5; i++) {
    store.cycleMode()
    seen.push(store.dockMode())
  }
  expect(seen).toEqual(['accept-edits', 'yolo', 'plan', 'read-only', 'default'])
})

test('/plan and /go do what the selector and the approve button do', async () => {
  const { store } = await boot('plan')
  await store.openSession('s-format')
  await store.send('/plan')
  expect(store.dockMode()).toBe('plan')
  await store.send('修一下折扣')
  const go = store.send('/go')
  await until(() => store.current()?.state.running === true)
  expect(store.dockMode()).toBe('default')
  await store.abort()
  await go
})

test('a fork that is still planning is approved into the mode its source came from', async () => {
  const { store } = await boot()
  await store.openSession('s-format', 'accept-edits')
  await store.setMode('plan')
  await store.send('修一下折扣')
  await store.send('再短一点')
  const source = live(store).summary.meta.id
  const last = live(store).state.view.turns.at(-1)
  store.askRewind(last?.index ?? 0)
  await store.confirmRewind(false)

  expect(live(store).summary.meta.id).not.toBe(source)
  expect(store.dockMode()).toBe('plan')
  expect(live(store).state.info.permissionMode).toBe('read-only')
  expect(store.planBack()).toBe('accept-edits')
})

test('a fork cut before the first planning turn is still planning', async () => {
  const { store, control } = await boot()
  await store.openSession('s-format', 'accept-edits')
  await store.setMode('plan')
  await store.send('修一下折扣')
  const source = live(store).summary.meta.id
  const first = live(store).state.view.turns.find((turn) => turn.plan === 'on')
  store.askRewind(first?.index ?? 0)
  await store.confirmRewind(false)

  expect(live(store).summary.meta.id).not.toBe(source)
  expect(planLogged(live(store).state.log)).toBe(false)
  expect(store.dockMode()).toBe('plan')
  expect(live(store).state.info.permissionMode).toBe('read-only')
  expect(store.planBack()).toBe('accept-edits')
  await store.send('修一下折扣')
  expect(control.calls.findLast((c) => c.method === 'turn/run')?.params).toEqual({
    input: `修一下折扣\n\n${PLAN_ON_NOTE}`,
  })
})
