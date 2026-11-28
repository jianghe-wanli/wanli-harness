import { describe, expect, it } from 'vitest'
import type { Session } from '../core/types.ts'
import { undoTarget } from '../core/undo.ts'
import { HELP_TEXT } from './args.ts'
import { cli, type Cli } from './testkit.test.ts'

/** Records a checkpoint before each turn, as the loop does with a checkpointer. */
const checkpointing = async (session: Session): Promise<void> => {
  await session.append({
    type: 'checkpoint',
    id: `c${session.events().length}`,
    turnStart: true,
    beforeTools: false,
  })
}

/** Takes the latest turn back the way `App.undo` does, as far as the log goes. */
const restoring = async (session: Session) => {
  const target = undoTarget(session.events())
  if (target === undefined) return undefined
  const files = [`changed-after-${target.seq}.txt`, 'shared.txt']
  await session.append({ type: 'restore', checkpointSeq: target.seq, files })
  await session.append({ type: 'message', message: { role: 'user', content: 'Files restored.' } })
  return { files }
}

const three = [{ text: 'one' }, { text: 'two' }, { text: 'three' }]
const userInputs = (session: Session | undefined): string[] =>
  (session?.messages() ?? [])
    .filter((message) => message.role === 'user')
    .map((message) => message.content)
const snapshot = (t: Cli): string => JSON.stringify(t.world.store.sessions[0]?.events())

describe('/fork', () => {
  it('continues in a copy of the whole session and leaves the first one as it was', async () => {
    const t = cli({ steps: [...three, { text: 'four' }] })
    const run = t.start()
    t.type('first\nsecond\n')
    await t.waitForOut('step(s)', 2)
    const before = snapshot(t)
    t.stdin.end('/fork\nthird\n/exit\n')
    expect(await run).toBe(0)

    const [source, fork] = t.world.store.sessions
    expect(snapshot(t)).toBe(before)
    expect(fork?.meta.parentId).toBe(source?.meta.id)
    expect(userInputs(fork)).toEqual(['first', 'second', 'third'])
    expect(t.world.undoCalls).toEqual([])
    expect(t.out()).toContain(`forked from ${source?.meta.id}`)
    expect(t.out()).toContain(`/resume ${source?.meta.id} returns to it`)
    expect(t.out()).toContain('Only the conversation was forked')
    // A new App: "always allow this session" answers stay with the session they were given in.
    expect(t.world.apps).toHaveLength(2)
    expect(t.world.apps[0]?.closed).toBe(1)
  })

  it('keeps only what came before the turn it names', async () => {
    const t = cli({ steps: three })
    expect(await t.run([], 'first\nsecond\n/fork 2\nother\n/exit\n')).toBe(0)
    expect(userInputs(t.world.store.sessions[0])).toEqual(['first', 'second'])
    expect(userInputs(t.world.store.sessions[1])).toEqual(['first', 'other'])
    expect(t.out()).toContain('Turn 2 began with: second')
  })

  it('says so when there is no session or no such turn', async () => {
    const t = cli({ steps: three })
    expect(await t.run([], '/fork\nfirst\n/fork 7\n/fork x\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Nothing to fork: no session yet.')
    expect(t.out()).toContain('No turn "7": this session has turns 1 to 1.')
    expect(t.out()).toContain('No turn "x"')
    expect(t.world.store.sessions).toHaveLength(1)
  })
})

describe('/rewind', () => {
  it('lists the turns', async () => {
    const t = cli({ steps: three })
    expect(await t.run([], '/rewind\nfirst\nsecond \x1b[31m\n/rewind\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Nothing to rewind: no session yet.')
    expect(t.out()).toContain('  1. first\n')
    expect(t.out()).toMatch(/ {2}2\. second [^\x1b]*\n/)
    expect(t.out()).toContain('/rewind <number>')
  })

  it('undoes every later turn, then continues in a fork cut before the turn', async () => {
    const t = cli({ steps: [...three, { text: 'again' }], onRun: checkpointing, undo: restoring })
    const run = t.start()
    t.type('first\nsecond\nthird\n')
    await t.waitForOut('step(s)', 3)
    const before = t.world.store.sessions[0]?.events().length ?? 0
    const prefix = snapshot(t).slice(0, -1)
    t.stdin.end('/rewind 2\nother\n/exit\n')
    expect(await run).toBe(0)

    const [source, fork] = t.world.store.sessions
    expect(t.world.undoCalls).toEqual([source, source])
    // The first session only grew by what the undos logged.
    expect(snapshot(t).startsWith(prefix)).toBe(true)
    expect(
      source
        ?.events()
        .slice(before)
        .map((event) => event.type),
    ).toEqual(['restore', 'message', 'restore', 'message'])
    expect(userInputs(fork)).toEqual(['first', 'other'])
    expect(fork?.meta.parentId).toBe(source?.meta.id)
    expect(t.out()).toContain('Rewound to before turn 2: 3 files put back.')
    expect(t.out()).toContain('\n  shared.txt\n')
    expect(t.out()).toContain('Turn 2 began with: second')
  })

  it('refuses, changing nothing, when a later turn has no checkpoint, and offers the fork', async () => {
    let turn = 0
    const t = cli({
      steps: three,
      onRun: async (session) => {
        turn += 1
        if (turn !== 3) await checkpointing(session)
      },
      undo: restoring,
    })
    const run = t.start()
    t.type('first\nsecond\nthird\n')
    await t.waitForOut('step(s)', 3)
    const before = snapshot(t)
    t.stdin.end('/rewind 2\n/exit\n')
    expect(await run).toBe(0)
    expect(t.out()).toContain('Not rewound: the files cannot be put back')
    expect(t.out()).toContain('before turn 3')
    expect(t.out()).toContain('/fork 2 goes back in the conversation only')
    expect(t.world.undoCalls).toEqual([])
    expect(t.world.store.sessions).toHaveLength(1)
    expect(snapshot(t)).toBe(before)
  })

  it('refuses when checkpoints are turned off', async () => {
    const t = cli({
      steps: three,
      config: (config) => void (config.checkpoints.enabled = false),
    })
    expect(await t.run([], 'first\n/rewind 1\n/exit\n')).toBe(0)
    expect(t.out()).toContain('checkpoints are turned off')
    expect(t.out()).toContain('/fork 1')
    expect(t.world.store.sessions).toHaveLength(1)
  })

  it('stays in the session when a restore fails part-way', async () => {
    let calls = 0
    const t = cli({
      steps: [...three, { text: 'still here' }],
      onRun: checkpointing,
      undo: async (session) => {
        calls += 1
        if (calls === 2) throw new Error('disk full')
        return restoring(session)
      },
    })
    expect(await t.run([], 'first\nsecond\n/rewind 1\nthird\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Not rewound: the files could not be put back all the way (1 turn')
    expect(t.out()).toContain('error: disk full')
    expect(t.world.store.sessions).toHaveLength(1)
    expect(userInputs(t.world.store.sessions[0]).at(-1)).toBe('third')
  })

  it('is in the help', async () => {
    const t = cli()
    expect(await t.run([], '/help\n/exit\n')).toBe(0)
    expect(t.out()).toContain('/rewind [n]')
    expect(t.out()).toContain('/fork [n]')
    expect(HELP_TEXT).toContain('/rewind [n] /fork [n]')
  })
})
