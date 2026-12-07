import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '../core/types.ts'
import { HELP_TEXT } from './args.ts'
import {
  PLAN_ON_NOTE,
  planLogged,
  planNote,
  planOffNote,
  planProposed,
  splitPlanNote,
  withPlanNote,
} from './plan.ts'
import { TODO_NOTE_HEAD } from '../app.ts'
import { call, cli, type Cli } from './testkit.test.ts'

function userMessages(t: Cli, index = 0): string[] {
  const session = t.world.store.sessions[index]
  if (session === undefined) throw new Error('no session')
  return session
    .events()
    .flatMap((event) =>
      event.type === 'message' && event.message.role === 'user' ? [event.message.content] : [],
    )
}

const modes = (t: Cli): string[] => t.world.apps.map((app) => app.config.permissions.mode)
const sandboxes = (t: Cli): string[] => t.world.apps.map((app) => app.config.sandbox.mode)

describe('/plan', () => {
  it('switches the session to read-only and logs the instruction with the next message', async () => {
    const t = cli({ steps: [{ text: 'The plan: change a.ts.' }] })
    expect(await t.run([], '/plan\nadd a flag\n/status\n/exit\n')).toBe(0)

    expect(modes(t)).toEqual(['default', 'read-only'])
    // The bash sandbox goes read-only with the mode, through the same config overrides.
    expect(sandboxes(t)).toEqual(['workspace-write', 'read-only'])
    expect(t.world.apps[0]?.closed).toBe(1)
    expect(userMessages(t)).toEqual([`add a flag\n\n${PLAN_ON_NOTE}`])
    // What the model was sent is what the log holds.
    expect(JSON.stringify(t.world.llm.requests[0]?.messages)).toContain('[Plan mode on]')
    expect(t.out()).toContain('plan mode on: read-only')
    expect(t.out()).toContain('mode     read-only (plan mode; /go switches to default)')
  })

  it('takes the task on the same line and says the instruction only once', async () => {
    const t = cli({ steps: [{ text: 'plan v1' }, { text: 'plan v2' }] })
    expect(await t.run([], '/plan add a flag\nmake it shorter\n/exit\n')).toBe(0)

    expect(userMessages(t)).toEqual([`add a flag\n\n${PLAN_ON_NOTE}`, 'make it shorter'])
    expect(modes(t)).toEqual(['default', 'read-only'])
  })

  it('keeps one session across the mode changes', async () => {
    const t = cli({ steps: [{ text: 'before' }, { text: 'the plan' }, { text: 'done' }] })
    expect(await t.run([], 'hello\n/plan look around\n/go\n/exit\n')).toBe(0)
    expect(t.world.store.sessions).toHaveLength(1)
    expect(userMessages(t)).toHaveLength(3)
  })

  it('/go returns to the mode before /plan and tells the model the plan is approved', async () => {
    const t = cli({
      steps: [
        { text: 'The plan: write a.ts.' },
        { toolCalls: [call('c1', 'write', { path: 'a.ts', content: 'x' })] },
        { text: 'done' },
      ],
    })
    expect(await t.run(['--mode', 'accept-edits'], '/plan add a flag\n/go\n/status\n/exit\n')).toBe(
      0,
    )

    expect(modes(t)).toEqual(['accept-edits', 'read-only', 'accept-edits'])
    expect(userMessages(t)[1]).toBe(planOffNote('accept-edits', true))
    expect(t.world.executed).toEqual(['write a.ts'])
    expect(t.out()).toContain('plan approved: permission mode is "accept-edits"')
    expect(t.out()).toContain('mode     accept-edits\n')
  })

  it('/go passes a note along with the approval', async () => {
    const t = cli({ steps: [{ text: 'the plan' }, { text: 'done' }] })
    expect(await t.run([], '/plan add a flag\n/go skip step 2\n/exit\n')).toBe(0)
    expect(userMessages(t)[1]).toBe(`skip step 2\n\n${planOffNote('default', true)}`)
  })

  it('/go from a session started read-only switches to default', async () => {
    const t = cli({ steps: [{ text: 'the plan' }, { text: 'done' }] })
    expect(await t.run(['--mode', 'read-only'], '/plan add a flag\n/go\n/exit\n')).toBe(0)
    expect(modes(t)).toEqual(['read-only', 'default'])
    expect(userMessages(t)[1]).toBe(planOffNote('default', true))
  })

  it('a fork cut before the plan was approved is planning again', async () => {
    const t = cli({ steps: [{ text: 'The plan: write a.ts.' }, { text: 'done' }, { text: 'v2' }] })
    expect(await t.run([], '/plan add a flag\n/go\n/fork 2\n/status\nshorter\n/exit\n')).toBe(0)

    expect(modes(t)).toEqual(['default', 'read-only', 'default', 'default', 'read-only'])
    expect(t.out()).toContain('(plan mode; /go switches to default)')
    // The copy already holds the instruction, so it is not said again.
    expect(userMessages(t, 1)).toEqual([`add a flag\n\n${PLAN_ON_NOTE}`, 'shorter'])
  })

  it('/go refuses when there is no plan to approve', async () => {
    const t = cli({ steps: [] })
    expect(await t.run([], '/go\n/plan\n/go\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Not in plan mode.')
    expect(t.out()).toContain('Nothing to approve yet')
    expect(modes(t)).toEqual(['default', 'read-only'])
    expect(t.world.llm.requests).toHaveLength(0)
  })

  it('/plan off leaves plan mode without approving, and the next message says so', async () => {
    const t = cli({ steps: [{ text: 'the plan' }, { text: 'ok' }] })
    expect(await t.run([], '/plan add a flag\n/plan off\nnever mind\n/plan off\n/exit\n')).toBe(0)

    expect(modes(t)).toEqual(['default', 'read-only', 'default'])
    expect(userMessages(t)[1]).toBe(`never mind\n\n${planOffNote('default', false)}`)
    expect(t.out()).toContain('plan mode off: permission mode is "default" again')
    expect(t.out()).toContain('Not in plan mode.')
  })

  it('logs nothing when plan mode is left before any message', async () => {
    const t = cli({ steps: [{ text: 'hi' }] })
    expect(await t.run([], '/plan\n/plan off\nhello\n/exit\n')).toBe(0)
    expect(userMessages(t)).toEqual(['hello'])
  })

  it('a resumed session that was left in plan mode is read-only again', async () => {
    const t = cli({ steps: [{ text: 'the plan' }, { text: 'done' }] })
    expect(await t.run([], '/plan add a flag\n/new\n/plan off\n/resume 1\n/go\n/exit\n')).toBe(0)

    expect(t.out()).toContain('this session is in plan mode (read-only)')
    expect(t.world.apps.at(-2)?.config.permissions.mode).toBe('read-only')
    // Every App the mode changes replaced was closed, so no MCP server is left running.
    expect(t.world.apps.map((app) => app.closed)).toEqual(t.world.apps.map(() => 1))
    expect(t.world.apps.at(-1)?.config.permissions.mode).toBe('default')
    expect(userMessages(t)).toEqual([`add a flag\n\n${PLAN_ON_NOTE}`, planOffNote('default', true)])
  })

  it('is listed in the help', async () => {
    const t = cli()
    expect(await t.run([], '/help\n/exit\n')).toBe(0)
    expect(t.out()).toContain('/plan [task]')
    expect(t.out()).toContain('/go [note]')
    expect(HELP_TEXT).toContain('/plan [task] /go')
  })
})

describe('plan notes', () => {
  let seq = 0
  const user = (content: string): SessionEvent => ({
    type: 'message',
    message: { role: 'user', content },
    seq: ++seq,
    ts: '2026-01-01T00:00:00.000Z',
  })
  const assistant = (content: string): SessionEvent => ({
    type: 'message',
    message: { role: 'assistant', content },
    seq: ++seq,
    ts: '2026-01-01T00:00:00.000Z',
  })

  it('reads the mode of a session from its log', () => {
    const on = user(withPlanNote('task', PLAN_ON_NOTE))
    expect(planLogged([])).toBe(false)
    expect(planLogged([on])).toBe(true)
    expect(planProposed([on])).toBe(false)
    expect(planProposed([on, assistant('the plan')])).toBe(true)
    // The todo list repeated after a compaction does not stand between the user and the plan.
    const compaction: SessionEvent = {
      type: 'compaction',
      summary: 's',
      firstKeptSeq: seq + 1,
      tokensBefore: 1,
      seq: ++seq,
      ts: '2026-01-01T00:00:00.000Z',
    }
    const note = user(`${TODO_NOTE_HEAD} ...\n[ ] a`)
    expect(planProposed([on, assistant('the plan'), compaction, note])).toBe(true)
    expect(planProposed([on, assistant('the plan'), user(`${TODO_NOTE_HEAD} typed`)])).toBe(false)
    // A turn stopped while the model was still investigating left no plan the user was shown.
    const working: SessionEvent = {
      type: 'message',
      message: {
        role: 'assistant',
        content: 'Let me look.',
        toolCalls: [call('c1', 'read', { path: 'a.ts' })],
      },
      seq: ++seq,
      ts: '2026-01-01T00:00:00.000Z',
    }
    expect(planProposed([on, working])).toBe(false)
    expect(planLogged([on, user(planOffNote('default', true))])).toBe(false)
    expect(planLogged([on, user(withPlanNote('x', planOffNote('yolo', false)))])).toBe(false)
  })

  it('separates what the person typed from the note', () => {
    expect(splitPlanNote(withPlanNote('task', PLAN_ON_NOTE))).toEqual({ text: 'task', mark: 'on' })
    expect(splitPlanNote(planOffNote('default', true))).toEqual({ text: '', mark: 'approved' })
    expect(splitPlanNote(withPlanNote('no', planOffNote('default', false)))).toEqual({
      text: 'no',
      mark: 'off',
    })
    expect(splitPlanNote('talk about [Plan mode on] inline')).toEqual({
      text: 'talk about [Plan mode on] inline',
    })
  })

  it('repeats the instruction after a compaction summarised it away', () => {
    const on = user(withPlanNote('task', PLAN_ON_NOTE))
    const reply = assistant('the plan')
    const state = { plan: true, mode: 'read-only' as const }
    expect(planNote([on, reply], state)).toBeUndefined()
    const compaction: SessionEvent = {
      type: 'compaction',
      summary: 's',
      firstKeptSeq: reply.seq,
      tokensBefore: 1,
      seq: ++seq,
      ts: '2026-01-01T00:00:00.000Z',
    }
    expect(planNote([on, reply, compaction], state)).toBe(PLAN_ON_NOTE)
  })

  it('the desktop app writes the same notes', () => {
    const source = readFileSync(
      new URL('../../desktop/src/renderer/src/state/plan.ts', import.meta.url),
      'utf8',
    )
    for (const line of [
      ...PLAN_ON_NOTE.split('\n'),
      ...planOffNote('${mode}' as never, true).split('\n'),
      ...planOffNote('${mode}' as never, false).split('\n'),
    ]) {
      expect(source).toContain(line)
    }
  })
})
