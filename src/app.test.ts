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
  await rm(root, { recursive: true, force: true })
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
