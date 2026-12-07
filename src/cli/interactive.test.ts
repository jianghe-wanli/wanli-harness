import { describe, expect, it } from 'vitest'
import type { Decision, Message, PermissionRequest } from '../core/types.ts'
import { call, cli, hang, waitFor } from './testkit.test.ts'

const ESC = '\u001b'
const SGR = /\u001b\[\d+m/

const askWrites = (request: PermissionRequest): Decision =>
  request.kind === 'read' ? 'allow' : 'ask'

function toolMessages(messages: Message[]) {
  return messages.filter((message) => message.role === 'tool')
}

/** Every assistant tool call is answered by exactly one tool message. */
function expectWellFormed(messages: Message[]): void {
  const answered = toolMessages(messages).map((message) => message.toolCallId)
  const asked = messages.flatMap((message) =>
    message.role === 'assistant' ? (message.toolCalls ?? []).map((toolCall) => toolCall.id) : [],
  )
  expect(answered).toEqual(asked)
}

describe('interactive mode', () => {
  it('streams the answer, shows one line per tool call and exits 0 on /exit', async () => {
    const t = cli({
      steps: [
        { text: 'Looking.', toolCalls: [call('c1', 'read', { path: '/work/notes.md' })] },
        { text: 'All good.' },
      ],
    })
    expect(await t.run([], 'check the notes\n/exit\nnever read\n')).toBe(0)

    const out = t.out()
    expect(out).toMatch(/model\s+deepseek-flash/)
    expect(out).toContain('Looking.\n')
    expect(out).toMatch(/✓ read \/work\/notes\.md \(\d+ms\)\n/)
    expect(out).toContain('All good.\n')
    expect(out.indexOf('Looking.')).toBeLessThan(out.indexOf('✓ read'))
    expect(out.indexOf('✓ read')).toBeLessThan(out.indexOf('All good.'))
    expect(t.world.llm.requests).toHaveLength(2)
    expect(t.err()).toBe('')
  })

  it('marks a failed tool call with its error', async () => {
    const t = cli({
      steps: [{ toolCalls: [call('c1', 'bash', { command: 'false --now' })] }, { text: 'failed' }],
    })
    await t.run([], 'run it\n')
    expect(t.out()).toMatch(/✗ bash false --now \(\d+ms\) error: exit code 1 boom\n/)
  })

  it('exits 0 at end of input and keeps one session across turns', async () => {
    const t = cli({ steps: [{ text: 'one' }, { text: 'two' }] })
    expect(await t.run([], 'first\n\nsecond\n')).toBe(0)

    expect(t.world.store.sessions).toHaveLength(1)
    const roles = t.world.store.sessions[0]?.messages().map((message) => message.role)
    expect(roles).toEqual(['system', 'user', 'assistant', 'user', 'assistant'])
  })

  it('reports a failed turn and keeps accepting input', async () => {
    const t = cli({ steps: [{ error: new Error('upstream exploded') }, { text: 'recovered' }] })
    expect(await t.run([], 'first\nsecond\n')).toBe(0)
    expect(t.out()).toContain('error: upstream exploded')
    expect(t.out()).toContain('recovered')
  })

  it('shows a non-streamed answer and strips terminal escapes from model output', async () => {
    const t = cli({
      steps: [
        { toolCalls: [call('c1', 'bash', { command: `echo ${ESC}]0;owned\u0007` })] },
        { text: `safe${ESC}[2J text` },
      ],
    })
    await t.run([], 'go\n')
    expect(t.out()).toContain('safe[2J text')
    expect(t.out()).toContain('✓ bash echo ]0;owned')
    expect(t.out()).not.toContain(ESC)
    expect(t.out()).not.toContain('\u0007')
  })

  it('treats text that merely starts with a slash as a message', async () => {
    const t = cli({ steps: [{ text: 'looking at it' }] })
    await t.run([], '/etc/hosts looks wrong\n')
    expect(t.world.llm.requests[0]?.messages.at(-1)?.content).toBe('/etc/hosts looks wrong')
  })

  it('uses colour only on a TTY without NO_COLOR', async () => {
    const plain = cli({ steps: [{ text: 'hi' }] })
    await plain.run([], 'hello\n')
    expect(plain.out()).not.toContain(ESC)

    const noColor = cli({ steps: [{ text: 'hi' }] }, { tty: true, env: { NO_COLOR: '1' } })
    await noColor.run([], 'hello\r')
    expect(noColor.out()).not.toMatch(SGR)

    const colour = cli({ steps: [{ text: 'hi' }] }, { tty: true })
    await colour.run([], 'hello\r')
    expect(colour.out()).toMatch(SGR)
  })

  it('on a colour terminal replaces the running-tool placeholder with the result line', async () => {
    const t = cli(
      { steps: [{ toolCalls: [call('c1', 'bash', { command: 'npm test' })] }, { text: 'ok' }] },
      { tty: true },
    )
    await t.run([], 'go\r')
    const out = t.out()
    const placeholder = out.indexOf('… bash npm test')
    const erase = out.indexOf(`\r${ESC}[2K`, placeholder)
    expect(placeholder).toBeGreaterThan(-1)
    expect(erase).toBeGreaterThan(placeholder)
    expect(out.indexOf('npm test', erase)).toBeGreaterThan(erase)
    expect(out.slice(erase)).toMatch(/✓.*bash.*npm test/)
  })
})

describe('ask_user', () => {
  const ask = {
    toolCalls: [call('q1', 'ask_user', { question: 'Which db?', options: ['pg', 'sqlite'] })],
  }
  const toolResult = (t: ReturnType<typeof cli>) =>
    t.world.store.sessions[0]
      ?.events()
      .find((event) => event.type === 'message' && event.message.role === 'tool')

  it('asks on the terminal, waits, and logs the picked option as the tool result', async () => {
    const t = cli({ steps: [ask, { text: 'sqlite it is' }] })
    const exit = t.start()
    t.type('set it up\n')
    await t.waitForOut('answer: ')
    expect(t.out()).toContain('? The model asks:')
    expect(t.out()).toContain('2) sqlite')
    expect(t.out()).not.toContain('sqlite it is')
    t.type('2\n')
    await t.waitForOut('sqlite it is')
    t.stdin.end()
    expect(await exit).toBe(0)
    expect(toolResult(t)).toMatchObject({
      message: { toolCallId: 'q1', content: 'The user answered: sqlite' },
    })
  })

  it('takes an answer in the words of the user, and an empty line as no answer', async () => {
    const t = cli({ steps: [ask, { text: 'ok' }] })
    await t.run([], 'go\nuse mysql\n')
    expect(toolResult(t)).toMatchObject({ message: { content: 'The user answered: use mysql' } })

    const skipped = cli({ steps: [ask, { text: 'ok' }] })
    await skipped.run([], 'go\n\n')
    expect(toolResult(skipped)).toMatchObject({ message: { isError: true } })
  })

  it('an interrupt while the question waits cancels the call and does not eat the next line', async () => {
    const t = cli({ steps: [ask, { text: 'fresh start' }] })
    const exit = t.start()
    t.type('go\n')
    await t.waitForOut('answer: ')
    t.interrupt()
    await t.waitForOut('[interrupted]')
    t.type('again\n')
    await t.waitForOut('fresh start')
    t.stdin.end()
    expect(await exit).toBe(0)
  })
})

describe('a prompt cancelled on a terminal', () => {
  it('drops the half-typed answer: it is not part of the next message', async () => {
    const t = cli(
      {
        steps: [
          { toolCalls: [call('q1', 'ask_user', { question: 'Which db?' })] },
          { text: 'fresh start' },
        ],
      },
      { tty: true, env: { NO_COLOR: '1' } },
    )
    const exit = t.start()
    t.type('go\r')
    await t.waitForOut('answer: ')
    t.type('half an ans')
    t.type('\u0003')
    await t.waitForOut('[interrupted]')
    t.type('again\r')
    await t.waitForOut('fresh start')
    t.type('/exit\r')
    expect(await exit).toBe(0)
    const users = (t.world.store.sessions[0]?.messages() ?? []).filter((m) => m.role === 'user')
    expect(users.map((m) => m.content)).toEqual(['go', 'again'])
  })
})

describe('approval prompt', () => {
  const write = { toolCalls: [call('c1', 'write', { path: '/work/a.txt', content: 'new line' })] }
  const writeAgain = {
    toolCalls: [call('c2', 'write', { path: '/work/a.txt', content: 'newer line' })],
  }

  it('shows the request, the write preview and the five choices', async () => {
    const t = cli({ decide: askWrites, steps: [write, { text: 'done' }] })
    await t.run([], 'edit it\ny\n')

    const out = t.out()
    expect(out).toContain('Permission required — write wants to write /work/a.txt')
    expect(out).toContain('│ @@ -1 +1 @@')
    expect(out).toContain('│ -old line')
    expect(out).toContain('│ +new line')
    expect(out).toContain('why: test policy says ask')
    expect(out).toContain(
      '[y] allow once  [s] always allow this session  [p] always allow this project  [n] deny  [f] deny with feedback',
    )
  })

  it('says how many lines of a long command are hidden', async () => {
    const command = Array.from({ length: 53 }, (_, i) => `echo ${i}`).join('\n')
    const t = cli({
      decide: askWrites,
      steps: [{ toolCalls: [call('c1', 'bash', { command })] }, { text: 'done' }],
    })
    await t.run([], 'go\nn\n')
    expect(t.out()).toContain('$ echo 49')
    expect(t.out()).not.toContain('$ echo 50')
    expect(t.out()).toContain('3 more command lines are NOT shown')
  })

  it('shows the command and its directory for exec requests', async () => {
    const t = cli({
      decide: askWrites,
      steps: [{ toolCalls: [call('c1', 'bash', { command: 'npm test' })] }, { text: 'done' }],
    })
    await t.run([], 'test it\ny\n')
    expect(t.out()).toContain('bash wants to run a command:')
    expect(t.out()).toContain('$ npm test')
    expect(t.out()).toContain(`in ${t.cwd}`)
    expect(t.world.executed).toEqual(['npm test'])
  })

  it('"y" allows once: the next identical request asks again', async () => {
    const t = cli({ decide: askWrites, steps: [write, writeAgain, { text: 'done' }] })
    await t.run([], 'edit it\ny\nn\n')

    expect(t.world.executed).toEqual(['write /work/a.txt'])
    expect(t.world.apps[0]?.permissions.remembered).toEqual([])
    expect(t.out().split('Permission required').length - 1).toBe(2)
  })

  it.each([
    ['s', 'session'],
    ['p', 'project'],
  ])('"%s" allows and remembers for the %s', async (key, scope) => {
    const t = cli({ decide: askWrites, steps: [write, writeAgain, { text: 'done' }] })
    await t.run([], `edit it\n${key}\n`)

    expect(t.world.executed).toEqual(['write /work/a.txt', 'write /work/a.txt'])
    expect(t.world.apps[0]?.permissions.remembered).toMatchObject([{ decision: 'allow', scope }])
    expect(t.out().split('Permission required').length - 1).toBe(1)
  })

  it('"n" denies without running the tool', async () => {
    const t = cli({ decide: askWrites, steps: [write, { text: 'ok, not writing' }] })
    await t.run([], 'edit it\nn\n')

    expect(t.world.executed).toEqual([])
    const [denied] = toolMessages(t.world.store.sessions[0]?.messages() ?? [])
    expect(denied).toMatchObject({ isError: true, content: 'Permission denied by the user.' })
    expect(t.world.apps[0]?.permissions.remembered).toEqual([])
  })

  it.each([
    ['asked for on a second line', 'f\nuse the staging file instead\n'],
    ['given inline', 'f use the staging file instead\n'],
  ])('"f" denies and passes the feedback to the model (%s)', async (_name, replies) => {
    const t = cli({ decide: askWrites, steps: [write, { text: 'understood' }] })
    await t.run([], `edit it\n${replies}`)

    expect(t.world.executed).toEqual([])
    const [denied] = toolMessages(t.world.store.sessions[0]?.messages() ?? [])
    expect(denied?.content).toBe(
      'Permission denied by the user. User feedback: use the staging file instead',
    )
  })

  it('asks again on an unclear reply instead of guessing', async () => {
    const t = cli({ decide: askWrites, steps: [write, { text: 'done' }] })
    await t.run([], 'edit it\n\nsure why not\nyes please\ny\n')

    expect(t.out().split('Please answer y, s, p, n or f.').length - 1).toBe(3)
    expect(t.world.executed).toEqual(['write /work/a.txt'])
  })

  it('denies when input ends before an answer', async () => {
    const t = cli({ decide: askWrites, steps: [write, { text: 'done' }] })
    expect(await t.run([], 'edit it\n')).toBe(0)
    expect(t.world.executed).toEqual([])
    expect(t.out()).toContain('input closed: denied')
  })

  it('strips escape sequences from the request and its preview', async () => {
    const t = cli({
      decide: askWrites,
      steps: [
        {
          toolCalls: [call('c1', 'write', { path: '/work/a.txt', content: `x${ESC}[1A${ESC}[2K` })],
        },
        { text: 'done' },
      ],
    })
    await t.run([], 'edit it\nn\n')
    expect(t.out()).toContain('│ +x[1A[2K')
    expect(t.out()).not.toContain(ESC)
  })
})

describe('Ctrl-C', () => {
  it('aborts the running turn, keeps the log well-formed and returns to the prompt', async () => {
    const t = cli({ steps: [hang, { text: 'second answer' }] })
    const exit = t.start()
    t.type('long task\n')
    await waitFor(() => t.world.llm.requests.length === 1, 'the model request')
    t.interrupt()
    await t.waitForOut('[interrupted]')

    t.type('next task\n')
    await t.waitForOut('second answer')
    t.type('/exit\n')
    expect(await exit).toBe(0)

    expect(t.world.store.sessions).toHaveLength(1)
    const messages = t.world.store.sessions[0]?.messages() ?? []
    // The stopped request is closed by a note, so the model does not take it up with the next task.
    expect(messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'user',
      'user',
      'assistant',
    ])
    expectWellFormed(messages)
  })

  it('during an approval prompt cancels the tool call and does not eat the next line', async () => {
    const t = cli({
      decide: askWrites,
      steps: [
        {
          toolCalls: [
            call('c1', 'bash', { command: 'make deploy' }),
            call('c2', 'bash', { command: 'make clean' }),
          ],
        },
        { text: 'fresh start' },
      ],
    })
    const exit = t.start()
    t.type('ship it\n')
    await t.waitForOut('allow? ')
    t.interrupt()
    await t.waitForOut('[interrupted]')

    t.type('y\n')
    await t.waitForOut('fresh start')
    t.stdin.end()
    expect(await exit).toBe(0)

    expect(t.world.executed).toEqual([])
    const messages = t.world.store.sessions[0]?.messages() ?? []
    expectWellFormed(messages)
    expect(toolMessages(messages)).toHaveLength(2)
    expect(messages.at(-2)).toEqual({ role: 'user', content: 'y' })
  })

  it('pressed twice when idle exits with 130', async () => {
    const t = cli()
    const exit = t.start()
    await t.waitForOut('> ')
    t.interrupt()
    await t.waitForOut('(press Ctrl-C again to exit)')
    t.interrupt()

    expect(await exit).toBe(130)
    expect(t.subscriptions()).toBe(0)
  })

  it('pressed once when idle does not exit, and input in between resets the count', async () => {
    const t = cli({ steps: [{ text: 'still here' }] })
    const exit = t.start()
    await t.waitForOut('> ')
    t.interrupt()
    t.type('hello\n')
    await t.waitForOut('still here')
    await t.waitForOut('> ', 3)
    t.interrupt()
    await t.waitForOut('(press Ctrl-C again to exit)', 2)

    t.type('/exit\n')
    expect(await exit).toBe(0)
  })

  it('typed as a key on a terminal interrupts the turn', async () => {
    const t = cli({ steps: [hang, { text: 'after' }] }, { tty: true, env: { NO_COLOR: '1' } })
    const exit = t.start()
    t.type('long task\r')
    await waitFor(() => t.world.llm.requests.length === 1, 'the model request')
    t.type('\u0003')
    await t.waitForOut('[interrupted]')

    t.type('\u0003')
    await t.waitForOut('(press Ctrl-C again to exit)')
    t.type('\u0003')
    expect(await exit).toBe(130)
  })
})

