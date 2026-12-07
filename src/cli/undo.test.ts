import { describe, expect, it } from 'vitest'
import { HarnessError } from '../core/errors.ts'
import type { Session } from '../core/types.ts'
import { HELP_TEXT } from './args.ts'
import { call, cli } from './testkit.test.ts'

/** Takes a turn back the way `App.undo` does, as far as the log goes. */
function restoring(files: string[]) {
  return async (session: Session) => {
    const checkpoint = session
      .events()
      .findLast((event) => event.type === 'checkpoint' && event.turnStart === true)
    await session.append({ type: 'restore', checkpointSeq: checkpoint?.seq ?? 1, files })
    return { files }
  }
}

describe('/undo', () => {
  it('undoes the last turn of the current session and lists the restored files', async () => {
    const t = cli({ steps: [{ text: 'edited' }], undo: restoring(['src/a.ts', 'docs/b.md']) })
    expect(await t.run([], 'edit things\n/undo\n/exit\n')).toBe(0)

    expect(t.world.undoCalls).toEqual([t.world.store.sessions[0]])
    const out = t.out()
    expect(out).toContain('Undid the last turn: 2 files put back.')
    expect(out).toContain('\n  src/a.ts\n')
    expect(out).toContain('\n  docs/b.md\n')
    expect(out).toContain('the conversation is unchanged')
  })

  it('cuts a long list short and gives the total', async () => {
    const files = Array.from({ length: 25 }, (_, index) => `file-${index + 1}.txt`)
    const t = cli({ steps: [{ text: 'edited' }], undo: restoring(files) })
    expect(await t.run([], 'edit\n/undo\n/exit\n')).toBe(0)

    const out = t.out()
    expect(out).toContain('25 files put back')
    expect(out).toContain('  file-20.txt\n')
    expect(out).not.toContain('file-21.txt')
    expect(out).toContain('… and 5 more (25 in total)')
  })

  it('says so when the turn changed no file', async () => {
    const t = cli({ steps: [{ text: 'just talk' }], undo: restoring([]) })
    expect(await t.run([], 'hi\n/undo\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Undid the last turn: no file differed')
  })

  it('explains that there is nothing to undo before the first message', async () => {
    const t = cli()
    expect(await t.run([], '/undo\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Nothing to undo: no session yet.')
    expect(t.world.undoCalls).toHaveLength(0)
  })

  it('explains that no turn is left to take back', async () => {
    const t = cli({ steps: [{ text: 'hi' }] })
    expect(await t.run([], 'hello\n/undo\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Nothing to undo: no turn of this session is left to take back.')
  })

  it('explains that checkpoints are turned off', async () => {
    const t = cli({
      steps: [{ text: 'hi' }],
      config: (config) => {
        config.checkpoints.enabled = false
      },
    })
    expect(await t.run([], 'hello\n/undo\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Nothing to undo: checkpoints are turned off')
  })

  it('reports a failed restore and keeps the session going', async () => {
    const t = cli({
      steps: [{ text: 'one' }, { text: 'two' }],
      undo: async () => {
        throw new HarnessError('checkpoint_failed', 'the checkpoint store is gone')
      },
    })
    expect(await t.run([], 'first\n/undo\nsecond\n/exit\n')).toBe(0)
    expect(t.out()).toContain('error: the checkpoint store is gone')
    expect(t.out()).toContain('two')
  })

  it('shows restored paths without their control characters', async () => {
    const t = cli({ steps: [{ text: 'x' }], undo: restoring(['evil\u001b[2J\nUndid nothing.txt']) })
    expect(await t.run([], 'go\n/undo\n/exit\n')).toBe(0)
    expect(t.out()).not.toContain('\u001b')
    expect(t.out()).toContain('  evil[2J Undid nothing.txt\n')
  })

  it('is not run while a turn is waiting for an approval', async () => {
    const t = cli({
      steps: [
        { toolCalls: [call('c1', 'write', { path: '/work/a.txt', content: 'x' })] },
        { text: 'ok' },
      ],
      decide: () => 'ask',
      undo: restoring(['a.txt']),
    })
    expect(await t.run([], 'write it\n/undo\nn\n/exit\n')).toBe(0)
    expect(t.world.undoCalls).toHaveLength(0)
    expect(t.out()).toContain('Please answer y, s, p, n or f.')
    expect(t.world.executed).toEqual([])
  })

  it('is listed in /help and in --help', async () => {
    const t = cli()
    expect(await t.run([], '/help\n/exit\n')).toBe(0)
    expect(t.out()).toMatch(/\/undo\s+take back the file changes/)
    expect(t.out()).toMatch(/\/mcp\s+MCP servers/)
    expect(HELP_TEXT).toContain('/undo')
    expect(HELP_TEXT).toContain('/mcp')
  })
})
