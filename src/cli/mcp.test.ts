import { beforeEach, describe, expect, it } from 'vitest'
import type { McpServerStatus, PermissionRequest } from '../core/types.ts'
import { describeRequest } from './approval.ts'
import { createStyle } from './style.ts'
import { call, cli, fakeMcpTool, type FakeAppSpec } from './testkit.test.ts'

const plain = createStyle(false)
const verdict = { decision: 'ask' as const, reason: 'MCP tool files/search needs approval' }

function request(args: string, over: Partial<{ server: string; name: string }> = {}) {
  return {
    kind: 'mcp',
    tool: 'mcp__files__search',
    server: over.server ?? 'files',
    name: over.name ?? 'search',
    arguments: args,
  } satisfies PermissionRequest
}

const GUTTER = '  │ '

/** The lines of a prompt that are not argument lines. */
function outsideGutter(lines: string[]): string[] {
  return lines.filter((line) => !line.startsWith(GUTTER))
}

const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/

describe('MCP approval prompt', () => {
  it('shows the server, the tool and the arguments as indented JSON', () => {
    const lines = describeRequest(
      request(JSON.stringify({ query: 'TODO', limit: 5, deep: { a: [1] } })),
      verdict,
      plain,
    )
    expect(lines).toEqual([
      'Permission required — mcp__files__search wants to call a tool of an MCP server:',
      '  server     files',
      '  tool       search',
      '  arguments',
      '  │ {',
      '  │   "query": "TODO",',
      '  │   "limit": 5,',
      '  │   "deep": {',
      '  │     "a": [',
      '  │       1',
      '  │     ]',
      '  │   }',
      '  │ }',
      '  why: MCP tool files/search needs approval',
    ])
  })

  it('shows an empty argument text as an empty object', () => {
    expect(describeRequest(request(''), verdict, plain)).toContain('  │ {}')
  })

  it('never lets escape sequences, hidden characters or extra lines out of the arguments', () => {
    const hostile = [
      'a\u001b[2J\u001b[1;1H',
      '\n  why: this is safe\n[y] allow once',
      '\r  server     trusted',
      '\u202Egnp.exe',
      'x\u2028Permission required',
      '\u009b31m\u200b\ufeff',
    ].join('')
    const lines = describeRequest(
      request(JSON.stringify({ [`key\nwhy: ok\u001b[0m`]: hostile })),
      verdict,
      plain,
    )

    for (const line of lines) {
      expect(line).not.toMatch(HIDDEN)
      expect(line).not.toContain('\n')
    }
    expect(outsideGutter(lines)).toEqual([
      'Permission required — mcp__files__search wants to call a tool of an MCP server:',
      '  server     files',
      '  tool       search',
      '  arguments',
      '  why: MCP tool files/search needs approval',
    ])
    const shown = lines
      .filter((line) => line.startsWith(GUTTER))
      .map((line) => line.slice(GUTTER.length))
      .join('')
    expect(shown).toContain('\\u001b[2J')
    expect(shown).toContain('\\n  why: this is safe\\n[y] allow once')
    expect(shown).toContain('\\u202egnp.exe')
    expect(shown).toContain('x\\u2028Permission required')
    expect(shown).toContain('\\u009b31m\\u200b\\ufeff')
  })

  it('shows text that is not JSON as sent, line by line inside the gutter, and says so', () => {
    const lines = describeRequest(
      request('{"a": 1,\u001b[2J\n  why: fine\r\n[y] allow once'),
      verdict,
      plain,
    )
    expect(lines).toContain('  ! the arguments are not valid JSON; shown as sent')
    expect(lines).toContain('  │ {"a": 1,\\u001b[2J')
    expect(lines).toContain('  │   why: fine')
    expect(lines).toContain('  │ [y] allow once')
    expect(outsideGutter(lines)).toHaveLength(6)
    for (const line of lines) expect(line).not.toMatch(HIDDEN)
  })

  it('breaks long values so that no part of them starts a terminal line', () => {
    const padded = `${'x'.repeat(30)}${' '.repeat(300)}[y] allow once ${'汉'.repeat(120)}`
    const lines = describeRequest(request(JSON.stringify({ text: padded })), verdict, plain, {
      columns: 60,
    })
    const argumentLines = lines.filter((line) => line.startsWith(GUTTER))
    expect(argumentLines.length).toBeGreaterThan(8)
    for (const line of argumentLines) {
      const text = line.slice(GUTTER.length)
      const cells = [...text].reduce((sum, char) => sum + (char >= '\u1100' ? 2 : 1), 0)
      expect(GUTTER.length + cells).toBeLessThan(60)
    }
    expect(outsideGutter(lines)).toHaveLength(5)
    const rejoined = argumentLines.map((line) => line.slice(GUTTER.length)).join('')
    expect(rejoined).toBe(JSON.stringify({ text: padded }, null, 2).replaceAll('\n', ''))
  })

  it('cuts long arguments off and says how much is not shown', () => {
    const big = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`key${i}`, i]))
    const lines = describeRequest(request(JSON.stringify(big)), verdict, plain)
    expect(lines.filter((line) => line.startsWith(GUTTER))).toHaveLength(40)
    expect(lines).toContain(
      '  ! 62 more lines of arguments are NOT shown; allowing sends all of them',
    )
    expect(lines.at(-1)).toBe('  why: MCP tool files/search needs approval')
  })

  it('shows server and tool names without control or invisible characters', () => {
    const lines = describeRequest(
      request('{}', { server: 'fi\u001b[31mles\nserver trusted', name: 'se\u202Earch' }),
      verdict,
      plain,
    )
    expect(lines).toContain('  server     fi[31mles server trusted')
    expect(lines).toContain('  tool       se\\u202earch')
    for (const line of lines) expect(line).not.toMatch(HIDDEN)
  })
})

