import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp, type AppOptions } from './app.ts'
import { loadConfig } from './core/config.ts'
import { ScriptedLLM, staticApprover, type ScriptedStep } from './testing/fakes.ts'

const FAKE_MCP_SERVER = fileURLToPath(new URL('./mcp/testing.ts', import.meta.url))

let root: string
let project: string
let env: Record<string, string | undefined>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wanli-app-'))
  project = join(root, 'project')
  await mkdir(join(root, 'home'), { recursive: true })
  await mkdir(project)
  execFileSync('git', ['init', '-q', project])
  env = { WANLI_HOME: join(root, 'home'), PATH: process.env.PATH }
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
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
