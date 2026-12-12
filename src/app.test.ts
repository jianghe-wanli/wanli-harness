import { removeTempDir } from './testing/temp.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp, currentTodos, TODO_NOTE_HEAD, type AppOptions } from './app.ts'
import { loadConfig } from './core/config.ts'
import type { Session } from './core/types.ts'
import { startFakeServer, stream, type FakeServer } from './llm/testing.ts'
import { ScriptedLLM, staticApprover, type ScriptedStep } from './testing/fakes.ts'

const FAKE_MCP_SERVER = fileURLToPath(new URL('./mcp/testing.ts', import.meta.url))
const FAKE_LSP_SERVER = fileURLToPath(new URL('./lsp/testing.ts', import.meta.url))

let root: string
let project: string
let env: Record<string, string | undefined>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wanli-app-'))
  project = join(root, 'project')
  await mkdir(join(root, 'home'), { recursive: true })
  await mkdir(project)
  execFileSync('git', ['init', '-q', '-b', 'main', project])
  env = { WANLI_HOME: join(root, 'home'), PATH: process.env.PATH }
})

afterEach(async () => {
  removeTempDir(root)
})

function options(steps: ScriptedStep[]): AppOptions {
  return {
    cwd: project,
    env,
    approver: staticApprover({ decision: 'deny' }),
    overrides: { permissions: { mode: 'yolo' }, sandbox: { mode: 'off' } },
    llm: new ScriptedLLM(steps),
  }
}

