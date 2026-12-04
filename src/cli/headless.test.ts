import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { HarnessError } from '../core/errors.ts'
import { asObject, defineTool, requireString } from '../core/tool.ts'
import type { AgentEvent, Message } from '../core/types.ts'
import { HEADLESS_DENIAL } from './approval.ts'
import { call, cli, hang, waitFor } from './testkit.test.ts'

const ESC = '\u001b'

function toolMessages(messages: Message[]) {
  return messages.filter((message) => message.role === 'tool')
}

describe('--help, --version and usage errors', () => {
  it('prints usage on stdout and exits 0 without creating an app', async () => {
    const t = cli()
    expect(await t.run(['--help'])).toBe(0)
    expect(t.out()).toContain('Usage: wanli')
    for (const flag of ['--continue', '--resume', '--model', '--mode', '--sandbox', '--cwd']) {
      expect(t.out()).toContain(flag)
    }
    expect(t.err()).toBe('')
    expect(t.world.apps).toHaveLength(0)
  })

  it('prints the package version', async () => {
    const t = cli()
    const { version } = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string }
    expect(await t.run(['--version'])).toBe(0)
    expect(t.out()).toBe(`wanli ${version}\n`)
  })

  it.each([
    [['--bogus']],
    [['--json']],
    [['--mode', 'sudo']],
    [['--cwd', 'does/not/exist']],
    [['extra']],
  ])('exits 2 with a message on stderr for %j', async (argv) => {
    const t = cli()
    expect(await t.run(argv)).toBe(2)
    expect(t.err()).toMatch(/^wanli: .+/)
    expect(t.err()).toContain('--help')
    expect(t.out()).toBe('')
    expect(t.world.apps).toHaveLength(0)
  })
})