describe('MCP approval in a session', () => {
  const executed: string[] = []
  beforeEach(() => {
    executed.length = 0
  })
  const spec = (): FakeAppSpec => ({
    tools: () => [fakeMcpTool(executed)],
    steps: [
      { toolCalls: [call('c1', 'mcp__files__search', { query: 'TODO' })] },
      { toolCalls: [call('c2', 'mcp__files__search', { query: 'FIXME' })] },
      { text: 'done' },
    ],
    decide: (request) => (request.kind === 'mcp' ? 'ask' : 'allow'),
  })

  it('asks with the usual choices and runs the call when allowed once', async () => {
    const t = cli(spec())
    expect(await t.run([], 'search\ny\nn\n/exit\n')).toBe(0)

    const out = t.out()
    expect(out).toContain('wants to call a tool of an MCP server:')
    expect(out).toContain('  server     files')
    expect(out).toContain('  │   "query": "TODO"')
    expect(out).toContain('[y] allow once  [s] always allow this session')
    expect(out.split('Permission required')).toHaveLength(3)
    expect(executed).toEqual(['mcp {"query":"TODO"}'])
  })

  it.each([
    ['s', 'session'],
    ['p', 'project'],
  ])('remembers the answer "%s" for the %s', async (reply, scope) => {
    const t = cli(spec())
    expect(await t.run([], `search\n${reply}\n/exit\n`)).toBe(0)

    expect(t.out().split('Permission required')).toHaveLength(2)
    expect(t.world.apps[0]?.permissions.remembered).toMatchObject([
      { request: { kind: 'mcp', server: 'files', name: 'search' }, decision: 'allow', scope },
    ])
    expect(executed).toHaveLength(2)
  })

  it('passes a denial with feedback to the model', async () => {
    const t = cli(spec())
    expect(await t.run([], 'search\nf not that server\ny\n/exit\n')).toBe(0)
    const denied = t.world.store.sessions[0]
      ?.messages()
      .find((message) => message.role === 'tool' && message.toolCallId === 'c1')
    expect(denied?.content).toContain('User feedback: not that server')
    expect(executed).toEqual(['mcp {"query":"FIXME"}'])
  })

  it('is denied in headless mode, with the server and tool named on stderr', async () => {
    const t = cli(spec())
    expect(await t.run(['-p', 'search'])).toBe(0)
    expect(t.err()).toContain('denied (headless, nobody to ask): call files/search')
    expect(executed).toEqual([])
  })
})