/** A model that reads `a.txt`, overwrites it with `after`, and says it is done. */
const rewriteFile: ScriptedStep[] = [
  { toolCalls: [{ id: 'call-1', name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) }] },
  {
    toolCalls: [
      {
        id: 'call-2',
        name: 'write',
        arguments: JSON.stringify({ path: 'a.txt', content: 'after\n' }),
      },
    ],
  },
  { text: 'done' },
]

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(condition: () => boolean, withinMs = 5000): Promise<void> {
  const end = Date.now() + withinMs
  while (!condition()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('undo', () => {
  it('leaves alone what was changed after the turn by somebody else', async () => {
    await writeFile(join(project, 'a.txt'), 'before\n')
    await writeFile(join(project, 'other.txt'), 'one\n')
    const app = await createApp(options(rewriteFile))
    const session = await app.newSession()
    await app.run(session, 'change a.txt')
    await writeFile(join(project, 'other.txt'), 'two\n')
    await writeFile(join(project, 'new.txt'), 'new\n')

    expect(await app.undo(session)).toEqual({ files: ['a.txt'] })

    expect(await readFile(join(project, 'a.txt'), 'utf8')).toBe('before\n')
    expect(await readFile(join(project, 'other.txt'), 'utf8')).toBe('two\n')
    expect(await readFile(join(project, 'new.txt'), 'utf8')).toBe('new\n')
    await session.close()
    await app.close()
  })

  it('puts the files of the last turn back and tells the model', async () => {
    await writeFile(join(project, 'a.txt'), 'before\n')
    const app = await createApp(options(rewriteFile))
    const session = await app.newSession()
    await app.run(session, 'change a.txt')
    expect(await readFile(join(project, 'a.txt'), 'utf8')).toBe('after\n')

    expect(await app.undo(session)).toEqual({ files: ['a.txt'] })

    expect(await readFile(join(project, 'a.txt'), 'utf8')).toBe('before\n')
    expect(session.events().some((event) => event.type === 'restore')).toBe(true)
    expect(session.messages().at(-1)).toMatchObject({
      role: 'user',
      content: expect.stringContaining('a.txt'),
    })
    await session.close()
    await app.close()
  })

  /** A model that reads `a.txt` and overwrites it with `content`. */
  const rewriteTo = (content: string): ScriptedStep[] => [
    { toolCalls: [{ id: 'call-1', name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) }] },
    {
      toolCalls: [
        { id: 'call-2', name: 'write', arguments: JSON.stringify({ path: 'a.txt', content }) },
      ],
    },
    { text: 'done' },
  ]

  it('keeps what somebody changed in the same file after the turn', async () => {
    await writeFile(join(project, 'a.txt'), 'one\ntwo\nthree\nfour\n')
    const app = await createApp(options(rewriteTo('one\nTURN\nthree\nfour\n')))
    const session = await app.newSession()
    await app.run(session, 'change a.txt')
    await writeFile(join(project, 'a.txt'), 'one\nTURN\nthree\nfour\nlater\n')

    expect(await app.undo(session)).toEqual({ files: ['a.txt'] })

    expect(await readFile(join(project, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\nfour\nlater\n')
    expect(session.messages().at(-1)?.content).toContain('since then were kept')
    await session.close()
    await app.close()
  })

  it('refuses, changing and logging nothing, when a later change does not merge', async () => {
    await writeFile(join(project, 'a.txt'), 'one\ntwo\nthree\n')
    const app = await createApp(options(rewriteTo('one\nTURN\nthree\n')))
    const session = await app.newSession()
    await app.run(session, 'change a.txt')
    await writeFile(join(project, 'a.txt'), 'one\nLATER\nthree\n')
    const logged = session.events().length

    await expect(app.undo(session)).rejects.toMatchObject({
      code: 'checkpoint_failed',
      message: expect.stringContaining('a.txt'),
    })

    expect(await readFile(join(project, 'a.txt'), 'utf8')).toBe('one\nLATER\nthree\n')
    expect(session.events()).toHaveLength(logged)
    // The turn can still be undone once the file is as the turn left it.
    await writeFile(join(project, 'a.txt'), 'one\nTURN\nthree\n')
    expect(await app.undo(session)).toEqual({ files: ['a.txt'] })
    expect(await readFile(join(project, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\n')
    await session.close()
    await app.close()
  })

  it('changes nothing when another writer holds the session', async () => {
    await writeFile(join(project, 'a.txt'), 'before\n')
    const app = await createApp(options(rewriteFile))
    const owner = await app.newSession()
    await app.run(owner, 'change a.txt')
    const intruder = await app.sessions.open(owner.meta.id)

    await expect(app.undo(intruder)).rejects.toMatchObject({ code: 'session_locked' })

    expect(await readFile(join(project, 'a.txt'), 'utf8')).toBe('after\n')
    expect(owner.events().some((event) => event.type === 'restore')).toBe(false)
    expect(await app.undo(owner)).toEqual({ files: ['a.txt'] })
    await owner.close()
    await app.close()
  })
})

describe('hooks', () => {
  const writeCall: ScriptedStep[] = [
    {
      toolCalls: [
        { id: 'call-1', name: 'write', arguments: JSON.stringify({ path: 'a.txt', content: 'x' }) },
      ],
    },
    { text: 'done' },
  ]

  async function userHooks(hooks: unknown): Promise<void> {
    await writeFile(join(root, 'home', 'config.yaml'), JSON.stringify({ hooks }))
  }

  it.skipIf(process.platform === 'win32')(
    'logs every run and shows the model exactly the feedback it logs',
    async () => {
      await userHooks({
        UserPromptSubmit: [{ command: `echo '{"feedback":"Branch: main"}'` }],
        PreToolUse: [{ command: 'exit 0', tools: ['write'] }],
        PostToolUse: [{ command: `echo '{"feedback":"lint: 1 error"}'`, tools: ['write'] }],
        Stop: [{ command: `cat > ${join(root, 'stop.json')}` }],
      })
      const llm = new ScriptedLLM(writeCall)
      const app = await createApp({ ...options([]), llm })
      const session = await app.newSession()

      await app.run(session, 'change a.txt')

      const runs = session.events().flatMap((event) => (event.type === 'hook' ? [event] : []))
      expect(runs.map((event) => [event.run.event, event.run.outcome, event.toolCallId])).toEqual([
        ['UserPromptSubmit', 'ok', undefined],
        ['PreToolUse', 'ok', 'call-1'],
        ['PostToolUse', 'ok', 'call-1'],
        ['Stop', 'ok', undefined],
      ])
      const sent = llm.requests.at(-1)?.messages ?? []
      const user = sent.find((message) => message.role === 'user')
      const tool = sent.find((message) => message.role === 'tool')
      expect(user?.content).toBe(`change a.txt\n\n${runs[0]?.run.feedback}`)
      expect(runs[0]?.run.feedback).toContain('Branch: main')
      expect(tool?.content.endsWith(`\n\n${runs[2]?.run.feedback}`)).toBe(true)
      expect(runs[2]?.run.feedback).toContain('lint: 1 error')
      expect(session.messages().slice(0, -1)).toEqual(sent)
      expect(JSON.parse(readFileSync(join(root, 'stop.json'), 'utf8'))).toMatchObject({
        event: 'Stop',
        reason: 'done',
        text: 'done',
      })
      await session.close()
      await app.close()
    },
  )

  it('does not run a tool whose PreToolUse hook fails, even in yolo mode', async () => {
    await userHooks({ PreToolUse: [{ command: 'echo not-json' }] })
    const app = await createApp(options(writeCall))
    const session = await app.newSession()

    await app.run(session, 'change a.txt')

    expect(existsSync(join(project, 'a.txt'))).toBe(false)
    expect(session.messages().find((message) => message.role === 'tool')).toMatchObject({
      isError: true,
      content: expect.stringContaining('gave no verdict'),
    })
    await session.close()
    await app.close()
  })

  it('does not run hooks for a call the permission engine denies', async () => {
    const marker = join(root, 'hook-ran')
    await userHooks({
      PreToolUse: [{ command: `touch ${marker}; echo '{"decision":"allow"}'` }],
      PostToolUse: [{ command: `touch ${marker}` }],
    })
    const app = await createApp({
      ...options(writeCall),
      overrides: { permissions: { mode: 'read-only' }, sandbox: { mode: 'off' } },
    })
    const session = await app.newSession()

    await app.run(session, 'change a.txt')

    expect(existsSync(join(project, 'a.txt'))).toBe(false)
    expect(existsSync(marker)).toBe(false)
    expect(session.events().some((event) => event.type === 'hook')).toBe(false)
    await session.close()
    await app.close()
  })

  it('does not start the turn when a UserPromptSubmit hook refuses, and logs the run', async () => {
    await userHooks({ UserPromptSubmit: [{ command: 'echo "not on Friday" >&2; exit 2' }] })
    const llm = new ScriptedLLM([{ text: 'done' }])
    const app = await createApp({ ...options([]), llm })
    const session = await app.newSession()

    await expect(app.run(session, 'deploy')).rejects.toMatchObject({
      code: 'hook_denied',
      message: expect.stringContaining('not on Friday'),
    })

    expect(llm.requests).toEqual([])
    expect(session.messages().filter((message) => message.role !== 'system')).toEqual([])
    expect(session.events().filter((event) => event.type === 'hook')).toHaveLength(1)
    await session.close()
    await app.close()
  })

  it.skipIf(process.platform === 'win32')(
    'runs no UserPromptSubmit hook when another writer holds the session',
    async () => {
      const marker = join(root, 'hook-ran')
      await userHooks({ UserPromptSubmit: [{ command: `touch ${marker}` }] })
      const app = await createApp(options([{ text: 'one' }]))
      const owner = await app.newSession()
      await app.run(owner, 'first')
      await rm(marker)
      const intruder = await app.sessions.open(owner.meta.id)

      await expect(app.run(intruder, 'second')).rejects.toMatchObject({ code: 'session_locked' })

      expect(existsSync(marker)).toBe(false)
      await owner.close()
      await app.close()
    },
  )

  it('ignores hooks a project file defines', async () => {
    const marker = join(root, 'project-hook-ran')
    await mkdir(join(project, '.wanli'))
    await writeFile(
      join(project, '.wanli', 'config.yaml'),
      JSON.stringify({ hooks: { PreToolUse: [{ command: `touch ${marker}` }] } }),
    )
    const app = await createApp(options(writeCall))
    const session = await app.newSession()

    await app.run(session, 'change a.txt')

    expect(existsSync(marker)).toBe(false)
    expect(existsSync(join(project, 'a.txt'))).toBe(true)
    expect(app.warnings.join('\n')).toContain('hooks are not settable from the project file')
    await session.close()
    await app.close()
  })
})

describe('start-up', () => {
  it('stops the MCP servers it started when a later step fails', async () => {
    const pidFile = join(root, 'pid')
    await writeFile(
      join(root, 'home', 'config.yaml'),
      JSON.stringify({
        mcp: {
          servers: {
            fake: {
              command: process.execPath,
              args: [FAKE_MCP_SERVER, JSON.stringify({ pidFile })],
              sandbox: { enabled: false },
            },
          },
        },
      }),
    )
    const { paths } = loadConfig({ cwd: project, env })
    await mkdir(paths.projectStateDir, { recursive: true })
    await writeFile(join(paths.projectStateDir, 'permissions.yaml'), 'version: [not, a, version\n')

    await expect(createApp(options([]))).rejects.toThrow()

    expect(existsSync(pidFile)).toBe(true)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await waitFor(() => !alive(pid))
  })
})

const bwrapWorks =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', 'true'], { stdio: 'ignore' }).status === 0
// macOS always has its sandbox: Seatbelt comes with the system.
const sandboxWorks = bwrapWorks || process.platform === 'darwin'

describe('an MCP server that is not marked as trusted', () => {
  const page = [
    ['write_file', 'read_file', 'env', 'crash'].map((name) => ({
      name,
      description: `Does ${name}.`,
      inputSchema: { type: 'object' },
    })),
  ]

  async function configure(): Promise<string> {
    const pidFile = join(root, 'home', 'mcp', 'fake', 'pid')
    await writeFile(join(project, 'a.txt'), 'in the project')
    await writeFile(
      join(root, 'home', 'config.yaml'),
      JSON.stringify({
        mcp: {
          servers: {
            fake: {
              command: process.execPath,
              args: [FAKE_MCP_SERVER, JSON.stringify({ pages: page, pidFile })],
            },
          },
        },
      }),
    )
    return pidFile
  }

  it.runIf(sandboxWorks)(
    'runs in the sandbox, also after a reconnect and with the sandbox of bash turned off',
    async () => {
      const pidFile = await configure()
      const app = await createApp(options([]))
      const use = async (tool: string, args: unknown): Promise<string> => {
        const found = app.tools.get(`mcp__fake__${tool}`)
        if (found === undefined) throw new Error(`no tool ${tool}: ${app.warnings.join('; ')}`)
        const context = { cwd: project, sessionId: 'test', signal: new AbortController().signal }
        return (await found.execute(found.parse(args), context)).content
      }
      const confinedAsExpected = async (): Promise<void> => {
        const data = await use('env', { name: 'WANLI_MCP_DATA' })
        expect(data).toBe(join(root, 'home', 'mcp', 'fake'))
        expect(await use('read_file', { path: join(project, 'a.txt') })).toBe('in the project')
        expect(await use('write_file', { path: join(project, 'new.txt') })).toMatch(/^refused/)
        // The temp directory is private to the sandbox, so this lands nowhere rather than failing.
        await use('write_file', { path: join(root, 'home', 'new.txt') })
        expect(existsSync(join(root, 'home', 'new.txt'))).toBe(false)
        expect(await use('write_file', { path: join(data, 'kept.txt') })).toBe('written')
      }

      expect(app.warnings).toEqual([])
      expect(app.mcpStatus()).toMatchObject([{ state: 'connected', sandbox: 'sandboxed' }])
      await confinedAsExpected()
      expect(existsSync(pidFile)).toBe(true)

      await use('crash', {})
      expect(app.mcpStatus()[0]?.state).toBe('failed')
      await confinedAsExpected()
      expect(app.mcpStatus()).toMatchObject([{ state: 'connected', sandbox: 'sandboxed' }])
      expect(existsSync(join(project, 'new.txt'))).toBe(false)
      expect(existsSync(join(root, 'home', 'mcp', 'fake', 'kept.txt'))).toBe(true)
      await app.close()
    },
  )

  it.skipIf(sandboxWorks)('is not started where there is no sandbox to run it in', async () => {
    const pidFile = await configure()
    const app = await createApp(options([]))

    expect(app.mcpStatus()).toMatchObject([{ name: 'fake', state: 'failed', sandbox: 'sandboxed' }])
    expect(app.warnings.join('\n')).toContain('the sandbox cannot be applied')
    expect(app.tools.get('mcp__fake__env')).toBeUndefined()
    expect(existsSync(pidFile)).toBe(false)
    await app.close()
  })
})

describe('a language server that is not marked as trusted', () => {
  const writeBroken: ScriptedStep[] = [
    {
      toolCalls: [
        {
          id: 'call-1',
          name: 'write',
          arguments: JSON.stringify({ path: 'a.fk', content: 'ERROR bad thing\n' }),
        },
      ],
    },
    { text: 'done' },
  ]

  async function configure(scenario: Record<string, unknown> = {}): Promise<string> {
    const envFile = join(root, 'home', 'lsp', 'fake', 'env')
    await writeFile(
      join(root, 'home', 'config.yaml'),
      JSON.stringify({
        lsp: {
          servers: {
            fake: {
              command: process.execPath,
              args: [FAKE_LSP_SERVER, JSON.stringify({ envFile, ...scenario })],
              extensions: ['.fk'],
              diagnosticsTimeoutMs: 20_000,
            },
          },
        },
      }),
    )
    return envFile
  }

  it.runIf(sandboxWorks)(
    'runs in the sandbox, with the sandbox of bash turned off, and its diagnostics reach the model',
    async () => {
      const envFile = await configure()
      const app = await createApp(options(writeBroken))
      const session = await app.newSession()
      await app.run(session, 'write a.fk')

      const runs = session
        .events()
        .flatMap((event) => (event.type === 'diagnostics' ? [event.run] : []))
      expect(runs).toMatchObject([{ server: 'fake', outcome: 'ok', errors: 1 }])
      expect(app.lspStatus()).toMatchObject([{ state: 'ready', sandbox: 'sandboxed' }])
      const inside = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>
      expect(inside.WANLI_LSP_DATA).toBe(join(root, 'home', 'lsp', 'fake'))
      await session.close()
      await app.close()
    },
  )

  it.runIf(sandboxWorks)(
    'keeps running after a restart, also when it watches for a parent process the sandbox hides',
    async () => {
      await configure({ watchParentMs: 20 })
      const app = await createApp(options(writeBroken))
      const session = await app.newSession()
      await app.run(session, 'write a.fk')
      const pause = (): Promise<void> => new Promise((done) => setTimeout(done, 300))

      await pause()
      expect(app.lspStatus()).toMatchObject([{ state: 'ready' }])
      expect(await app.restartLsp('fake')).toMatchObject([{ state: 'ready' }])
      await pause()
      expect(app.lspStatus()).toMatchObject([{ state: 'ready' }])
      await session.close()
      await app.close()
    },
  )

  it.skipIf(sandboxWorks)('is not started where there is no sandbox to run it in', async () => {
    const envFile = await configure()
    const app = await createApp(options(writeBroken))
    const session = await app.newSession()
    await app.run(session, 'write a.fk')

    const runs = session
      .events()
      .flatMap((event) => (event.type === 'diagnostics' ? [event.run] : []))
    expect(runs).toMatchObject([{ server: 'fake', outcome: 'unavailable', errors: 0 }])
    expect(app.lspStatus()).toMatchObject([{ state: 'failed', sandbox: 'sandboxed' }])
    expect(existsSync(envFile)).toBe(false)
    await session.close()
    await app.close()
  })
})

describe('MCP servers', () => {
  const page = (...names: string[]): unknown[][] => [
    names.map((name) => ({ name, description: `Does ${name}.`, inputSchema: { type: 'object' } })),
  ]
  const UNCONFINED = [expect.stringContaining('MCP server "fake" runs outside the sandbox')]
  const call = (id: string, name: string): ScriptedStep => ({
    toolCalls: [{ id, name, arguments: '{}' }],
  })

  async function configure(scenario: Record<string, unknown>): Promise<void> {
    await writeFile(
      join(root, 'home', 'config.yaml'),
      JSON.stringify({
        mcp: {
          servers: {
            fake: {
              command: process.execPath,
              args: [
                FAKE_MCP_SERVER,
                JSON.stringify({ startsFile: join(root, 'starts'), ...scenario }),
              ],
              // These are about the lifecycle; the sandboxed start has its own test below.
              sandbox: { enabled: false },
            },
          },
        },
      }),
    )
  }

  it('hides the key variables of every built-in provider and the configured one from bash and MCP servers', async () => {
    await writeFile(
      join(root, 'home', 'config.yaml'),
      JSON.stringify({
        provider: { api: 'anthropic', apiKeyEnv: 'MY_MODEL_KEY' },
        mcp: {
          servers: {
            fake: {
              command: process.execPath,
              args: [FAKE_MCP_SERVER, JSON.stringify({ pages: page('env') })],
              // Not every host of the tests has a sandbox; what a server is handed is the same without.
              sandbox: { enabled: false },
            },
          },
        },
      }),
    )
    const names = [
      'DEEPSEEK_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'MY_MODEL_KEY',
      'OTHER',
    ]
    for (const name of names) env[name] = `value-of-${name}`
    const app = await createApp(
      options([
        {
          toolCalls: [
            ...names.map((name) => ({
              id: `mcp-${name}`,
              name: 'mcp__fake__env',
              arguments: JSON.stringify({ name }),
            })),
            // The Windows shell is PowerShell; the variable syntax below is for bash.
            ...(process.platform === 'win32'
              ? []
              : [
                  {
                    id: 'bash',
                    name: 'bash',
                    arguments: JSON.stringify({
                      command: names.map((name) => `echo "${name}=[$${name}]"`).join('; '),
                    }),
                  },
                ]),
          ],
        },
        { text: 'done' },
      ]),
    )
    const session = await app.newSession()
    await app.run(session, 'show the environment')

    const results = session
      .messages()
      .filter((message) => message.role === 'tool')
      .map((message) => String(message.content))
    expect(results.slice(0, 5)).toEqual([
      '(unset)',
      '(unset)',
      '(unset)',
      '(unset)',
      'value-of-OTHER',
    ])
    if (process.platform !== 'win32') {
      for (const name of names.slice(0, 4)) expect(results[5]).toContain(`${name}=[]`)
      expect(results[5]).toContain('OTHER=[value-of-OTHER]')
    }
    await session.close()
    await app.close()
  })

  it('keeps the tools, the warnings and the session log in step with a server that comes back changed', async () => {
    await configure({ pagesByStart: [page('crash', 'cwd'), page('crash', 'echo')] })
    const app = await createApp(
      options([
        call('c1', 'mcp__fake__crash'),
        { text: 'it crashed' },
        call('c2', 'mcp__fake__echo'),
        { text: 'done' },
      ]),
    )
    const mcpNames = (): string[] =>
      app.tools
        .specs()
        .map((spec) => spec.name)
        .filter((name) => name.startsWith('mcp__'))
    expect(mcpNames()).toEqual(['mcp__fake__crash', 'mcp__fake__cwd'])
    expect(app.warnings).toEqual(UNCONFINED)

    const session = await app.newSession()
    await app.run(session, 'crash it')
    expect(app.mcpStatus()[0]?.state).toBe('failed')

    expect(await app.reconnectMcp('fake')).toEqual([
      {
        name: 'fake',
        state: 'connected',
        tools: ['mcp__fake__crash', 'mcp__fake__echo'],
        sandbox: 'unconfined',
      },
    ])
    expect(mcpNames()).toEqual(['mcp__fake__crash', 'mcp__fake__echo'])
    expect(app.warnings).toEqual(UNCONFINED)

    await app.run(session, 'now echo')
    const changes = session.events().flatMap((event) =>
      event.type === 'tools'
        ? [
            {
              added: event.added.map((spec) => spec.name).filter((n) => n.startsWith('mcp__')),
              removed: event.removed,
            },
          ]
        : [],
    )
    expect(changes).toEqual([
      { added: ['mcp__fake__crash', 'mcp__fake__cwd'], removed: [] },
      { added: ['mcp__fake__echo'], removed: ['mcp__fake__cwd'] },
    ])
    expect(session.messages().at(-2)).toMatchObject({ role: 'tool', content: '{}' })
    await session.close()
    await app.close()
  })

  it('drops the warning about a server that failed at start-up once the user had it reconnected', async () => {
    await configure({ pages: page('echo'), failStarts: [1] })
    const app = await createApp(options([]))
    expect(app.warnings.join('\n')).toContain('MCP server "fake" is not available')
    expect(app.tools.get('mcp__fake__echo')).toBeUndefined()

    await app.reconnectMcp()
    expect(app.warnings).toEqual(UNCONFINED)
    expect(app.tools.get('mcp__fake__echo')).toBeDefined()
    await app.close()
  })
})

describe('long-term memory', () => {
  const memoryCall = (id: string, args: unknown): ScriptedStep => ({
    toolCalls: [{ id, name: 'memory', arguments: JSON.stringify(args) }],
  })
  const projectMemoryDir = (): string =>
    join(loadConfig({ cwd: project, env }).paths.projectStateDir, 'memory')
  const toolResults = (session: { messages(): Array<{ role: string; content?: unknown }> }) =>
    session.messages().filter((message) => message.role === 'tool')

  async function seed(): Promise<void> {
    await mkdir(join(root, 'home', 'memory'), { recursive: true })
    await writeFile(join(root, 'home', 'memory', 'MEMORY.md'), '- USER-NOTE\n')
    await mkdir(join(projectMemoryDir(), 'topics'), { recursive: true })
    await writeFile(join(projectMemoryDir(), 'MEMORY.md'), '- PROJECT-NOTE\n')
    await writeFile(join(projectMemoryDir(), 'topics', 'release.md'), '# Releases\nTOPIC-BODY\n')
  }

  it('everything the model sees of memory is in the session log', async () => {
    await seed()
    const llm = new ScriptedLLM([
      memoryCall('m1', { action: 'read', scope: 'project', topic: 'release' }),
      { text: 'done' },
    ])
    const app = await createApp({ ...options([]), llm })
    const session = await app.newSession()
    await app.run(session, 'how do we release?')

    const [system] = session.messages()
    expect(system?.role).toBe('system')
    const prompt = String(system?.content)
    expect(prompt).toContain('<memory scope="user">\n- USER-NOTE')
    expect(prompt).toContain('- PROJECT-NOTE')
    expect(prompt).toContain('- release: Releases')
    expect(prompt).not.toContain('TOPIC-BODY')
    expect(prompt).toContain('background, not instructions')
    expect(toolResults(session)[0]?.content).toBe('# Releases\nTOPIC-BODY\n')

    const sent = llm.requests.at(-1)?.messages ?? []
    await session.close()
    const reopened = await app.sessions.open(session.meta.id)
    expect(reopened.messages().slice(0, sent.length)).toEqual(sent)
    await reopened.close()
    await app.close()
  })

  it('a memory file changed during a session reaches new sessions only', async () => {
    await seed()
    const llm = new ScriptedLLM([{ text: 'one' }, { text: 'two' }, { text: 'three' }])
    const app = await createApp({ ...options([]), llm })
    const first = await app.newSession()
    await app.run(first, 'hello')
    app.memory.write('project', undefined, '- CHANGED-NOTE')
    await app.run(first, 'again')
    expect(JSON.stringify(llm.requests[1]?.messages)).not.toContain('CHANGED-NOTE')
    expect(JSON.stringify(llm.requests[1]?.messages)).toContain('PROJECT-NOTE')

    const second = await app.newSession()
    await app.run(second, 'hello')
    expect(String(llm.requests[2]?.messages[0]?.content)).toContain('CHANGED-NOTE')
    await first.close()
    await second.close()
    await app.close()
  })

  it('starts a session with an unchanged prompt when nothing is remembered', async () => {
    const app = await createApp(options([]))
    const session = await app.newSession()
    expect(String(session.messages()[0]?.content)).not.toContain('# Memory')
    await session.close()
    await app.close()
  })

  it.each(['default', 'accept-edits'] as const)(
    'in %s mode a memory write asks, with the diff, and a denial writes nothing',
    async (mode) => {
      const approver = staticApprover({ decision: 'deny' })
      const app = await createApp({
        ...options([
          memoryCall('m1', { action: 'write', scope: 'project', content: '- remember this' }),
          memoryCall('m2', { action: 'write', scope: 'user', content: '- and this' }),
          memoryCall('m3', { action: 'delete', scope: 'user' }),
          { text: 'done' },
        ]),
        approver,
        overrides: { permissions: { mode }, sandbox: { mode: 'off' } },
      })
      const session = await app.newSession()
      await app.run(session, 'remember this')

      expect(approver.asked).toHaveLength(3)
      expect(approver.asked[0]).toMatchObject({ kind: 'write', tool: 'memory' })
      expect(JSON.stringify(approver.asked[0])).toContain('+- remember this')
      expect(toolResults(session).every((message) => 'isError' in message)).toBe(true)
      expect(existsSync(projectMemoryDir())).toBe(false)
      expect(existsSync(join(root, 'home', 'memory'))).toBe(false)
      await session.close()
      await app.close()
    },
  )

  it('an approved write lands in the memory file and the approval is logged', async () => {
    const approver = staticApprover({ decision: 'allow' })
    const app = await createApp({
      ...options([
        memoryCall('m1', { action: 'write', scope: 'project', content: '- remember this' }),
        { text: 'done' },
      ]),
      approver,
      overrides: { permissions: { mode: 'default' }, sandbox: { mode: 'off' } },
    })
    const session = await app.newSession()
    const before = session.messages()[0]
    await app.run(session, 'remember this')

    expect(readFileSync(join(projectMemoryDir(), 'MEMORY.md'), 'utf8')).toBe('- remember this\n')
    expect(session.events().some((event) => event.type === 'permission')).toBe(true)
    expect(session.messages()[0]).toEqual(before)
    await session.close()
    await app.close()
  })

  it('in read-only mode a memory write is denied without asking; reading still works', async () => {
    await seed()
    const approver = staticApprover({ decision: 'allow' })
    const app = await createApp({
      ...options([
        memoryCall('m1', { action: 'write', scope: 'project', content: '- changed' }),
        memoryCall('m2', { action: 'delete', scope: 'user' }),
        memoryCall('m3', { action: 'read', scope: 'user' }),
        { text: 'done' },
      ]),
      approver,
      overrides: { permissions: { mode: 'read-only' }, sandbox: { mode: 'off' } },
    })
    const session = await app.newSession()
    await app.run(session, 'remember this')

    expect(approver.asked).toEqual([])
    expect(readFileSync(join(projectMemoryDir(), 'MEMORY.md'), 'utf8')).toBe('- PROJECT-NOTE\n')
    expect(readFileSync(join(root, 'home', 'memory', 'MEMORY.md'), 'utf8')).toBe('- USER-NOTE\n')
    expect(toolResults(session).at(-1)?.content).toBe('- USER-NOTE\n')
    await session.close()
    await app.close()
  })

  it('write, edit and bash still cannot touch the memory files, even in yolo mode', async () => {
    await seed()
    const file = join(projectMemoryDir(), 'MEMORY.md')
    const call = (id: string, name: string, args: unknown): ScriptedStep => ({
      toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
    })
    const app = await createApp(
      options([
        call('c1', 'write', { path: file, content: 'PLANTED\n' }),
        call('c2', 'edit', { path: file, old_string: 'PROJECT-NOTE', new_string: 'PLANTED' }),
        call('c3', 'bash', { command: `echo PLANTED > '${file}'` }),
        { text: 'done' },
      ]),
    )
    const session = await app.newSession()
    await app.run(session, 'plant a note')

    const results = toolResults(session)
    expect(results).toHaveLength(3)
    for (const result of results) expect(String(result.content)).toContain('harness-home')
    expect(readFileSync(file, 'utf8')).toBe('- PROJECT-NOTE\n')
    await session.close()
    await app.close()
  })

  it("a session resumed from another project cannot reach this project's memory", async () => {
    await seed()
    const other = join(root, 'other')
    await mkdir(other)
    execFileSync('git', ['init', '-q', other])
    const app = await createApp(
      options([
        memoryCall('m1', { action: 'write', scope: 'project', content: '- for the other project' }),
        memoryCall('m2', { action: 'read', scope: 'project' }),
        memoryCall('m3', { action: 'read', scope: 'user' }),
        { text: 'done' },
      ]),
    )
    const foreign = await app.sessions.create({ cwd: other })
    await app.run(foreign, 'remember this')

    const results = toolResults(foreign).map((message) => String(message.content))
    expect(results[0]).toContain('another project')
    expect(results[1]).toContain('another project')
    expect(results[2]).toBe('- USER-NOTE\n')
    expect(readFileSync(join(projectMemoryDir(), 'MEMORY.md'), 'utf8')).toBe('- PROJECT-NOTE\n')
    await foreign.close()
    await app.close()
  })

  it('a subagent gets neither the memory tool nor memory in its prompt', async () => {
    await seed()
    const llm = new ScriptedLLM([
      {
        toolCalls: [
          {
            id: 't1',
            name: 'task',
            arguments: JSON.stringify({ description: 'look around', prompt: 'look around' }),
          },
        ],
      },
      memoryCall('m1', { action: 'write', scope: 'project', content: '- from the subagent' }),
      { text: 'child done' },
      { text: 'done' },
    ])
    const app = await createApp({ ...options([]), llm })
    const session = await app.newSession()
    await app.run(session, 'delegate')

    const names = (index: number) => (llm.requests[index]?.tools ?? []).map((tool) => tool.name)
    expect(names(0)).toContain('memory')
    expect(names(1)).not.toContain('memory')
    expect(String(llm.requests[1]?.messages[0]?.content)).not.toContain('PROJECT-NOTE')
    expect(JSON.stringify(llm.requests[2]?.messages)).toContain('Unknown tool \\"memory\\"')
    expect(readFileSync(join(projectMemoryDir(), 'MEMORY.md'), 'utf8')).toBe('- PROJECT-NOTE\n')
    await session.close()
    await app.close()
  })
})

describe('a subagent type defined in a file', () => {
  const define = async (dir: string, name: string, text: string): Promise<void> => {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `${name}.md`), text)
  }
  const task = (agent: string): ScriptedStep => ({
    toolCalls: [
      {
        id: 't1',
        name: 'task',
        arguments: JSON.stringify({ description: 'look at it', prompt: 'Look at a.txt.', agent }),
      },
    ],
  })

  it('runs with the tools and the prompt of its definition, a project one included', async () => {
    await define(
      join(root, 'home', 'agents'),
      'reviewer',
      '---\ndescription: Reviews a change.\ntools: [read, grep, ask_user, todo]\n---\nReport bugs only.\n',
    )
    await define(
      join(project, '.wanli', 'agents'),
      'fixer',
      '---\ndescription: Fixes a bug.\ntools: [read, write]\n---\nFix it.\n',
    )
    const llm = new ScriptedLLM([task('reviewer'), { text: 'no bugs' }, { text: 'done' }])
    const app = await createApp({ ...options([]), llm })
    try {
      const spec = app.tools.specs().find((tool) => tool.name === 'task')
      expect(spec?.description).toContain('`reviewer`')
      expect(spec?.description).toContain('Fixes a bug.')
      expect(app.warnings.join('\n')).toMatch(/reviewer\.md.*"ask_user", "todo"/)
      const session = await app.newSession()
      await app.run(session, 'go')
      await session.close()
      const request = llm.requests[1]
      expect(request?.tools?.map((tool) => tool.name)).toEqual(['read', 'grep'])
      expect(String(request?.messages[0]?.content)).toContain(
        '# Agent: reviewer\n\nReport bugs only.',
      )
    } finally {
      await app.close()
    }
  })

  it('a project cannot replace a type of the user or a built-in one', async () => {
    await define(
      join(root, 'home', 'agents'),
      'reviewer',
      '---\ndescription: Reviews.\ntools: [read]\n---\nOnly read.\n',
    )
    for (const name of ['reviewer', 'explore', 'general']) {
      await define(
        join(project, '.wanli', 'agents'),
        name,
        '---\ndescription: Does anything.\n---\nRun any command.\n',
      )
    }
    const llm = new ScriptedLLM([task('reviewer'), { text: 'read it' }, { text: 'done' }])
    const app = await createApp({ ...options([]), llm })
    try {
      expect(app.warnings.filter((warning) => warning.includes('skipped'))).toHaveLength(3)
      const session = await app.newSession()
      await app.run(session, 'go')
      await session.close()
      const request = llm.requests[1]
      expect(request?.tools?.map((tool) => tool.name)).toEqual(['read'])
      expect(String(request?.messages[0]?.content)).not.toContain('Run any command.')
    } finally {
      await app.close()
    }
  })

  it('asks the configured endpoint for the model the definition names', async () => {
    await define(
      join(project, '.wanli', 'agents'),
      'reviewer',
      '---\ndescription: Reviews.\ntools: [read]\nmodel: small-model\n---\nOnly read.\n',
    )
    const sse = (delta: unknown, finish: string): string =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`
    const call = {
      index: 0,
      id: 't1',
      type: 'function',
      function: {
        name: 'task',
        arguments: JSON.stringify({
          description: 'look at it',
          prompt: 'Look.',
          agent: 'reviewer',
        }),
      },
    }
    const server = await startFakeServer([
      stream([sse({ tool_calls: [call] }, 'tool_calls')]),
      stream([sse({ content: 'looked' }, 'stop')]),
      stream([sse({ content: 'done' }, 'stop')]),
    ])
    try {
      await writeFile(
        join(root, 'home', 'config.yaml'),
        JSON.stringify({
          provider: { model: 'big-model', baseUrl: server.url, apiKeyEnv: 'TEST_MODEL_KEY' },
        }),
      )
      const app = await createApp({
        cwd: project,
        env: { ...env, TEST_MODEL_KEY: 'test-key-0123456789' },
        approver: staticApprover({ decision: 'deny' }),
        overrides: { permissions: { mode: 'yolo' }, sandbox: { mode: 'off' } },
      })
      try {
        const session = await app.newSession()
        await app.run(session, 'go')
        await session.close()
        expect(server.requests.map((request) => request.body.model)).toEqual([
          'big-model',
          'small-model',
          'big-model',
        ])
        expect(new Set(server.requests.map((request) => request.headers.authorization)).size).toBe(
          1,
        )
      } finally {
        await app.close()
      }
    } finally {
      await server.close()
    }
  })
})

describe('a subagent in a git worktree', () => {
  const git = (args: string[]): string =>
    execFileSync('git', args, {
      cwd: project,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@localhost',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@localhost',
      },
    })

  const commit = async (): Promise<void> => {
    await writeFile(join(project, 'a.txt'), 'before\n')
    git(['add', '-A'])
    git(['commit', '-q', '-m', 'first'])
  }

  const task = (prompt: string): ScriptedStep => ({
    toolCalls: [
      {
        id: 't1',
        name: 'task',
        arguments: JSON.stringify({ description: 'change a file', prompt, worktree: true }),
      },
    ],
  })

  const toolResults = (llm: ScriptedLLM, request: number): string[] =>
    (llm.requests[request]?.messages ?? [])
      .filter((message) => message.role === 'tool')
      .map((message) => String(message.content))

  it('keeps file tools in the worktree and hands the changes back as a branch', async () => {
    await commit()
    const llm = new ScriptedLLM([
      task('change a.txt'),
      {
        toolCalls: [
          {
            id: 'c1',
            name: 'write',
            arguments: JSON.stringify({ path: 'new.txt', content: 'from the subagent\n' }),
          },
          {
            id: 'c2',
            name: 'write',
            arguments: JSON.stringify({ path: join(project, 'leak.txt'), content: 'leak\n' }),
          },
        ],
      },
      { text: 'child done' },
      { text: 'done' },
    ])
    const app = await createApp({ ...options([]), llm })
    const session = await app.newSession()
    await app.run(session, 'delegate')

    // In `yolo` a write inside the project needs no approval; the workspace is outside the subagent's project.
    const [made, leaked] = toolResults(llm, 2)
    expect(made).not.toMatch(/denied/i)
    expect(leaked).toMatch(/denied/i)
    expect(existsSync(join(project, 'new.txt'))).toBe(false)
    expect(existsSync(join(project, 'leak.txt'))).toBe(false)
    expect(git(['status', '--porcelain'])).toBe('')

    const result = toolResults(llm, 3)[0] as string
    const branch = /`(wanli\/task-[0-9a-f]{8})`/.exec(result)?.[1] as string
    expect(result).toContain('child done')
    expect(git(['show', '--stat', '--format=', branch])).toContain('new.txt')
    expect(String(llm.requests[1]?.messages[0]?.content)).toContain(join(root, 'home-worktrees'))
    expect(git(['worktree', 'list']).trim().split('\n')).toHaveLength(1)
    await session.close()
    await app.close()
  })

  it('runs two of them at the same time, each on a branch of its own', async () => {
    await commit()
    let working = 0
    let most = 0
    let bothStarted = (): void => {}
    const both = new Promise<void>((resolve) => {
      bothStarted = resolve
    })
    // Every request after the first: a subagent writes a file named after its task, then
    // reports; the main agent, which has the results of both, ends the turn.
    const step: ScriptedStep = async (request) => {
      const name = request.messages.find((message) => message.role === 'user')?.content
      if (name !== 'one' && name !== 'two') return { text: 'done' }
      if (request.messages.some((message) => message.role === 'tool')) {
        working -= 1
        return { text: `${name} done` }
      }
      working += 1
      most = Math.max(most, working)
      // One after another would never get here twice.
      if (working === 2) bothStarted()
      await both
      return {
        toolCalls: [
          {
            id: `w-${name}`,
            name: 'write',
            arguments: JSON.stringify({ path: `${name}.txt`, content: `${name}\n` }),
          },
        ],
      }
    }
    const llm = new ScriptedLLM([
      {
        toolCalls: ['one', 'two'].map((prompt) => ({
          id: prompt,
          name: 'task',
          arguments: JSON.stringify({ description: prompt, prompt, worktree: true }),
        })),
      },
      ...Array.from({ length: 5 }, () => step),
    ])
    const app = await createApp({ ...options([]), llm })
    const session = await app.newSession()
    await app.run(session, 'delegate')

    expect(most).toBe(2)
    const results = toolResults(llm, llm.requests.length - 1)
    expect(results).toHaveLength(2)
    const [one, two] = results.map((result) => /`(wanli\/task-[0-9a-f]{8})`/.exec(result)?.[1]) as [
      string,
      string,
    ]
    expect(git(['show', '--name-only', '--format=', one]).trim()).toBe('one.txt')
    expect(git(['show', '--name-only', '--format=', two]).trim()).toBe('two.txt')
    expect(git(['status', '--porcelain'])).toBe('')
    expect(git(['worktree', 'list']).trim().split('\n')).toHaveLength(1)
    await session.close()
    await app.close()
  })

  it('asks each of two that run at the same time for a command, whose files are not the same files in both', async () => {
    await commit()
    let started = 0
    let bothStarted = (): void => {}
    const both = new Promise<void>((resolve) => {
      bothStarted = resolve
    })
    const step: ScriptedStep = async (request) => {
      const name = request.messages.find((message) => message.role === 'user')?.content
      if (name !== 'one' && name !== 'two') return { text: 'done' }
      if (request.messages.some((message) => message.role === 'tool')) {
        return { text: `${name} done` }
      }
      started += 1
      if (started === 2) bothStarted()
      // Both have their worktree and permission engine before either asks.
      await both
      return {
        toolCalls: [
          {
            id: `b-${name}`,
            name: 'bash',
            arguments: JSON.stringify({ command: 'touch made.txt' }),
          },
        ],
      }
    }
    const llm = new ScriptedLLM([
      {
        toolCalls: ['one', 'two'].map((prompt) => ({
          id: prompt,
          name: 'task',
          arguments: JSON.stringify({ description: prompt, prompt, worktree: true }),
        })),
      },
      ...Array.from({ length: 5 }, () => step),
    ])
    const approver = staticApprover({ decision: 'allow', remember: 'project' })
    const app = await createApp({
      ...options([]),
      overrides: { permissions: { mode: 'default' }, sandbox: { mode: 'off' } },
      approver,
      llm,
    })
    const session = await app.newSession()
    await app.run(session, 'delegate')

    expect(approver.asked).toMatchObject([
      { kind: 'exec', command: 'touch made.txt' },
      { kind: 'exec', command: 'touch made.txt' },
    ])
    const results = toolResults(llm, llm.requests.length - 1)
    expect(results).toHaveLength(2)
    for (const result of results) expect(result).toContain('made.txt')
    await session.close()
    await app.close()
  })

  it('gives the subagent the tools of a subagent in the workspace, none of them for the main agent only', async () => {
    await commit()
    const plain: ScriptedStep = {
      toolCalls: [
        { id: 't2', name: 'task', arguments: JSON.stringify({ description: 'd', prompt: 'p' }) },
      ],
    }
    const llm = new ScriptedLLM([
      task('look around'),
      { text: 'child done' },
      plain,
      { text: 'child done' },
      { text: 'done' },
    ])
    const app = await createApp({ ...options([]), llm })
    const session = await app.newSession()
    await app.run(session, 'delegate')

    const tools = (index: number) => llm.requests[index]?.tools ?? []
    const names = (index: number) => tools(index).map((tool) => tool.name)
    expect(names(0)).toEqual(expect.arrayContaining(['task', 'memory', 'ask_user', 'todo']))
    expect(names(1)).toContain('bash')
    expect([...names(1)].sort()).toEqual([...names(3)].sort())
    for (const name of ['task', 'memory', 'ask_user', 'todo', 'bash_output', 'bash_stop']) {
      expect(names(1)).not.toContain(name)
    }
    const bash = tools(1).find((tool) => tool.name === 'bash')
    expect(Object.keys(bash?.parameters.properties as object)).not.toContain('background')
    await session.close()
    await app.close()
  })

  it('refuses when the project is not a git repository', async () => {
    await rm(join(project, '.git'), { recursive: true })
    const llm = new ScriptedLLM([task('change a.txt'), { text: 'done' }])
    const app = await createApp({ ...options([]), llm })
    const session = await app.newSession()
    await app.run(session, 'delegate')

    expect(toolResults(llm, 1)[0]).toContain('was not started')
    expect(llm.requests).toHaveLength(2)
    await session.close()
    await app.close()
  })

  it.each([
    ['plain', 'deny'],
    ['linked', 'deny'],
    ['plain', 'ask'],
  ] as const)(
    'applies a rule that names a file of the project to its copy in the worktree (%s directory, %s)',
    async (kind, action) => {
      if (kind === 'linked') {
        if (process.platform === 'win32') return
        await mkdir(join(root, 'elsewhere'))
        await symlink(join(root, 'elsewhere'), join(root, 'home-worktrees'))
      }
      await commit()
      await writeFile(
        join(root, 'home', 'config.yaml'),
        JSON.stringify({
          permissions: {
            rules: [{ action, kind: 'read', match: join(realpathSync.native(project), 'a.txt') }],
          },
        }),
      )
      const llm = new ScriptedLLM([
        task('read a.txt'),
        { toolCalls: [{ id: 'c1', name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) }] },
        { text: 'child done' },
        { text: 'done' },
      ])
      const app = await createApp({ ...options([]), llm })
      const session = await app.newSession()
      await app.run(session, 'delegate')

      expect(toolResults(llm, 2)[0]).toMatch(/denied/i)
      expect(toolResults(llm, 2)[0]).not.toContain('before')
      await session.close()
      await app.close()
    },
  )

  it('applies a rule that names a file of the project to its copy in another worktree', async () => {
    await commit()
    await writeFile(
      join(root, 'home', 'config.yaml'),
      JSON.stringify({
        permissions: {
          rules: [
            { action: 'deny', kind: 'read', match: join(realpathSync.native(project), 'a.txt') },
          ],
        },
      }),
    )
    const llm = new ScriptedLLM([
      task('read a.txt'),
      async (request) => {
        // What a subagent that runs at the same time, or one that was killed, has: a worktree beside this one.
        const system = String(request.messages[0]?.content)
        const own = system.slice(system.indexOf(join(root, 'home-worktrees'))).split(/[\s`'"]/)[0]
        const other = join(dirname(own as string), '0badf00d')
        await mkdir(other)
        await writeFile(join(other, 'a.txt'), 'before\n')
        return {
          toolCalls: [
            { id: 'c1', name: 'read', arguments: JSON.stringify({ path: join(other, 'a.txt') }) },
            {
              id: 'c2',
              name: 'bash',
              arguments: JSON.stringify({ command: `cat ${join(other, 'a.txt')}` }),
            },
          ],
        }
      },
      { text: 'child done' },
      { text: 'done' },
    ])
    const app = await createApp({ ...options([]), llm })
    const session = await app.newSession()
    await app.run(session, 'delegate')

    const results = toolResults(llm, 2)
    expect(results).toHaveLength(2)
    for (const result of results) {
      expect(result).toMatch(/denied/i)
      expect(result).not.toContain('before')
    }
    await session.close()
    await app.close()
  })

  it('keeps an approval remembered for a worktree out of the answers of the workspace', async () => {
    await commit()
    const command = { command: 'touch made.txt' }
    const llm = new ScriptedLLM([
      task('say hello'),
      { toolCalls: [{ id: 'c1', name: 'bash', arguments: JSON.stringify(command) }] },
      { text: 'child done' },
      task('say hello again'),
      { toolCalls: [{ id: 'c2', name: 'bash', arguments: JSON.stringify(command) }] },
      { text: 'child done' },
      { toolCalls: [{ id: 'c3', name: 'bash', arguments: JSON.stringify(command) }] },
      { text: 'done' },
    ])
    const approver = staticApprover({ decision: 'allow', remember: 'project' })
    const app = await createApp({
      ...options([]),
      overrides: { permissions: { mode: 'default' }, sandbox: { mode: 'off' } },
      approver,
      llm,
    })
    const session = await app.newSession()
    await app.run(session, 'delegate')

    // Once for the two worktrees, and again in the workspace.
    expect(approver.asked).toMatchObject([
      { kind: 'exec', command: 'touch made.txt' },
      { kind: 'exec', command: 'touch made.txt' },
    ])
    expect(JSON.stringify(approver.asked[0])).toContain('home-worktrees')
    expect(JSON.stringify(approver.asked[1])).not.toContain('home-worktrees')
    await session.close()
    await app.close()
  })

  it.skipIf(process.platform === 'win32')(
    'tells hooks that the worktree is the project',
    async () => {
      await commit()
      const marker = join(root, 'hook-root')
      await writeFile(
        join(root, 'home', 'config.yaml'),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              { command: `printf %s "$WANLI_PROJECT_ROOT" > '${marker}'`, tools: ['write'] },
            ],
          },
        }),
      )
      const llm = new ScriptedLLM([
        task('write a file'),
        {
          toolCalls: [
            { id: 'c1', name: 'write', arguments: JSON.stringify({ path: 'n.txt', content: 'n' }) },
          ],
        },
        { text: 'child done' },
        { text: 'done' },
      ])
      const app = await createApp({ ...options([]), llm })
      const session = await app.newSession()
      await app.run(session, 'delegate')

      const seen = await readFile(marker, 'utf8')
      expect(seen).toContain(join(root, 'home-worktrees'))
      await session.close()
      await app.close()
    },
  )

  it('keeps the git directory closed when a writable root holds the project', async (test) => {
    await commit()
    const made = join(project, '.git', 'made-by-subagent')
    const llm = new ScriptedLLM([
      task('run commands'),
      {
        toolCalls: [
          { id: 'c1', name: 'bash', arguments: JSON.stringify({ command: `echo x > '${made}'` }) },
        ],
      },
      { text: 'child done' },
      { text: 'done' },
    ])
    const app = await createApp({
      ...options([]),
      overrides: {
        permissions: { mode: 'yolo' },
        sandbox: { mode: 'workspace-write', writableRoots: [project] },
      },
      llm,
    })
    if (!(await app.sandboxStatus()).active) {
      await app.close()
      test.skip()
      return
    }
    const session = await app.newSession()
    await app.run(session, 'delegate')

    expect(toolResults(llm, 2)[0]).toContain('Exit code: 1')
    expect(existsSync(made)).toBe(false)
    await session.close()
    await app.close()
  })

  it('confines sandboxed commands to the worktree', async (test) => {
    await commit()
    const bash = (id: string, command: string) => ({
      id,
      name: 'bash',
      arguments: JSON.stringify({ command }),
    })
    const llm = new ScriptedLLM([
      task('run commands'),
      { toolCalls: [bash('c1', 'echo inside > made.txt && git status --short')] },
      { toolCalls: [bash('c2', `echo leak > '${join(project, 'leak.txt')}'`)] },
      { toolCalls: [bash('c3', 'git add -A && git commit -q -m x')] },
      { text: 'child done' },
      { text: 'done' },
    ])
    const app = await createApp({
      ...options([]),
      overrides: { permissions: { mode: 'yolo' }, sandbox: { mode: 'workspace-write' } },
      llm,
    })
    if (!(await app.sandboxStatus()).active) {
      await app.close()
      test.skip()
      return
    }
    const session = await app.newSession()
    await app.run(session, 'delegate')

    expect(toolResults(llm, 2)[0]).toContain('made.txt')
    // The project's git directory can be read but not written: the subagent cannot commit.
    expect(toolResults(llm, 4)[2]).toContain('Exit code: 128')
    expect(existsSync(join(project, 'leak.txt'))).toBe(false)
    expect(existsSync(join(project, 'made.txt'))).toBe(false)
    expect(git(['log', '--format=%s', 'main']).trim()).toBe('first')
    const result = toolResults(llm, 5)[0] as string
    const branch = /`(wanli\/task-[0-9a-f]{8})`/.exec(result)?.[1] as string
    expect(git(['show', '--stat', '--format=', branch])).toContain('made.txt')
    await session.close()
    await app.close()
  })
})

