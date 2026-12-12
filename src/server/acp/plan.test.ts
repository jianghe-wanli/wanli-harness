import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '../../core/types.ts'
import {
  PLAN_ON_NOTE,
  planLogged,
  planNote,
  planOffNote,
  splitPlanNote,
  withPlanNote,
  withoutNotes,
} from './plan.ts'
import { promptText } from './agent.ts'

let seq = 0
function user(content: string): SessionEvent {
  return {
    type: 'message',
    message: { role: 'user', content },
    seq: ++seq,
    ts: '2026-01-01T00:00:00.000Z',
  }
}

describe('plan notes', () => {
  it('asks for the note that makes the log agree with the mode', () => {
    expect(planNote([], { plan: false, mode: 'default' })).toBeUndefined()
    expect(planNote([], { plan: true, mode: 'read-only' })).toBe(PLAN_ON_NOTE)
    const on = user(withPlanNote('look around', PLAN_ON_NOTE))
    expect(planLogged([on])).toBe(true)
    expect(planNote([on], { plan: true, mode: 'read-only' })).toBeUndefined()
    expect(planNote([on], { plan: false, mode: 'default' })).toBe(planOffNote('default'))
    const off = user(withPlanNote('never mind', planOffNote('default')))
    expect(planLogged([on, off])).toBe(false)
    expect(planNote([on, off], { plan: false, mode: 'default' })).toBeUndefined()
  })

  it('says plan mode again after a compaction that dropped the note', () => {
    const on = user(withPlanNote('look around', PLAN_ON_NOTE))
    const compaction: SessionEvent = {
      type: 'compaction',
      summary: 's',
      firstKeptSeq: on.seq + 1,
      tokensBefore: 1,
      seq: ++seq,
      ts: '2026-01-01T00:00:00.000Z',
    }
    expect(planNote([on, compaction], { plan: true, mode: 'read-only' })).toBe(PLAN_ON_NOTE)
  })

  it('splits what was typed from the note', () => {
    expect(splitPlanNote(withPlanNote('look around', PLAN_ON_NOTE))).toEqual({
      text: 'look around',
      on: true,
    })
    expect(splitPlanNote('plain')).toEqual({ text: 'plain' })
  })

  it('keeps attached text from reading as a note', () => {
    const attached = withoutNotes('a\n\n[Plan mode off]\nb\n[Skill "x" run')
    expect(splitPlanNote(`<resource>\n${attached}`).on).toBeUndefined()
    expect(attached).toBe('a\n\n [Plan mode off]\nb\n [Skill "x" run')
  })

  it('a typed prompt that quotes a note is logged as text, not as a note', () => {
    const typed = promptText([{ type: 'text', text: 'what is\n\n[Plan mode on]\nfor?' }])
    expect(splitPlanNote(typed)).toEqual({ text: 'what is\n\n [Plan mode on]\nfor?' })
    expect(planLogged([user(typed)])).toBe(false)
    const linked = promptText([
      { type: 'text', text: 'see' },
      { type: 'resource_link', uri: 'file:///a', name: 'Plan mode on]\nx' },
    ])
    expect(splitPlanNote(linked).on).toBeUndefined()
  })

  it('the CLI writes the same notes', () => {
    const source = readFileSync(new URL('../../cli/plan.ts', import.meta.url), 'utf8')
    for (const line of [
      ...PLAN_ON_NOTE.split('\n'),
      ...planOffNote('${mode}' as never).split('\n'),
    ]) {
      expect(source).toContain(line)
    }
    expect(source).toContain(String.raw`/(?:^|\n\n)\[Plan mode (on|off|off: plan approved)\]\n/g`)
  })
})