describe('slash commands', () => {
  it('/help lists the commands', async () => {
    const t = cli()
    await t.run([], '/help\n')
    for (const name of ['/help', '/new', '/resume', '/compact', '/status', '/exit']) {
      expect(t.out()).toContain(name)
    }
    expect(t.world.llm.requests).toHaveLength(0)
  })

  it('an unknown command is reported, not sent to the model', async () => {
    const t = cli()
    await t.run([], '/frobnicate now\n')
    expect(t.out()).toContain('Unknown command /frobnicate')
    expect(t.world.llm.requests).toHaveLength(0)
  })

  it('/status shows model, directory, mode, sandbox, session and token use', async () => {
    const t = cli({ steps: [{ text: 'hi' }] })
    await t.run(['--mode', 'read-only'], '/status\nhello\n/status\n')

    const out = t.out()
    expect(out).toContain('session  none yet')
    const after = out.slice(out.lastIndexOf('session  session-1'))
    expect(after).toContain('session  session-1 (3 messages)')
    expect(after).toContain('context  10 of 100000 tokens (0%)')
    expect(after).toContain('tokens   10 in, 5 out this session')
    expect(out.split('mode     read-only').length - 1).toBe(3)
  })

  it('/new starts a fresh session and forgets "this session" approvals', async () => {
    const bash = (id: string) => ({ toolCalls: [call(id, 'bash', { command: 'make' })] })
    const t = cli({
      decide: askWrites,
      steps: [bash('c1'), bash('c2'), { text: 'built' }, bash('c3'), { text: 'not built' }],
    })
    await t.run([], 'build\ns\n/new\nbuild again\nn\n')

    expect(t.world.executed).toEqual(['make', 'make'])
    expect(t.world.store.sessions).toHaveLength(2)
    expect(t.world.store.sessions[1]?.messages().map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
    ])
    expect(t.out().split('Permission required').length - 1).toBe(2)
  })

  it('/resume lists the sessions of this directory, newest first', async () => {
    const t = cli()
    await t.world.store.create({ cwd: t.cwd })
    await t.world.store.create({ cwd: '/elsewhere' })
    await t.world.store.create({ cwd: t.cwd })
    await t.run([], '/resume\n')

    expect(t.out()).toMatch(/1\. session-3 .*\n\s+2\. session-1 /)
    expect(t.out()).not.toContain('session-2')
  })

  it('/resume leaves out the sessions of subagents', async () => {
    const t = cli()
    const parent = await t.world.store.create({ cwd: t.cwd })
    await t.world.store.create({ cwd: t.cwd, parentId: parent.meta.id, kind: 'subagent' })
    await t.run([], '/resume\n')

    expect(t.out()).toContain('session-1')
    expect(t.out()).not.toContain('session-2')
  })

  it('/resume says so when there is nothing to resume', async () => {
    const t = cli()
    await t.run([], '/resume\n')
    expect(t.out()).toContain('No earlier sessions in this directory.')
  })

  it.each([
    ['number', '2'],
    ['id', 'session-1'],
  ])('/resume by %s continues that session', async (_name, arg) => {
    const t = cli({ steps: [{ text: 'welcome back' }] })
    const target = await t.world.store.create({ cwd: t.cwd })
    await t.world.store.create({ cwd: t.cwd })
    await t.run([], `/resume ${arg}\ncarry on\n`)

    expect(t.out()).toContain('resumed session session-1 (0 messages)')
    expect(target.messages().map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(t.world.store.sessions).toHaveLength(2)
  })

  it('/resume with an unknown id reports it and keeps the current session', async () => {
    const t = cli({ steps: [{ text: 'one' }, { text: 'two' }] })
    await t.run([], 'first\n/resume nope\nsecond\n')

    expect(t.out()).toContain('error: No session with id "nope".')
    expect(t.world.store.sessions).toHaveLength(1)
    expect(t.world.store.sessions[0]?.messages()).toHaveLength(5)
  })

  it('/compact compacts the current session and reports the outcome', async () => {
    const t = cli({ steps: [{ text: 'hi' }], compacts: true })
    await t.run([], '/compact\nhello\n/compact\n')

    expect(t.out()).toContain('Nothing to compact: no session yet.')
    expect(t.out()).toContain('(context compacted)')
    expect(t.world.compactCalls.map((session) => session.meta.id)).toEqual(['session-1'])
  })

  it('/status does not report the pre-compaction context size after /compact', async () => {
    const t = cli({ steps: [{ text: 'hi' }], compacts: true })
    await t.run([], 'hello\n/compact\n/status\n')
    const after = t.out().slice(t.out().indexOf('(context compacted)'))
    expect(after).toContain('context  compacted; measured again on the next request')
    expect(after).not.toContain('context  10 of')
  })

  it('/compact says when there was nothing to compact', async () => {
    const t = cli({ steps: [{ text: 'hi' }] })
    await t.run([], 'hello\n/compact\n')
    expect(t.out()).toContain('Nothing to compact yet.')
  })
})