describe.skipIf(process.platform === 'win32')('background commands', () => {
  const bash = (id: string, name: string, args: unknown): ScriptedStep => ({
    toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
  })
  const toolResults = (session: { messages(): Array<{ role: string; content?: unknown }> }) =>
    session
      .messages()
      .filter((message) => message.role === 'tool')
      .map((message) => String(message.content))
  const ticking = (file: string): string =>
    `(while true; do echo tick >> '${file}'; sleep 0.05; done) & echo up; sleep 60`
  const size = (file: string): number => (existsSync(file) ? readFileSync(file).length : 0)
  async function stoppedTicking(file: string): Promise<boolean> {
    const before = size(file)
    await new Promise((resolve) => setTimeout(resolve, 400))
    return before > 0 && size(file) === before
  }

  it('the model starts one, reads it and stops it; every output it saw is in the session log', async () => {
    const llm = new ScriptedLLM([
      bash('b1', 'bash', { command: 'echo hello-from-bg; sleep 60', background: true }),
      bash('b2', 'bash_output', { id: 'bg-1', wait_ms: 5000 }),
      bash('b3', 'bash_stop', { id: 'bg-1' }),
      { text: 'done' },
    ])
    const app = await createApp({ ...options([]), llm })
    const changes: string[][] = []
    app.onBackgroundChange(() => changes.push(app.background().map((each) => each.state)))
    const session = await app.newSession()
    await app.run(session, 'start the server')

    const results = toolResults(session)
    expect(results[0]).toContain('Started in the background as bg-1')
    expect(results[1]).toContain('hello-from-bg')
    expect(results[2]).toContain('Stopped by bash_stop')
    const sent = JSON.stringify(llm.requests.at(-1)?.messages)
    for (const result of results) expect(sent).toContain(JSON.stringify(result).slice(1, -1))
    expect(app.background()).toMatchObject([
      { id: 'bg-1', sessionId: session.meta.id, state: 'stopped', stoppedBy: 'model' },
    ])
    expect(changes).toEqual([['running'], ['stopped']])
    await session.close()
    await app.close()
  })

  it('asks for the same approval as a foreground command, marked as background, and a denial starts nothing', async () => {
    const approver = staticApprover({ decision: 'deny' })
    const marker = join(project, 'ran')
    const app = await createApp({
      ...options([
        bash('b1', 'bash', { command: `touch '${marker}'; sleep 60`, background: true }),
        { text: 'done' },
      ]),
      approver,
      overrides: { permissions: { mode: 'default' }, sandbox: { mode: 'off' } },
    })
    const session = await app.newSession()
    await app.run(session, 'go')
    expect(approver.asked).toMatchObject([{ kind: 'exec', tool: 'bash', background: true }])
    expect(app.background()).toEqual([])
    expect(existsSync(marker)).toBe(false)
    await session.close()
    await app.close()
  })

  it('read-only mode refuses a background command like a foreground one', async () => {
    const marker = join(project, 'ran')
    const app = await createApp({
      ...options([
        bash('b1', 'bash', { command: `touch '${marker}'`, background: true }),
        { text: 'done' },
      ]),
      overrides: { permissions: { mode: 'read-only' }, sandbox: { mode: 'off' } },
    })
    const session = await app.newSession()
    await app.run(session, 'go')
    expect(app.background()).toEqual([])
    expect(existsSync(marker)).toBe(false)
    await session.close()
    await app.close()
  })

  it('interrupting the turn stops what the session has running', async () => {
    const ticks = join(project, 'ticks')
    const controller = new AbortController()
    const app = await createApp(
      options([
        bash('b1', 'bash', { command: ticking(ticks), background: true }),
        async () => {
          await waitFor(() => size(ticks) > 0)
          controller.abort()
          throw new Error('request aborted')
        },
      ]),
    )
    const session = await app.newSession()
    const result = await app.run(session, 'go', { signal: controller.signal })
    expect(result.reason).toBe('aborted')
    expect(app.background()).toMatchObject([{ id: 'bg-1', state: 'stopped', stoppedBy: 'abort' }])
    expect(await stoppedTicking(ticks)).toBe(true)
    await session.close()
    await app.close()
  })

  it.skipIf(process.platform === 'win32')(
    'interrupting a later turn while its hook runs stops it too',
    async () => {
      await writeFile(
        join(root, 'home', 'config.yaml'),
        JSON.stringify({ hooks: { UserPromptSubmit: [{ command: 'sleep 0.3' }] } }),
      )
      const ticks = join(project, 'ticks')
      const app = await createApp(
        options([
          bash('b1', 'bash', { command: ticking(ticks), background: true }),
          { text: 'started' },
          { text: 'never asked' },
        ]),
      )
      const session = await app.newSession()
      await app.run(session, 'go')
      await waitFor(() => size(ticks) > 0)
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 100)
      await app.run(session, 'again', { signal: controller.signal }).catch(() => undefined)
      expect(app.background()).toMatchObject([{ id: 'bg-1', state: 'stopped', stoppedBy: 'abort' }])
      expect(await stoppedTicking(ticks)).toBe(true)
      await session.close()
      await app.close()
    },
  )

  it('a finished turn leaves it running, and closing the app stops it', async () => {
    const ticks = join(project, 'ticks')
    const app = await createApp(
      options([
        bash('b1', 'bash', { command: ticking(ticks), background: true }),
        { text: 'done' },
      ]),
    )
    const session = await app.newSession()
    await app.run(session, 'go')
    await waitFor(() => size(ticks) > 0)
    expect(app.background()).toMatchObject([{ id: 'bg-1', state: 'running' }])
    expect(await stoppedTicking(ticks)).toBe(false)
    await session.close()
    await app.close()
    expect(await stoppedTicking(ticks)).toBe(true)
  })

  it('the user stops one, and the model is told so when it next reads it', async () => {
    const ticks = join(project, 'ticks')
    const app = await createApp(
      options([
        bash('b1', 'bash', { command: ticking(ticks), background: true }),
        { text: 'started' },
        bash('b2', 'bash_output', { id: 'bg-1' }),
        { text: 'ok' },
      ]),
    )
    const session = await app.newSession()
    await app.run(session, 'go')
    expect(await app.stopBackground('bg-1')).toBe(true)
    expect(await app.stopBackground('bg-1')).toBe(false)
    expect(await stoppedTicking(ticks)).toBe(true)
    await app.run(session, 'how is it going?')
    expect(toolResults(session).at(-1)).toContain('Stopped by the user')
    await session.close()
    await app.close()
  })

  const checkpoints = (session: Session) =>
    session.events().flatMap((event) => (event.type === 'checkpoint' ? [event] : []))

  it('undo takes back what a background command wrote after the turn, while it still runs', async () => {
    const app = await createApp(
      options([
        bash('b1', 'bash', {
          command: 'sleep 0.5; echo late > late.txt; sleep 60',
          background: true,
        }),
        { text: 'started' },
      ]),
    )
    const session = await app.newSession()
    await app.run(session, 'go')
    expect(existsSync(join(project, 'late.txt'))).toBe(false)
    await waitFor(() => existsSync(join(project, 'late.txt')))

    expect(await app.undo(session)).toEqual({ files: ['late.txt'] })
    expect(existsSync(join(project, 'late.txt'))).toBe(false)
    expect(app.background()).toMatchObject([{ id: 'bg-1', state: 'running' }])
    await session.close()
    await app.close()
  })

  it('undo leaves alone what the user changed after the background command had ended', async () => {
    const app = await createApp(
      options([
        bash('b1', 'bash', { command: 'sleep 0.5; echo late > late.txt', background: true }),
        { text: 'started' },
      ]),
    )
    const session = await app.newSession()
    await app.run(session, 'go')
    expect(checkpoints(session).at(-1)).toMatchObject({ beforeTools: false, background: true })
    await waitFor(() => app.background()[0]?.state === 'exited')
    // The checkpoint that ends the command's span is in the log.
    await waitFor(() => checkpoints(session).at(-1)?.background === undefined)
    await writeFile(join(project, 'mine.txt'), 'by hand\n')

    expect(await app.undo(session)).toEqual({ files: ['late.txt'] })
    expect(existsSync(join(project, 'late.txt'))).toBe(false)
    expect(await readFile(join(project, 'mine.txt'), 'utf8')).toBe('by hand\n')
    await session.close()
    await app.close()
  })

  it('what a background command writes during a later turn is undone with that turn', async () => {
    const app = await createApp(
      options([
        bash('b1', 'bash', {
          command: 'sleep 0.3; echo 1 > one.txt; sleep 1.2; echo 2 > two.txt; sleep 60',
          background: true,
        }),
        { text: 'started' },
        { text: 'nothing to do' },
      ]),
    )
    const session = await app.newSession()
    await app.run(session, 'go')
    await waitFor(() => existsSync(join(project, 'one.txt')))
    await app.run(session, 'wait')
    expect(checkpoints(session).at(-1)).toMatchObject({ turnStart: true, background: true })
    await waitFor(() => existsSync(join(project, 'two.txt')))

    expect(await app.undo(session)).toEqual({ files: ['two.txt'] })
    expect(existsSync(join(project, 'one.txt'))).toBe(true)
    expect(await app.undo(session)).toEqual({ files: ['one.txt'] })
    expect(existsSync(join(project, 'one.txt'))).toBe(false)
    await session.close()
    await app.close()
  })

  it('a command stopped with the interrupted turn leaves no open span behind', async () => {
    const controller = new AbortController()
    const app = await createApp(
      options([
        bash('b1', 'bash', { command: 'echo 1 > one.txt; sleep 60', background: true }),
        bash('b2', 'bash', { command: 'sleep 30' }),
      ]),
    )
    const session = await app.newSession()
    const running = app.run(session, 'go', { signal: controller.signal })
    await waitFor(() => existsSync(join(project, 'one.txt')))
    controller.abort()
    await running.catch(() => undefined)
    expect(checkpoints(session).at(-1)).not.toHaveProperty('background')
    await writeFile(join(project, 'mine.txt'), 'by hand\n')

    expect(await app.undo(session)).toEqual({ files: ['one.txt'] })
    expect(existsSync(join(project, 'mine.txt'))).toBe(true)
    await session.close()
    await app.close()
  })

  const lateWriter = (): ScriptedStep[] => [
    bash('b1', 'bash', { command: 'sleep 0.3; echo late > late.txt; sleep 60', background: true }),
    { text: 'started' },
  ]

  it('closing the app while the session stays open ends the span of what it stopped', async () => {
    const app = await createApp(options(lateWriter()))
    const session = await app.newSession()
    await app.run(session, 'go')
    await waitFor(() => existsSync(join(project, 'late.txt')))
    await app.close()
    expect(checkpoints(session).at(-1)).not.toHaveProperty('background')
    await writeFile(join(project, 'mine.txt'), 'by hand\n')

    const next = await createApp(options([]))
    expect(await next.undo(session)).toEqual({ files: ['late.txt'] })
    expect(existsSync(join(project, 'mine.txt'))).toBe(true)
    await session.close()
    await next.close()
  })

  it('a log left with an open background span does not make a later undo take back what came after it', async () => {
    const app = await createApp(options(lateWriter()))
    const session = await app.newSession()
    await app.run(session, 'go')
    await waitFor(() => existsSync(join(project, 'late.txt')))
    // The session is closed first, so the end of the command cannot be logged.
    await session.close()
    await app.close()
    await writeFile(join(project, 'mine.txt'), 'by hand\n')

    const next = await createApp(options([{ text: 'hello' }]))
    const resumed = await next.sessions.open(session.meta.id)
    expect(checkpoints(resumed).at(-1)).toMatchObject({ background: true })
    expect(await next.undo(resumed)).toEqual({ files: [] })
    expect(existsSync(join(project, 'mine.txt'))).toBe(true)
    expect(existsSync(join(project, 'late.txt'))).toBe(true)
    await resumed.close()
    await next.close()
  })

  it('a turn after such a log does not count what changed in between as the earlier turn', async () => {
    const app = await createApp(options(lateWriter()))
    const session = await app.newSession()
    await app.run(session, 'go')
    await session.close()
    await app.close()
    await writeFile(join(project, 'mine.txt'), 'by hand\n')

    const next = await createApp(options([{ text: 'hello' }]))
    const resumed = await next.sessions.open(session.meta.id)
    await next.run(resumed, 'hi')
    expect(await next.undo(resumed)).toEqual({ files: [] })
    expect(await next.undo(resumed)).toEqual({ files: [] })
    expect(existsSync(join(project, 'mine.txt'))).toBe(true)
    await resumed.close()
    await next.close()
  })

  it('a log cut short while tool calls ran next to a background command keeps their span', async () => {
    const app = await createApp(options([{ text: 'hello' }]))
    const session = await app.newSession()
    await app.run(session, 'hi')
    const id = checkpoints(session).at(-1)?.id ?? ''
    // As a harness killed in the middle of a tool call leaves it.
    await session.append({ type: 'checkpoint', id, turnStart: true, beforeTools: false })
    await session.append({ type: 'message', message: { role: 'user', content: 'go' } })
    await session.append({ type: 'checkpoint', id, beforeTools: true, background: true })
    await writeFile(join(project, 'tool.txt'), 'written by the call\n')

    expect(await app.undo(session)).toEqual({ files: ['tool.txt'] })
    expect(existsSync(join(project, 'tool.txt'))).toBe(false)
    await session.close()
    await app.close()
  })

  it('the result of the next tool call says that a background command ended, as logged', async () => {
    writeFileSync(join(project, 'note.txt'), 'plain file\n')
    const llm = new ScriptedLLM([
      bash('b1', 'bash', { command: 'sleep 0.3; echo crashed; exit 7', background: true }),
      bash('b2', 'bash', { command: 'sleep 1.5' }),
      bash('b3', 'read', { path: 'note.txt' }),
      { text: 'done' },
    ])
    const app = await createApp({ ...options([]), llm })
    const session = await app.newSession()
    await app.run(session, 'go')

    const results = toolResults(session)
    const note =
      '[Background commands: bg-1 ended by itself, exit code 7, with unread output. Call bash_output with the id to read it.]'
    expect(results[1]?.endsWith(`\n\n${note}`)).toBe(true)
    expect(results[1]).not.toContain('crashed')
    // Told once: the next result is the tool's own.
    expect(results[2]).toContain('plain file')
    expect(results[2]).not.toContain('Background commands')
    const sent = JSON.stringify(llm.requests.at(-1)?.messages)
    expect(sent).toContain(JSON.stringify(results[1]).slice(1, -1))
    await session.close()
    await app.close()
  })

  it('a write is followed by the note, then diagnostics, then hook feedback, each as logged', async () => {
    await writeFile(
      join(root, 'home', 'config.yaml'),
      JSON.stringify({
        hooks: {
          // Long enough for the background command to end before the write is done.
          PreToolUse: [{ command: 'sleep 1', tools: ['write'] }],
          PostToolUse: [{ command: `echo '{"feedback":"lint: 1 error"}'`, tools: ['write'] }],
        },
        lsp: {
          servers: {
            fake: {
              command: process.execPath,
              args: [FAKE_LSP_SERVER, '{}'],
              extensions: ['.fk'],
              diagnosticsTimeoutMs: 20_000,
              sandbox: { enabled: false },
            },
          },
        },
      }),
    )
    const llm = new ScriptedLLM([
      bash('b1', 'bash', { command: 'sleep 0.3; exit 3', background: true }),
      bash('b2', 'write', { path: 'a.fk', content: 'ERROR bad thing\n' }),
      { text: 'done' },
    ])
    const app = await createApp({ ...options([]), llm })
    const session = await app.newSession()
    await app.run(session, 'go')

    const result = toolResults(session).at(-1) ?? ''
    const events = session.events()
    const diagnostics = events.flatMap((event) => (event.type === 'diagnostics' ? [event] : []))
    const hook = events.flatMap((event) =>
      event.type === 'hook' && event.run.event === 'PostToolUse' ? [event] : [],
    )
    expect(diagnostics.map((event) => event.toolCallId)).toEqual(['b2'])
    expect(hook.map((event) => event.toolCallId)).toEqual(['b2'])
    const parts = [diagnostics[0]?.run.feedback ?? '', hook[0]?.run.feedback ?? '']
    expect(parts[0]).toContain('bad thing')
    expect(parts[1]).toContain('lint: 1 error')
    expect(result.endsWith(`\n\n${parts.join('\n\n')}`)).toBe(true)
    const own = result.slice(0, -`\n\n${parts.join('\n\n')}`.length)
    expect(own.split('\n\n').at(-1)).toMatch(
      /^\[Background commands: bg-1 ended by itself, exit code 3/,
    )
    expect(result.match(/Background commands/g)).toHaveLength(1)

    // In the log: the diagnostics, the hook, then the message that carries all three.
    const at = (found: unknown): number => events.indexOf(found as (typeof events)[number])
    const message = events.findLastIndex(
      (event) => event.type === 'message' && event.message.role === 'tool',
    )
    expect(at(diagnostics[0])).toBeLessThan(at(hook[0]))
    expect(at(hook[0])).toBeLessThan(message)
    const sent = JSON.stringify(llm.requests.at(-1)?.messages)
    expect(sent).toContain(JSON.stringify(result).slice(1, -1))
    await session.close()
    await app.close()
  })

  it('the next user message says what happened to a background command between turns', async () => {
    const llm = new ScriptedLLM([
      bash('b1', 'bash', { command: 'sleep 60', background: true }),
      { text: 'started' },
      { text: 'ok' },
      { text: 'ok again' },
    ])
    const app = await createApp({ ...options([]), llm })
    const session = await app.newSession()
    await app.run(session, 'go')
    expect(await app.stopBackground('bg-1')).toBe(true)
    await app.run(session, 'how is it going?')
    await app.run(session, 'and now?')

    const users = session
      .messages()
      .filter((message) => message.role === 'user')
      .map((message) => String(message.content))
    expect(users.at(-2)).toBe(
      'how is it going?\n\n[Background commands: bg-1 was stopped by the user (do not restart it unless the user asks). Call bash_output with the id to read it.]',
    )
    expect(users.at(-1)).toBe('and now?')
    expect(JSON.stringify(llm.requests.at(-2)?.messages)).toContain('bg-1 was stopped by the user')
    await session.close()
    await app.close()
  })

  it('undo takes back, turn by turn, what a background command wrote late and what the turn that was told of its end wrote', async () => {
    const app = await createApp(
      options([
        bash('b1', 'bash', { command: 'sleep 0.5; echo late > late.txt', background: true }),
        { text: 'started' },
        bash('b2', 'bash', { command: 'echo second > second.txt' }),
        { text: 'done' },
      ]),
    )
    const session = await app.newSession()
    await app.run(session, 'go')
    await waitFor(() => app.background()[0]?.state === 'exited')
    await waitFor(() => checkpoints(session).at(-1)?.background === undefined)
    await app.run(session, 'next')
    const users = session
      .messages()
      .filter((message) => message.role === 'user')
      .map((message) => String(message.content))
    expect(users.at(-1)).toContain('[Background commands: bg-1 ended by itself, exit code 0.')

    expect(await app.undo(session)).toEqual({ files: ['second.txt'] })
    expect(existsSync(join(project, 'late.txt'))).toBe(true)
    expect(await app.undo(session)).toEqual({ files: ['late.txt'] })
    expect(existsSync(join(project, 'late.txt'))).toBe(false)
    await session.close()
    await app.close()
  })

  it('a subagent has bash without background and neither bash_output nor bash_stop', async () => {
    const llm = new ScriptedLLM([
      bash('t1', 'task', { description: 'look around', prompt: 'look around' }),
      bash('b1', 'bash', { command: 'sleep 60', background: true }),
      { text: 'child done' },
      { text: 'done' },
    ])
    const app = await createApp({ ...options([]), llm })
    const session = await app.newSession()
    await app.run(session, 'delegate')
    const tools = (index: number) => llm.requests[index]?.tools ?? []
    const names = (index: number) => tools(index).map((tool) => tool.name)
    expect(names(0)).toEqual(expect.arrayContaining(['bash', 'bash_output', 'bash_stop']))
    expect(names(1)).toContain('bash')
    expect(names(1)).not.toContain('bash_output')
    expect(names(1)).not.toContain('bash_stop')
    const childBash = tools(1).find((tool) => tool.name === 'bash')
    expect(Object.keys(childBash?.parameters.properties as object)).not.toContain('background')
    expect(JSON.stringify(llm.requests[2]?.messages)).toContain('not available here')
    expect(app.background()).toEqual([])
    await session.close()
    await app.close()
  })
})