describe('headless mode (-p)', () => {
  it('writes only the final text to stdout and the progress to stderr', async () => {
    const t = cli({
      steps: [
        { text: 'let me look', toolCalls: [call('c1', 'read', { path: '/work/a.txt' })] },
        { text: 'The answer is 42.' },
      ],
    })
    expect(await t.run(['-p', 'what is the answer?'])).toBe(0)

    expect(t.out()).toBe('The answer is 42.\n')
    expect(t.err()).toMatch(/✓ read \/work\/a\.txt \(\d+ms\)/)
    expect(t.err()).toContain('session-1')
    const [session] = t.world.store.sessions
    expect(session?.messages()[1]).toEqual({ role: 'user', content: 'what is the answer?' })
  })

  it('reads the prompt from stdin when -p has no value', async () => {
    const t = cli({ steps: [{ text: 'done' }] })
    expect(await t.run(['-p'], 'summarise\nthis file\n')).toBe(0)
    expect(t.world.llm.requests[0]?.messages.at(-1)).toEqual({
      role: 'user',
      content: 'summarise\nthis file\n',
    })
  })

  it('exits 2 when no prompt is available', async () => {
    const empty = cli()
    expect(await empty.run(['-p'], '  \n')).toBe(2)
    expect(empty.err()).toContain('prompt is empty')

    const terminal = cli({}, { tty: true })
    expect(await terminal.start(['-p'])).toBe(2)
    expect(terminal.err()).toContain('pipe it on stdin')
  })

  it('with --json writes exactly one AgentEvent per stdout line', async () => {
    const t = cli({
      steps: [
        { text: 'multi\nline', toolCalls: [call('c1', 'bash', { command: 'ls' })] },
        { text: 'ok' },
      ],
    })
    expect(await t.run(['-p', 'go', '--json'])).toBe(0)

    const lines = t.out().split('\n')
    expect(lines.pop()).toBe('')
    expect(JSON.parse(lines.pop() ?? '')).toMatchObject({ type: 'result', text: 'ok' })
    const events = lines.map((line) => JSON.parse(line) as AgentEvent)
    expect(events.map((event) => event.type)).toEqual([
      'text_delta',
      'assistant_message',
      'tool_start',
      'tool_end',
      'text_delta',
      'assistant_message',
      'turn_end',
    ])
    expect(events[0]).toEqual({ type: 'text_delta', text: 'multi\nline' })
    expect(events[3]).toMatchObject({ type: 'tool_end', result: { content: 'ok' } })
    expect(events.at(-1)).toEqual({ type: 'turn_end', reason: 'done' })
  })

  it('denies a memory write that needs approval: nobody is there to approve it', async () => {
    const saved: string[] = []
    const t = cli({
      decide: (request) =>
        request.tool === 'memory' && request.kind === 'write' ? 'ask' : 'allow',
      tools: () => [
        defineTool<{ content: string }>({
          spec: { name: 'memory', description: 'Memory.', parameters: { type: 'object' } },
          parse: (raw) => ({ content: requireString(asObject(raw), 'content') }),
          permissions: () => [{ kind: 'write', tool: 'memory', path: '/home/memory/MEMORY.md' }],
          execute: async (args) => {
            saved.push(args.content)
            return { content: 'saved' }
          },
        }),
      ],
      steps: [{ toolCalls: [call('c1', 'memory', { content: '- note' })] }, { text: 'skipped' }],
    })
    expect(await t.run(['-p', 'remember this'])).toBe(0)

    expect(saved).toEqual([])
    const [denied] = toolMessages(t.world.store.sessions[0]?.messages() ?? [])
    expect(denied).toMatchObject({ isError: true })
    expect(denied?.content).toContain(HEADLESS_DENIAL)
    expect(t.world.apps[0]?.permissions.remembered).toEqual([])
  })

  it('denies every request that needs approval, tells the model why, and remembers nothing', async () => {
    const t = cli({
      decide: (request) => (request.kind === 'exec' ? 'ask' : 'allow'),
      steps: [{ toolCalls: [call('c1', 'bash', { command: 'rm -r build' })] }, { text: 'skipped' }],
    })
    expect(await t.run(['-p', 'clean up'])).toBe(0)

    expect(t.world.executed).toEqual([])
    const [session] = t.world.store.sessions
    const [denied] = toolMessages(session?.messages() ?? [])
    expect(denied).toMatchObject({ isError: true })
    expect(denied?.content).toContain(HEADLESS_DENIAL)
    expect(t.world.apps[0]?.permissions.remembered).toEqual([])
    expect(t.err()).toContain('denied (headless, nobody to ask): run rm -r build')
    expect(t.out()).toBe('skipped\n')
  })

  it('exits 1 when the app cannot be created', async () => {
    const t = cli({
      createError: new HarnessError('config_invalid', 'config.yaml: unknown section "x"'),
    })
    expect(await t.run(['-p', 'hi'])).toBe(1)
    expect(t.err()).toContain('wanli: error: config.yaml: unknown section "x"')
    expect(t.out()).toBe('')
  })

  it('exits 1 when the model request fails', async () => {
    const t = cli({ steps: [{ error: new Error('upstream exploded') }] })
    expect(await t.run(['-p', 'hi'])).toBe(1)
    expect(t.err()).toContain('upstream exploded')
    expect(t.out()).toBe('')
  })

  it('exits 1 when the model answers with nothing', async () => {
    const t = cli({ steps: [{}, {}] })
    expect(await t.run(['-p', 'go'])).toBe(1)
    expect(t.err()).toContain('neither an answer nor a tool call')
    expect(t.out()).toBe('')
  })

  it('exits 3 and says why when the turn stops at a limit', async () => {
    const t = cli({
      config: (config) => {
        config.limits.maxSteps = 1
      },
      steps: [{ text: 'working', toolCalls: [call('c1', 'bash', { command: 'ls' })] }],
    })
    expect(await t.run(['-p', 'go'])).toBe(3)
    expect(t.err()).toContain('step limit reached')
  })

  it('exits 130 when interrupted, leaving the interrupt handler unsubscribed', async () => {
    const t = cli({ steps: [hang] })
    const exit = t.start(['-p', 'take your time'])
    await waitFor(() => t.world.llm.requests.length === 1, 'the model request')
    expect(t.subscriptions()).toBe(1)
    t.interrupt()

    expect(await exit).toBe(130)
    expect(t.err()).toContain('interrupted')
    expect(t.subscriptions()).toBe(0)
  })

  it('passes --model, --mode, --sandbox and --cwd through to the app', async () => {
    const t = cli({ steps: [{ text: 'ok' }] })
    const argv = ['-p', 'hi', '--model', 'big-model', '--mode', 'read-only', '--sandbox', 'off']
    expect(await t.run([...argv, '--cwd', '.'])).toBe(0)

    expect(t.world.apps[0]?.options).toMatchObject({
      cwd: t.cwd,
      overrides: {
        provider: { model: 'big-model' },
        permissions: { mode: 'read-only' },
        sandbox: { mode: 'off' },
      },
    })
  })

  it('--continue appends to the newest session of the directory', async () => {
    const t = cli({ steps: [{ text: 'again' }] })
    const elsewhere = await t.world.store.create({ cwd: '/elsewhere' })
    const older = await t.world.store.create({ cwd: t.cwd })
    const newest = await t.world.store.create({ cwd: t.cwd })
    await t.world.store.create({ cwd: '/elsewhere' })

    expect(await t.run(['-p', 'more', '--continue'])).toBe(0)
    expect(newest.messages()).toHaveLength(2)
    expect(older.messages()).toHaveLength(0)
    expect(elsewhere.messages()).toHaveLength(0)
    expect(t.world.store.sessions).toHaveLength(4)
  })

  it('--continue exits 1 when the directory has no session', async () => {
    const t = cli()
    expect(await t.run(['-p', 'more', '--continue'])).toBe(1)
    expect(t.err()).toContain('no earlier session')
  })

  it('--resume opens the named session and exits 1 for an unknown id', async () => {
    const t = cli({ steps: [{ text: 'resumed' }] })
    const target = await t.world.store.create({ cwd: t.cwd })
    await t.world.store.create({ cwd: t.cwd })
    expect(await t.run(['-p', 'more', '--resume', target.meta.id])).toBe(0)
    expect(target.messages()).toHaveLength(2)

    const missing = cli()
    expect(await missing.run(['-p', 'more', '--resume', 'nope'])).toBe(1)
    expect(missing.err()).toContain('No session with id "nope"')
  })
})

