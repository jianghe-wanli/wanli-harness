import { describe, expect, it } from 'vitest'
import { HarnessError } from '../core/errors.ts'
import type { MemorySession } from '../testing/fakes.ts'
import { describeError } from './startup.ts'
import { call, cli, hang, waitFor } from './testkit.test.ts'

function closedSessions(t: ReturnType<typeof cli>): boolean[] {
  return t.world.store.sessions.map((session: MemorySession) => session.closed)
}

function closedApps(t: ReturnType<typeof cli>): number[] {
  return t.world.apps.map((app) => app.closed)
}

describe('closing the session and the app: headless', () => {
  it('closes both after a normal run', async () => {
    const t = cli({ steps: [{ text: 'ok' }] })
    expect(await t.run(['-p', 'hi'])).toBe(0)
    expect(closedSessions(t)).toEqual([true])
    expect(closedApps(t)).toEqual([1])
  })

  it('closes both when the turn fails', async () => {
    const t = cli({ steps: [{ error: new Error('provider down') }] })
    expect(await t.run(['-p', 'hi'])).toBe(1)
    expect(closedSessions(t)).toEqual([true])
    expect(closedApps(t)).toEqual([1])
  })

  it('closes both when the turn stops at a limit', async () => {
    const t = cli({
      config: (config) => {
        config.limits.maxSteps = 1
      },
      steps: [{ toolCalls: [call('c1', 'bash', { command: 'ls' })] }],
    })
    expect(await t.run(['-p', 'go'])).toBe(3)
    expect(closedSessions(t)).toEqual([true])
    expect(closedApps(t)).toEqual([1])
  })

  it('closes both on Ctrl-C', async () => {
    const t = cli({ steps: [hang] })
    const exit = t.start(['-p', 'take your time'])
    await waitFor(() => t.world.llm.requests.length === 1, 'the model request')
    t.interrupt()
    expect(await exit).toBe(130)
    expect(closedSessions(t)).toEqual([true])
    expect(closedApps(t)).toEqual([1])
  })

  it('closes the app when the session cannot be opened', async () => {
    const t = cli()
    expect(await t.run(['-p', 'hi', '--resume', 'no-such-session'])).toBe(1)
    expect(closedApps(t)).toEqual([1])
    expect(t.err()).toContain('No session with id "no-such-session"')
  })

  it('closes the app when there is no prompt to run', async () => {
    const t = cli()
    expect(await t.run(['-p', ''])).not.toBe(0)
    for (const closed of closedApps(t)) expect(closed).toBe(1)
    expect(closedSessions(t).every(Boolean)).toBe(true)
  })

  it('reports a failing close on stderr without changing the exit code or stdout', async () => {
    const t = cli({ steps: [{ text: 'ok' }], closeError: new Error('server would not stop') })
    expect(await t.run(['-p', 'hi'])).toBe(0)
    expect(t.out()).toBe('ok\n')
    expect(t.err()).toContain('! could not close the app: server would not stop')
    expect(closedSessions(t)).toEqual([true])
  })

  it('keeps --json stdout free of clean-up warnings', async () => {
    const t = cli({ steps: [{ text: 'ok' }], closeError: new Error('server would not stop') })
    expect(await t.run(['-p', 'hi', '--json'])).toBe(0)
    for (const line of t.out().trimEnd().split('\n')) {
      expect(JSON.parse(line)).toHaveProperty('type')
    }
  })
})