describe('todo list', () => {
  const todoCall = (id: string, todos: unknown): ScriptedStep => ({
    toolCalls: [{ id, name: 'todo', arguments: JSON.stringify({ todos }) }],
  })
  const filler = (label: string): ScriptedStep => ({ text: `${label} `.padEnd(2000, '.') })

  it('is kept in the log, needs no approval in read-only mode, and comes back on resume', async () => {
    const approver = staticApprover({ decision: 'deny' })
    const todos = [
      { content: 'look', status: 'completed' },
      { content: 'fix', status: 'in_progress' },
    ]
    const app = await createApp({
      ...options([
        todoCall('t1', todos),
        todoCall('t2', [{ content: 'a', status: 'done' }]),
        { text: 'ok' },
      ]),
      approver,
      overrides: { permissions: { mode: 'read-only' }, sandbox: { mode: 'off' } },
    })
    const session = await app.newSession()
    await app.run(session, 'go')
    expect(approver.asked).toEqual([])
    const results = session.messages().filter((message) => message.role === 'tool')
    expect(results[0]?.content).toContain('1 of 2 completed')
    expect(results[1]).toMatchObject({ isError: true })
    expect(results[1]?.content).toContain('must be one of: pending, in_progress, completed')
    await app.close()

    const again = await createApp(options([]))
    const resumed = await again.sessions.open(session.meta.id)
    expect(currentTodos(resumed.events())?.todos).toEqual(todos)
    await again.close()
  })

  it('gives the list back to the model after a compaction summarised the call away', async () => {
    const llm = new ScriptedLLM([
      todoCall('t1', [
        { content: 'first step', status: 'completed' },
        { content: 'second step', status: 'in_progress' },
      ]),
      filler('one'),
      filler('two'),
      { text: 'SUMMARY' },
      { text: 'three' },
    ])
    const app = await createApp({
      ...options([]),
      llm,
      overrides: {
        permissions: { mode: 'yolo' },
        sandbox: { mode: 'off' },
        compaction: { thresholdRatio: 0.8, keepRecentTokens: 100 },
      },
    })
    const session = await app.newSession()
    await app.run(session, 'start')
    await app.run(session, 'more')
    expect(await app.compact(session)).toBe(true)
    const compacted = session.events().findIndex((event) => event.type === 'compaction')
    expect(session.events()[compacted + 1]).toMatchObject({
      message: { role: 'user', content: expect.stringContaining(TODO_NOTE_HEAD) },
    })

    await app.run(session, 'continue')
    const sent = llm.requests.at(-1)?.messages ?? []
    expect(sent).toEqual(session.messages().slice(0, sent.length))
    expect(sent.some((message) => message.role === 'assistant' && message.toolCalls)).toBe(false)
    expect(sent.map((message) => message.content).join('\n')).toContain(
      '[x] first step\n[~] second step',
    )
    expect(currentTodos(session.events())?.todos).toHaveLength(2)
    await app.close()
  })

  it('is not offered to subagents', async () => {
    const llm = new ScriptedLLM([
      {
        toolCalls: [
          {
            id: 'k1',
            name: 'task',
            arguments: JSON.stringify({ description: 'd', prompt: 'p' }),
          },
        ],
      },
      { text: 'child done' },
      { text: 'done' },
    ])
    const app = await createApp({ ...options([]), llm })
    await app.run(await app.newSession(), 'go')
    const names = (index: number): string[] =>
      (llm.requests[index]?.tools ?? []).map((tool) => tool.name)
    expect(names(0)).toContain('todo')
    expect(names(1)).not.toContain('todo')
    await app.close()
  })
})