describe('startup banner', () => {
  it('shows model, directory, permission mode and sandbox state', async () => {
    const t = cli({ steps: [{ text: 'ok' }] })
    await t.run(['-p', 'hi', '--model', 'm-1', '--mode', 'accept-edits'])
    expect(t.err()).toMatch(/model\s+m-1/)
    expect(t.err()).toContain(t.cwd)
    expect(t.err()).toMatch(/mode\s+accept-edits/)
    expect(t.err()).toMatch(/sandbox\s+workspace-write, network off \(bubblewrap\)/)
    expect(t.err()).not.toContain('!')
  })

  it('shows the allowlist and its size when commands only reach listed domains', async () => {
    const t = cli({
      steps: [{ text: 'ok' }],
      config: (config) => {
        config.sandbox.allowedDomains = ['registry.npmjs.org', '*.github.com']
      },
    })
    await t.run(['-p', 'hi'])
    expect(t.err()).toMatch(
      /sandbox\s+workspace-write, network: allowlist \(2 domains\) \(bubblewrap\)/,
    )
    expect(t.err()).not.toContain('!')
  })

  it('says why there is no network when the allowlist could not be set up', async () => {
    const t = cli({
      steps: [{ text: 'ok' }],
      sandbox: { active: true, backend: 'bubblewrap', networkUnavailable: 'the probe failed' },
      config: (config) => {
        config.sandbox.allowedDomains = ['registry.npmjs.org']
      },
    })
    await t.run(['-p', 'hi'])
    expect(t.err()).toMatch(/sandbox\s+workspace-write, network off \(allowlist unavailable\)/)
    expect(t.err()).toContain('! NETWORK ALLOWLIST NOT ACTIVE (the probe failed)')
  })

  it('keeps the full-network line when the list is ignored', async () => {
    const t = cli({
      steps: [{ text: 'ok' }],
      config: (config) => {
        config.sandbox.network = true
        config.sandbox.allowedDomains = ['registry.npmjs.org']
      },
    })
    await t.run(['-p', 'hi'])
    expect(t.err()).toMatch(/sandbox\s+workspace-write, network on \(bubblewrap\)/)
  })

  it('warns loudly when the configured sandbox is not active', async () => {
    const t = cli({
      steps: [{ text: 'ok' }],
      sandbox: { active: false, backend: 'none', reason: 'bwrap is not installed' },
    })
    await t.run(['-p', 'hi'])
    expect(t.err()).toContain('! SANDBOX NOT ACTIVE (bwrap is not installed)')
    expect(t.err()).toContain('NOT ACTIVE')
  })

  it('treats a failing sandbox probe as not active', async () => {
    const t = cli({ steps: [{ text: 'ok' }], sandbox: new Error('probe crashed') })
    expect(await t.run(['-p', 'hi'])).toBe(0)
    expect(t.err()).toContain('SANDBOX NOT ACTIVE (status check failed: probe crashed)')
  })

  it('warns when the sandbox is off or the mode is yolo, and relays config warnings', async () => {
    const t = cli({ steps: [{ text: 'ok' }], warnings: ['sandbox.mode: ignored'] })
    await t.run(['-p', 'hi', '--sandbox', 'off', '--mode', 'yolo'])
    expect(t.err()).toContain('! SANDBOX OFF')
    expect(t.err()).toContain('! Permission mode yolo')
    expect(t.err()).toContain('! config: sandbox.mode: ignored')
  })

  it('uses colour only on a TTY without NO_COLOR', async () => {
    const piped = cli({ steps: [{ text: 'ok' }] })
    await piped.run(['-p', 'hi'])
    expect(piped.err()).not.toContain(ESC)

    const tty = cli({ steps: [{ text: 'ok' }] }, { tty: true })
    await tty.run(['-p', 'hi'])
    expect(tty.err()).toContain(`${ESC}[`)

    const noColor = cli({ steps: [{ text: 'ok' }] }, { tty: true, env: { NO_COLOR: '1' } })
    await noColor.run(['-p', 'hi'])
    expect(noColor.err()).not.toContain(ESC)
  })
})