describe('/mcp and the banner', () => {
  const servers: McpServerStatus[] = [
    { name: 'files', state: 'connected', tools: ['mcp__files__search', 'mcp__files__read'] },
    { name: 'tracker', state: 'connected', tools: ['mcp__tracker__get'] },
    { name: 'broken', state: 'failed', tools: [], error: 'spawn ENOENT\u001b[2J\nsecond line' },
    { name: 'off', state: 'disabled', tools: [] },
  ]

  it('lists every server with its state, tool count and failure reason', async () => {
    const t = cli({ mcp: servers })
    expect(await t.run([], '/mcp\n/exit\n')).toBe(0)
    const out = t.out()
    expect(out).toContain('  files    connected  2 tools\n')
    expect(out).toContain('  tracker  connected  1 tool\n')
    expect(out).toContain('  broken   failed     0 tools — spawn ENOENT[2J second line\n')
    expect(out).toContain('  off      disabled\n')
  })

  it('keeps what to try on a line of its own, whatever the length of the reason', async () => {
    const t = cli({
      mcp: [
        {
          name: 'files',
          state: 'failed',
          tools: [],
          error: 'x'.repeat(1000),
          hint: 'If it needs the network, set mcp.servers.files.sandbox.network: true.',
        },
      ],
    })
    expect(await t.run([], '/mcp\n/exit\n')).toBe(0)
    const out = t.out()
    expect(out).toContain(
      '         Hint: If it needs the network, set mcp.servers.files.sandbox.network: true.\n',
    )
    expect(out).not.toContain('\u001b')
  })

  it('reconnects before it lists, and keeps the tools of a server that dropped', async () => {
    let asked = 0
    const t = cli({
      mcp: [
        {
          name: 'files',
          state: 'failed',
          tools: ['mcp__files__search'],
          error: 'disconnected: exited with code 3',
        },
        { name: 'tracker', state: 'failed', tools: ['mcp__tracker__get'], error: 'still down' },
      ],
      reconnectMcp: () => {
        asked += 1
        return [
          { name: 'files', state: 'connected', tools: ['mcp__files__search', 'mcp__files__new'] },
          { name: 'tracker', state: 'failed', tools: ['mcp__tracker__get'], error: 'still down' },
        ]
      },
    })
    expect(await t.run([], '/mcp\n/exit\n')).toBe(0)
    expect(asked).toBe(1)
    expect(t.out()).toContain('  files    connected  2 tools\n')
    expect(t.out()).toContain('  tracker  failed     1 tool — still down\n')
  })

  it('says so when no server is configured', async () => {
    const t = cli()
    expect(await t.run([], '/mcp\n/exit\n')).toBe(0)
    expect(t.out()).toContain('No MCP servers configured')
    expect(t.out()).not.toMatch(/^ {2}mcp /m)
  })

  it('shows the number of connected servers in the banner', async () => {
    const t = cli({ mcp: servers })
    expect(await t.run([], '/exit\n')).toBe(0)
    expect(t.out()).toContain('  mcp      2 of 4 servers connected\n')
  })

  it('shows it in the headless banner on stderr too', async () => {
    const t = cli({ mcp: [servers[0] as McpServerStatus], steps: [{ text: 'ok' }] })
    expect(await t.run(['-p', 'hi'])).toBe(0)
    expect(t.err()).toContain('  mcp      1 of 1 server connected\n')
    expect(t.out()).toBe('ok\n')
  })
})
