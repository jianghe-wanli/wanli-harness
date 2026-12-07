import { describe, expect, it } from 'vitest'
import type { BackgroundCommandStatus, PermissionRequest } from '../core/types.ts'
import { describeRequest, summarizeRequest } from './approval.ts'
import { BUILTIN_COMMANDS } from './skills.ts'
import { createStyle } from './style.ts'
import { cli } from './testkit.test.ts'

const jobs = (): BackgroundCommandStatus[] => [
  {
    id: 'bg-1',
    sessionId: 's',
    command: 'npm run dev\n\u001b[2J--port 3000',
    state: 'running',
    startedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'bg-2',
    sessionId: 's',
    command: 'npm test -- --watch',
    state: 'exited',
    exitCode: 1,
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:01:00.000Z',
  },
  {
    id: 'bg-3',
    sessionId: 's',
    command: 'tail -f log',
    state: 'running',
    startedAt: '2026-01-01T00:00:00.000Z',
  },
]

describe('/jobs', () => {
  it('lists background commands with their state, and nothing of theirs controls the terminal', async () => {
    const t = cli({ background: jobs() })
    expect(await t.run([], '/jobs\n/exit\n')).toBe(0)
    const out = t.out()
    expect(out).toContain('  bg-1   running  npm run dev [2J--port 3000\n')
    expect(out).toContain('  bg-2   exited 1  npm test -- --watch\n')
    expect(out).not.toContain('\u001b')
  })

  it('says so when there are none, and leaves them out of /status', async () => {
    const t = cli()
    expect(await t.run([], '/jobs\n/status\n/exit\n')).toBe(0)
    expect(t.out()).toContain('No background commands.')
    expect(t.out()).not.toMatch(/^ {2}jobs /m)
  })

  it('shows the count in /status', async () => {
    const t = cli({ background: jobs() })
    expect(await t.run([], '/status\n/exit\n')).toBe(0)
    expect(t.out()).toContain('  jobs     2 running, 1 ended (/jobs)\n')
  })

  it('stops one by id, or all that are running', async () => {
    const background = jobs()
    const t = cli({ background })
    expect(
      await t.run([], '/jobs stop bg-1\n/jobs stop bg-2\n/jobs stop all\n/jobs stop all\n/exit\n'),
    ).toBe(0)
    const out = t.out()
    expect(out).toContain('stopped bg-1\n')
    expect(out).toContain('No running background command bg-2; /jobs lists them.\n')
    expect(out).toContain('stopped bg-3\n')
    expect(out).toContain('No background command is running.\n')
    expect(background.map((job) => job.state)).toEqual(['stopped', 'exited', 'stopped'])
  })

  it('explains itself on anything else', async () => {
    const t = cli({ background: jobs() })
    expect(await t.run([], '/jobs kill bg-1\n/jobs stop\n/exit\n')).toBe(0)
    expect(t.out().match(/Usage: \/jobs/g)).toHaveLength(2)
  })

  it('says how many background commands a session switch ended', async () => {
    const t = cli({ background: jobs() })
    expect(await t.run([], '/new\n/exit\n')).toBe(0)
    expect(t.out()).toContain('stopped 2 background commands\n')
  })
})

describe('/jobs and skills', () => {
  it('is a command of the CLI itself: a skill of that name never replaces it', () => {
    expect(BUILTIN_COMMANDS.has('jobs')).toBe(true)
  })
})

describe('approval of a background command', () => {
  const verdict = { decision: 'ask' as const, reason: 'bash needs approval' }
  const request: PermissionRequest = {
    kind: 'exec',
    tool: 'bash',
    command: 'npm run dev',
    cwd: '/work',
    background: true,
  }

  it('says that the command keeps running', () => {
    const lines = describeRequest(request, verdict, createStyle(false))
    expect(lines[0]).toContain('wants to start a command in the background')
    expect(lines[0]).toContain('keeps running until it is stopped or the session ends')
    expect(lines).toContain('  $ npm run dev')
    expect(summarizeRequest(request)).toBe('run in the background npm run dev')
  })

  it('leaves a foreground command as it was', () => {
    const { background: _background, ...foreground } = request
    expect(describeRequest(foreground, verdict, createStyle(false))[0]).toContain(
      'wants to run a command:',
    )
    expect(summarizeRequest(foreground)).toBe('run npm run dev')
  })
})