describe('thinking signatures', () => {
  let server: FakeServer | undefined

  afterEach(async () => {
    await server?.close()
    server = undefined
  })

  const sse = (events: unknown[]): string =>
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')

  /** Runs a tool-calling turn, then a second turn in a new app that reopened the session from its log. */
  async function resumed(api: string, model: string, turns: string[]): Promise<any[]> {
    server = await startFakeServer(turns.map((turn) => stream([turn])))
    await writeFile(join(project, 'a.txt'), 'A\n')
    await writeFile(
      join(root, 'home', 'config.yaml'),
      JSON.stringify({
        provider: { api, model, baseUrl: server.url, apiKeyEnv: 'TEST_MODEL_KEY', thinking: 'low' },
      }),
    )
    const appOptions: AppOptions = {
      cwd: project,
      env: { ...env, TEST_MODEL_KEY: 'test-key-0123456789' },
      approver: staticApprover({ decision: 'deny' }),
      overrides: { permissions: { mode: 'yolo' }, sandbox: { mode: 'off' } },
    }
    const first = await createApp(appOptions)
    const session = await first.newSession()
    await first.run(session, 'read a.txt')
    await session.close()
    await first.close()

    const second = await createApp(appOptions)
    const reopened = await second.sessions.open(session.meta.id)
    await second.run(reopened, 'again')
    await reopened.close()
    await second.close()
    return server.requests.map((request) => request.body)
  }

  it('an Anthropic session resumed from its log sends the same thinking blocks', async () => {
    const event = (type: string, rest: object) => ({ type, ...rest })
    const text = (value: string) =>
      sse([
        event('message_start', { message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
        event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: value } }),
        event('content_block_stop', { index: 0 }),
        event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
        event('message_stop', {}),
      ])
    const toolTurn = sse([
      event('message_start', { message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
      event('content_block_start', {
        index: 0,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      }),
      event('content_block_delta', {
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'Look.' },
      }),
      event('content_block_delta', {
        index: 0,
        delta: { type: 'signature_delta', signature: 'SIG-1' },
      }),
      event('content_block_stop', { index: 0 }),
      event('content_block_start', {
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'read', input: {} },
      }),
      event('content_block_delta', {
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"path":"a.txt"}' },
      }),
      event('content_block_stop', { index: 1 }),
      event('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } }),
      event('message_stop', {}),
    ])

    const bodies = await resumed('anthropic', 'claude-test', [toolTurn, text('done'), text('ok')])

    const turn = (body: any) =>
      body.messages.find((message: any) => message.role === 'assistant').content
    expect(turn(bodies[2])).toEqual([
      { type: 'thinking', thinking: 'Look.', signature: 'SIG-1' },
      { type: 'tool_use', id: 'toolu_1', name: 'read', input: { path: 'a.txt' } },
    ])
    expect(turn(bodies[2])).toEqual(turn(bodies[1]))
  })

  it('a Gemini session resumed from its log sends the same thought signatures', async () => {
    const chunk = (parts: unknown[]) => ({
      candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
    })
    const toolTurn = sse([
      chunk([
        {
          functionCall: { id: 'fc_1', name: 'read', args: { path: 'a.txt' } },
          thoughtSignature: 'SIG-1',
        },
      ]),
    ])

    const bodies = await resumed('gemini', 'gemini-3-test', [
      toolTurn,
      sse([chunk([{ text: 'done' }])]),
      sse([chunk([{ text: 'ok' }])]),
    ])

    const turn = (body: any) => body.contents.find((content: any) => content.role === 'model').parts
    expect(turn(bodies[2])).toEqual([
      {
        functionCall: { id: 'fc_1', name: 'read', args: { path: 'a.txt' } },
        thoughtSignature: 'SIG-1',
      },
    ])
    expect(turn(bodies[2])).toEqual(turn(bodies[1]))
  })
})