describe('session options', () => {
  it('--continue resumes the newest session of the directory', async () => {
    const t = cli({ steps: [{ text: 'continuing' }] })
    await t.world.store.create({ cwd: t.cwd })
    const newest = await t.world.store.create({ cwd: t.cwd })
    expect(await t.run(['--continue'], 'go on\n')).toBe(0)

    expect(t.out()).toContain('resumed session session-2')
    expect(newest.messages()).toHaveLength(2)
  })

  it('--continue skips a newer session that belongs to a subagent', async () => {
    const t = cli({ steps: [{ text: 'continuing' }] })
    const parent = await t.world.store.create({ cwd: t.cwd })
    const child = await t.world.store.create({
      cwd: t.cwd,
      parentId: parent.meta.id,
      kind: 'subagent',
    })
    expect(await t.run(['--continue'], 'go on\n')).toBe(0)

    expect(t.out()).toContain('resumed session session-1')
    expect(parent.messages()).toHaveLength(2)
    expect(child.messages()).toHaveLength(0)
  })

  it('--resume warns when the session belongs to another directory', async () => {
    const t = cli()
    await t.world.store.create({ cwd: '/elsewhere' })
    expect(await t.run(['--resume', 'session-1'], '')).toBe(0)
    expect(t.out()).toContain('this session was created in /elsewhere')
  })

  it('exits 1 when the session to resume does not exist', async () => {
    const t = cli()
    expect(await t.run(['--resume', 'missing'], '')).toBe(1)
    expect(t.err()).toContain('No session with id "missing"')
    expect(t.subscriptions()).toBe(0)
  })
})