describe('closing the session and the app: interactive', () => {
  it('closes both on /exit', async () => {
    const t = cli({ steps: [{ text: 'ok' }] })
    expect(await t.run([], 'hi\n/exit\n')).toBe(0)
    expect(closedSessions(t)).toEqual([true])
    expect(closedApps(t)).toEqual([1])
  })

  it('closes both at the end of input', async () => {
    const t = cli({ steps: [{ text: 'ok' }] })
    expect(await t.run([], 'hi\n')).toBe(0)
    expect(closedSessions(t)).toEqual([true])
    expect(closedApps(t)).toEqual([1])
  })

  it('closes the app when no session was ever started', async () => {
    const t = cli()
    expect(await t.run([], '/exit\n')).toBe(0)
    expect(closedSessions(t)).toEqual([])
    expect(closedApps(t)).toEqual([1])
  })

  it('closes both when Ctrl-C is pressed twice at the prompt', async () => {
    const t = cli({ steps: [{ text: 'ok' }] })
    const exit = t.start()
    t.type('hi\n')
    await t.waitForOut('1 step(s)')
    t.interrupt()
    await t.waitForOut('(press Ctrl-C again to exit)')
    t.interrupt()
    expect(await exit).toBe(130)
    expect(closedSessions(t)).toEqual([true])
    expect(closedApps(t)).toEqual([1])
  })

  it('keeps the session open after a failed turn and closes it on exit', async () => {
    const t = cli({ steps: [{ error: new Error('provider down') }, { text: 'better' }] })
    const exit = t.start()
    t.type('one\n')
    await t.waitForOut('error: provider down')
    expect(closedSessions(t)).toEqual([false])
    t.type('two\n/exit\n')
    expect(await exit).toBe(0)
    expect(t.out()).toContain('better')
    expect(closedSessions(t)).toEqual([true])
    expect(closedApps(t)).toEqual([1])
  })

  it('closes the old session and app on /new, and the new ones on exit', async () => {
    const t = cli({ steps: [{ text: 'one' }, { text: 'answer-2' }] })
    const exit = t.start()
    t.type('first\n')
    await t.waitForOut('one')
    t.type('/new\nsecond\n')
    await t.waitForOut('answer-2')
    expect(closedSessions(t)).toEqual([true, false])
    expect(closedApps(t)).toEqual([1, 0])
    t.type('/exit\n')
    expect(await exit).toBe(0)
    expect(closedSessions(t)).toEqual([true, true])
    expect(closedApps(t)).toEqual([1, 1])
  })

  it('closes the old session and app on /resume', async () => {
    const t = cli({ steps: [{ text: 'one' }] })
    const earlier = await t.world.store.create({ cwd: t.cwd })
    const exit = t.start()
    t.type('first\n')
    await t.waitForOut('one')
    t.type(`/resume ${earlier.meta.id}\n/status\n`)
    await t.waitForOut(`session  ${earlier.meta.id}`)
    expect(closedSessions(t)).toEqual([false, true])
    expect(closedApps(t)).toEqual([1, 0])
    t.type('/exit\n')
    expect(await exit).toBe(0)
    expect(closedSessions(t)).toEqual([true, true])
    expect(closedApps(t)).toEqual([1, 1])
  })

  it('keeps the current session when /resume fails, and closes the app opened for it', async () => {
    const t = cli({ steps: [{ text: 'one' }, { text: 'two' }] })
    const exit = t.start()
    t.type('first\n')
    await t.waitForOut('one')
    t.type('/resume nope\n')
    await t.waitForOut('No session with id "nope"')
    expect(closedSessions(t)).toEqual([false])
    expect(closedApps(t)).toEqual([0, 1])
    t.type('second\n')
    await t.waitForOut('1 step(s)', 2)
    t.type('/exit\n')
    expect(await exit).toBe(0)
    expect(closedSessions(t)).toEqual([true])
    expect(closedApps(t)).toEqual([1, 1])
  })

  it('reports a failing close and still exits normally', async () => {
    const t = cli({ steps: [{ text: 'ok' }], closeError: new Error('server would not stop') })
    expect(await t.run([], 'hi\n/exit\n')).toBe(0)
    expect(t.out() + t.err()).toContain('could not close the app: server would not stop')
    expect(closedSessions(t)).toEqual([true])
  })
})

describe('app options', () => {
  it('passes the CLI version to the app', async () => {
    const v = cli()
    expect(await v.run(['--version'])).toBe(0)
    const version = v
      .out()
      .trim()
      .replace(/^wanli /, '')
    expect(version).toMatch(/^\d+\.\d+\.\d+/)

    const t = cli({ steps: [{ text: 'ok' }] })
    expect(await t.run(['-p', 'hi'])).toBe(0)
    expect(t.world.apps[0]?.options.version).toBe(version)

    const i = cli()
    expect(await i.run([], '/new\n/exit\n')).toBe(0)
    expect(i.world.apps.map((app) => app.options.version)).toEqual([version, version])
  })
})

describe('a session in use by another process', () => {
  const locked = (): HarnessError =>
    new HarnessError('session_locked', 'Session session-1 is locked by pid 4242 on host box.')

  it('is explained, with the process, when resuming headless', async () => {
    const t = cli()
    await t.world.store.create({ cwd: t.cwd })
    t.world.store.open = async () => {
      throw locked()
    }
    expect(await t.run(['-p', 'hi', '--resume', 'session-1'])).toBe(1)
    expect(t.err()).toContain('is in use by another wanli process (pid 4242)')
    expect(t.err()).toContain('Close that process, or start a new session.')
    expect(t.out()).toBe('')
    expect(closedApps(t)).toEqual([1])
  })

  it('is explained at /resume, and the current session carries on', async () => {
    const t = cli({ steps: [{ text: 'one' }, { text: 'two' }] })
    t.world.store.open = async () => {
      throw locked()
    }
    expect(await t.run([], 'first\n/resume session-9\nsecond\n/exit\n')).toBe(0)
    expect(t.out()).toContain('is in use by another wanli process (pid 4242)')
    expect(t.out()).toContain('two')
  })

  it('is explained when a turn finds the session taken', async () => {
    let turns = 0
    const t = cli({
      steps: [{ text: 'one' }],
      onRun: () => {
        turns += 1
        if (turns === 2) throw locked()
      },
    })
    expect(await t.run([], 'first\nsecond\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Session session-1 is in use by another wanli process (pid 4242)')
  })

  it('names no process when the error names none, and strips control characters', () => {
    const error = new HarnessError('session_locked', 'locked\u001b[2J\nby someone')
    const text = describeError(error)
    expect(text).toContain('This session is in use by another wanli process, and')
    expect(text).not.toMatch(/[\u0000-\u001f]/)
    expect(describeError(new Error('plain'))).toBe('plain')
  })
})
