import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { ToolInputError } from '../../core/errors.ts'
import type { Tool, ToolContext, ToolResult } from '../../core/types.ts'
import { selectSandboxBackend } from './backend.ts'
import { createBashTool, createBashTools, type BashTools, type BackgroundLimits } from './index.ts'
import type { SandboxConfig } from '../../core/config.ts'
import { BackgroundCommands } from './background.ts'
import { MAX_WAIT_MS } from './background-tools.ts'
import { sandboxStatus } from './index.ts'
import { baseOptions, hasStopped, removeTempDirs, sleep, tempDir, ticker } from './testing.ts'
import { bashTool } from './tool.ts'
import type { BashToolOptions } from './tool.ts'

afterAll(removeTempDirs)

const workspaceWrite: SandboxConfig = {
  mode: 'workspace-write',
  network: false,
  writableRoots: [],
  readableRoots: [],
  allowedDomains: [],
}

const probe = await sandboxStatus(baseOptions(tempDir(), { sandbox: workspaceWrite }))

const windows = process.platform === 'win32'

describe('background commands on native Windows', () => {
  it('are not offered: nothing there stops a command with everything it started', () => {
    const made = createBashTools(baseOptions(tempDir(), { platform: 'win32' }))
    const [bash] = made.tools as [Tool]
    expect(Object.keys(bash.spec.parameters.properties as object)).not.toContain('background')
    expect(() => bash.parse({ command: 'sleep 9', background: true })).toThrow(/not available/)
  })
})

const open: BashTools[] = []
afterEach(async () => {
  for (const each of open.splice(0)) await each.background.close()
})

function setup(
  extra: Partial<BashToolOptions> = {},
  limits?: BackgroundLimits,
): { root: string; bash: Tool; output: Tool; stop: Tool; made: BashTools; spill: string } {
  const root = tempDir()
  const options = baseOptions(root, extra)
  const made = createBashTools(options, limits)
  open.push(made)
  const [bash, output, stop] = made.tools as [Tool, Tool, Tool]
  return { root, bash, output, stop, made, spill: options.spillDir as string }
}

function ctx(cwd: string, sessionId = 'session-a', signal = new AbortController().signal) {
  return { cwd, sessionId, signal } satisfies ToolContext
}

function call(tool: Tool, context: ToolContext, args: unknown): Promise<ToolResult> {
  return tool.execute(tool.parse(args), context)
}

async function start(bash: Tool, context: ToolContext, command: string): Promise<string> {
  const result = await call(bash, context, { command, background: true })
  expect(result.isError).toBeUndefined()
  const id = /as (bg-\d+)\./.exec(result.content)?.[1]
  expect(id).toBeDefined()
  return id as string
}

describe.skipIf(windows)('background commands: arguments and permissions', () => {
  it('offers background on bash and adds bash_output and bash_stop', () => {
    const { made, bash } = setup()
    expect(made.tools.map((tool) => tool.spec.name)).toEqual(['bash', 'bash_output', 'bash_stop'])
    expect(Object.keys(bash.spec.parameters.properties as object)).toContain('background')
    expect(bash.spec.description).toContain('bash_output')
  })

  it('keeps the plain bash tool without background', () => {
    const root = tempDir()
    const plain = createBashTool(baseOptions(root))
    expect(Object.keys(plain.spec.parameters.properties as object)).not.toContain('background')
    expect(plain.spec.description).not.toContain('bash_output')
    expect(() => plain.parse({ command: 'sleep 9', background: true })).toThrow(ToolInputError)
    expect(plain.parse({ command: 'ls', background: false })).toMatchObject({ command: 'ls' })
  })

  it('rejects malformed arguments', () => {
    const { bash, output, stop } = setup()
    expect(() => bash.parse({ command: 'ls', background: 'yes' })).toThrow(ToolInputError)
    expect(() => bash.parse({ command: 'ls', background: true, timeout_ms: 5 })).toThrow(
      /cannot be combined/,
    )
    expect(() => output.parse({ id: 7 })).toThrow(ToolInputError)
    expect(() => output.parse({ id: 'bg-1', wait_ms: -1 })).toThrow(ToolInputError)
    expect(output.parse({ id: 'bg-1', wait_ms: MAX_WAIT_MS * 10 })).toEqual({
      id: 'bg-1',
      waitMs: MAX_WAIT_MS,
    })
    expect(() => stop.parse({})).toThrow(ToolInputError)
    expect(() => stop.parse({ id: ' ' })).toThrow(ToolInputError)
  })

  it('declares the same exec request as a foreground command, marked as background', () => {
    const { bash, output, stop, root } = setup()
    const context = ctx(root)
    expect(
      bash.permissions(bash.parse({ command: 'npm run dev', background: true }), context),
    ).toEqual([{ kind: 'exec', tool: 'bash', command: 'npm run dev', cwd: root, background: true }])
    expect(bash.permissions(bash.parse({ command: 'npm run dev' }), context)).toEqual([
      { kind: 'exec', tool: 'bash', command: 'npm run dev', cwd: root },
    ])
    expect(output.permissions(output.parse({ id: 'bg-1' }), context)).toEqual([])
    expect(stop.permissions(stop.parse({ id: 'bg-1' }), context)).toEqual([])
  })
})

describe.skipIf(windows)('background commands: running, reading and stopping', () => {
  it('returns at once, then hands out the output incrementally', async () => {
    const { bash, output, root, made } = setup()
    const context = ctx(root)
    const go = join(root, 'go')
    const before = Date.now()
    const id = await start(
      bash,
      context,
      `echo first; echo err >&2; until [ -e '${go}' ]; do sleep 0.05; done; echo second; sleep 30`,
    )
    expect(Date.now() - before).toBeLessThan(5_000)
    expect(made.background.status()).toMatchObject([
      { id, sessionId: 'session-a', state: 'running' },
    ])

    const first = await call(output, context, { id, wait_ms: 5_000 })
    expect(first.content).toContain('first')
    await sleep(200)
    const again = await call(output, context, { id })
    expect(`${first.content}${again.content}`).toContain('err')
    expect(again.content).not.toContain('first')
    expect(again.content).toContain('Still running.')

    const idle = await call(output, context, { id })
    expect(idle.content).toContain('(no new output)')

    const waiting = call(output, context, { id, wait_ms: 10_000 })
    await call(bash, context, { command: `touch '${go}'` })
    const second = await waiting
    expect(second.content).toContain('second')
    expect(second.content).not.toContain('first')
  })

  it('reports the exit code once the command has ended, as an error when it is not 0', async () => {
    const { bash, output, root, made } = setup()
    const context = ctx(root)
    const id = await start(bash, context, 'echo bye; exit 3')
    const result = await call(output, context, { id, wait_ms: 10_000 })
    const rest = result.content.includes('Exit code')
      ? result
      : await call(output, context, { id, wait_ms: 10_000 })
    expect(`${result.content}${rest.content}`).toContain('bye')
    expect(rest.content).toContain('Exit code: 3')
    expect(rest.isError).toBe(true)
    expect(made.background.status()).toMatchObject([{ id, state: 'exited', exitCode: 3 }])
    const later = await call(output, context, { id })
    expect(later.content).toContain('Exit code: 3')
    expect(later.isError).toBeUndefined()
  })

  it('wait_ms returns when the wait is over and when the turn is interrupted', async () => {
    const { bash, output, root } = setup()
    const id = await start(bash, ctx(root), 'sleep 30')
    const before = Date.now()
    const quiet = await call(output, ctx(root), { id, wait_ms: 300 })
    expect(Date.now() - before).toBeGreaterThanOrEqual(250)
    expect(quiet.content).toContain('Still running.')

    const controller = new AbortController()
    const waiting = call(output, ctx(root, 'session-a', controller.signal), { id, wait_ms: 60_000 })
    controller.abort()
    expect((await waiting).content).toContain('Still running.')
  })

  it('bash_stop kills the command with everything it started and returns the rest of the output', async () => {
    const { bash, stop, output, root, made } = setup()
    const context = ctx(root)
    const ticks = join(root, 'ticks')
    const id = await start(bash, context, `${ticker(ticks)} echo up; sleep 30`)
    await call(output, context, { id, wait_ms: 5_000 })
    await sleep(200)
    const stopped = await call(stop, context, { id })
    expect(stopped.isError).toBeUndefined()
    expect(stopped.content).toContain('Stopped by bash_stop')
    expect(await hasStopped(ticks)).toBe(true)
    expect(made.background.status()).toMatchObject([{ id, state: 'stopped', stoppedBy: 'model' }])
    expect((await call(stop, context, { id })).content).toContain('Stopped by bash_stop')
  })

  it('lists the commands of the session and names the known ids for an unknown one', async () => {
    const { bash, output, stop, root } = setup()
    const context = ctx(root)
    expect((await call(output, context, {})).content).toBe(
      'This session has no background commands.',
    )
    const none = await call(stop, context, { id: 'bg-9' })
    expect(none.isError).toBe(true)
    expect(none.content).toContain('this session has none')
    const id = await start(bash, context, 'sleep 30')
    const listed = await call(output, context, {})
    expect(listed.content).toContain(`${id}: running`)
    expect(listed.content).toContain('sleep 30')
    const unknown = await call(output, context, { id: 'bg-9' })
    expect(unknown.isError).toBe(true)
    expect(unknown.content).toContain(id)
  })

  it('keeps the commands of another session out of reach', async () => {
    const { bash, output, stop, root, made } = setup()
    const id = await start(bash, ctx(root, 'session-a'), 'sleep 30')
    const other = ctx(root, 'session-b')
    expect((await call(output, other, {})).content).toBe('This session has no background commands.')
    expect((await call(output, other, { id })).isError).toBe(true)
    expect((await call(stop, other, { id })).isError).toBe(true)
    expect(made.background.status()).toMatchObject([{ id, state: 'running' }])
  })

  it('writes the complete output to a private log file named in the result', async () => {
    const { bash, output, root, spill } = setup()
    const context = ctx(root)
    const result = await call(bash, context, { command: 'echo logged', background: true })
    const file = /appended to (\S+)\./.exec(result.content)?.[1] as string
    expect(file.startsWith(spill)).toBe(true)
    await call(output, context, { id: 'bg-1', wait_ms: 5_000 })
    await sleep(300)
    expect(readFileSync(file, 'utf8')).toBe('logged\n')
  })
})

describe.skipIf(windows)('background commands: bounds', () => {
  it('refuses to start more than the limit and says which are running', async () => {
    const { bash, stop, root } = setup({}, { maxRunning: 2 })
    const context = ctx(root)
    await start(bash, context, 'sleep 30')
    await start(bash, context, 'sleep 30')
    const third = await call(bash, context, {
      command: `touch '${join(root, 'ran')}'`,
      background: true,
    })
    expect(third.isError).toBe(true)
    expect(third.content).toContain('bg-1, bg-2')
    expect(third.content).toContain('bash_stop')
    await sleep(200)
    expect(existsSync(join(root, 'ran'))).toBe(false)
    await call(stop, context, { id: 'bg-1' })
    await start(bash, context, 'sleep 30')
  })

  it('drops the oldest unread output over the memory limit and says so', async () => {
    const { bash, output, root } = setup({}, { maxUnreadChars: 1_000 })
    const context = ctx(root)
    const id = await start(
      bash,
      context,
      'head -c 5000 /dev/zero | tr "\\0" a; echo; echo END; sleep 30',
    )
    await sleep(700)
    const result = await call(output, context, { id })
    expect(result.content).toContain('END')
    expect(result.content).toMatch(/\d+ characters of older output were dropped/)
    expect(result.content).toContain('Complete output: ')
    expect(result.content.length).toBeLessThan(2_000)
  })

  it('cuts one read to the configured output size', async () => {
    const { bash, output, root } = setup({
      bash: { defaultTimeoutMs: 15_000, maxTimeoutMs: 20_000, maxOutputChars: 400 },
    })
    const context = ctx(root)
    const id = await start(
      bash,
      context,
      'echo HEAD; head -c 3000 /dev/zero | tr "\\0" b; echo; echo TAIL; sleep 30',
    )
    await sleep(700)
    const result = await call(output, context, { id })
    expect(result.content).toContain('HEAD')
    expect(result.content).toContain('TAIL')
    expect(result.content).toContain('characters omitted')
    expect(result.content.length).toBeLessThan(1_200)
  })

  it('caps the log file', async () => {
    const { bash, output, root, spill } = setup({}, { maxLogBytes: 100 })
    const context = ctx(root)
    const id = await start(bash, context, 'head -c 5000 /dev/zero | tr "\\0" c')
    await call(output, context, { id, wait_ms: 5_000 })
    await sleep(300)
    const [file] = readdirSync(spill)
    expect(readFileSync(join(spill, file as string)).length).toBe(100)
  })

  it('says on a read that the saved output stopped at its limit', async () => {
    const { bash, output, root } = setup({}, { maxLogBytes: 100 })
    const context = ctx(root)
    const id = await start(
      bash,
      context,
      'head -c 5000 /dev/zero | tr "\\0" c; sleep 0.3; echo end',
    )
    let text = ''
    for (let i = 0; i < 20 && !text.includes('exited'); i++) {
      text = (await call(output, context, { id, wait_ms: 2_000 })).content
    }
    expect(text).toContain('stopped at its size limit')
  })

  it('keeps the command that ended last, not the one that started last', async () => {
    const { bash, output, root, made } = setup({}, { maxEnded: 1 })
    const context = ctx(root)
    const ended = async (id: string): Promise<void> => {
      while (made.background.status().find((each) => each.id === id)?.state === 'running') {
        await sleep(20)
      }
    }
    const slow = await start(bash, context, 'sleep 0.5; echo slow')
    const quick = await start(bash, context, 'echo quick')
    await ended(quick)
    await ended(slow)
    expect(made.background.status().map((each) => each.id)).toEqual([slow])
    expect((await call(output, context, { id: slow })).content).toContain('slow')
  })

  it('forgets the oldest ended commands over the limit', async () => {
    const { bash, output, root, made } = setup({}, { maxEnded: 2 })
    const context = ctx(root)
    for (const n of [1, 2, 3]) {
      const id = await start(bash, context, `echo ${n}`)
      while (made.background.status().find((each) => each.id === id)?.state === 'running') {
        await sleep(20)
      }
    }
    expect(made.background.status().map((each) => each.id)).toEqual(['bg-2', 'bg-3'])
    expect((await call(output, context, { id: 'bg-1' })).isError).toBe(true)
  })
})

describe.skipIf(windows)('background commands: ending with the turn and the session', () => {
  it('the user stopping one is told to the model', async () => {
    const { bash, output, root, made } = setup()
    const context = ctx(root)
    const ticks = join(root, 'ticks')
    const id = await start(bash, context, `${ticker(ticks)} sleep 30`)
    await sleep(200)
    const seen: number[] = []
    made.background.onChange(() => seen.push(made.background.status().length))
    expect(await made.background.stop(id)).toBe(true)
    expect(seen).toEqual([1])
    expect(await made.background.stop(id)).toBe(false)
    expect(await made.background.stop('bg-9')).toBe(false)
    expect(await hasStopped(ticks)).toBe(true)
    const result = await call(output, context, { id })
    expect(result.content).toContain('Stopped by the user')
    expect(result.isError).toBeUndefined()
  })

  it('an interrupted turn stops the commands of its session only', async () => {
    const { bash, root, made } = setup()
    const mine = await start(bash, ctx(root, 'session-a'), 'sleep 30')
    const theirs = await start(bash, ctx(root, 'session-b'), 'sleep 30')
    await made.background.abortSession('session-a')
    expect(made.background.status()).toMatchObject([
      { id: mine, state: 'stopped', stoppedBy: 'abort' },
      { id: theirs, state: 'running' },
    ])
  })

  it('starts nothing when the turn is interrupted while the command is prepared', async () => {
    const { bash, root, made } = setup()
    const controller = new AbortController()
    controller.abort()
    const marker = join(root, 'ran')
    const result = await call(bash, ctx(root, 'session-a', controller.signal), {
      command: `touch '${marker}'; sleep 30`,
      background: true,
    })
    expect(result.isError).toBe(true)
    await sleep(200)
    expect(existsSync(marker)).toBe(false)
    expect(made.background.status().filter((each) => each.state === 'running')).toEqual([])
  })

  it('a harness ended by SIGTERM takes its background commands with it', async () => {
    const root = tempDir()
    const ticks = join(root, 'ticks')
    const script = `
        import { BackgroundCommands } from ${JSON.stringify(join(import.meta.dirname, 'background.ts'))}
        const commands = new BackgroundCommands({})
        await commands.start({
          sessionId: 's', command: 'x', file: 'bash',
          args: ['-c', ${JSON.stringify(`${ticker(ticks)} sleep 30`)}],
          cwd: ${JSON.stringify(root)}, env: { PATH: process.env.PATH }, killGraceMs: 100,
          logFile: ${JSON.stringify(join(root, 'log'))},
        })
        console.log('started')
      `
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()))
    await sleep(200)
    const exited = new Promise<NodeJS.Signals | null>((resolve) =>
      child.once('exit', (_code, signal) => resolve(signal)),
    )
    child.kill('SIGTERM')
    expect(await exited).toBe('SIGTERM')
    expect(await hasStopped(ticks)).toBe(true)
  })

  it('close stops everything and nothing can be started afterwards', async () => {
    const { bash, root, made } = setup()
    const context = ctx(root)
    const ticks = join(root, 'ticks')
    await start(bash, context, `${ticker(ticks)} sleep 30`)
    await start(bash, context, 'trap "" TERM; sleep 30')
    await sleep(200)
    await made.background.close()
    expect(made.background.status().map((each) => each.stoppedBy)).toEqual(['close', 'close'])
    expect(await hasStopped(ticks)).toBe(true)
    const late = await call(bash, context, {
      command: `touch '${join(root, 'late')}'`,
      background: true,
    })
    expect(late.isError).toBe(true)
    expect(existsSync(join(root, 'late'))).toBe(false)
  })

  it('reports a shell that cannot be started and keeps nothing', async () => {
    const { bash, root, made } = setup({ env: { PATH: join(tempDir(), 'empty') } })
    const result = await call(bash, ctx(root), { command: 'echo hi', background: true })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('Could not start bash')
    expect(made.background.status()).toEqual([])
  })
})

describe.skipIf(windows)('background commands: notes for the model', () => {
  const news = (made: BashTools, sessionId = 'session-a') => made.background.news(sessionId)

  it('says nothing while nothing happened', async () => {
    const { bash, root, made } = setup()
    expect(news(made)).toBeUndefined()
    await start(bash, ctx(root), 'sleep 30')
    expect(news(made)).toBeUndefined()
  })

  it('tells new output once until it is read, and never quotes it', async () => {
    const { bash, output, root, made } = setup()
    const context = ctx(root)
    const id = await start(bash, context, 'echo secret-words; sleep 0.5; echo more; sleep 30')
    await call(output, context, { id, wait_ms: 5000 })
    expect(news(made)).toBeUndefined()
    await sleep(900)
    const note = news(made)
    expect(note).toBe(
      `[Background commands: ${id} has new output. Call bash_output with the id to read it.]`,
    )
    expect(news(made)).toBeUndefined()
    expect((await call(output, context, { id })).content).toContain('more')
    expect(news(made)).toBeUndefined()
  })

  it('tells the end once, with the exit code and whether output is unread', async () => {
    const { bash, output, root, made } = setup()
    const context = ctx(root)
    const failing = await start(bash, context, 'echo boom; exit 3')
    const quiet = await start(bash, context, 'exit 0')
    await sleep(500)
    expect(news(made)).toBe(
      `[Background commands: ${failing} ended by itself, exit code 3, with unread output. ${quiet} ended by itself, exit code 0. Call bash_output with the id to read it.]`,
    )
    expect(news(made)).toBeUndefined()
    // Reading afterwards still reports the failure as before.
    expect((await call(output, context, { id: failing })).isError).toBe(true)
  })

  it('does not repeat what bash_output and bash_stop already reported', async () => {
    const { bash, output, stop, root, made } = setup()
    const context = ctx(root)
    const ended = await start(bash, context, 'echo hi')
    await sleep(500)
    await call(output, context, { id: ended })
    const stopped = await start(bash, context, 'echo up; sleep 30')
    await call(stop, context, { id: stopped })
    expect(news(made)).toBeUndefined()
  })

  it('a listing counts as told', async () => {
    const { bash, output, root, made } = setup()
    const context = ctx(root)
    await start(bash, context, 'echo hi')
    await sleep(500)
    await call(output, context, {})
    expect(news(made)).toBeUndefined()
  })

  it('says who stopped a command, and only to the session that started it', async () => {
    const { bash, root, made } = setup()
    const byUser = await start(bash, ctx(root, 'session-a'), 'sleep 30')
    const byAbort = await start(bash, ctx(root, 'session-b'), 'sleep 30')
    await made.background.stop(byUser)
    await made.background.abortSession('session-b')
    expect(news(made, 'session-a')).toBe(
      `[Background commands: ${byUser} was stopped by the user (do not restart it unless the user asks). Call bash_output with the id to read it.]`,
    )
    expect(news(made, 'session-b')).toBe(
      `[Background commands: ${byAbort} was stopped when the user interrupted the turn. Call bash_output with the id to read it.]`,
    )
    expect(news(made, 'session-c')).toBeUndefined()
  })
})

describe.skipIf(windows)('background commands: sandbox', () => {
  it('refuses without the sandbox, exactly like a foreground command', async () => {
    const { bash, root, made } = setup({
      sandbox: workspaceWrite,
      platform: 'linux',
      bwrapPath: join(tempDir(), 'no-bwrap'),
    })
    const result = await call(bash, ctx(root), {
      command: `touch '${join(root, 'ran')}'`,
      background: true,
    })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('sandbox is required but unavailable')
    await sleep(200)
    expect(existsSync(join(root, 'ran'))).toBe(false)
    expect(made.background.status()).toEqual([])
  })

  it('does not run a command whose approval was skipped because the sandbox was refusing', async () => {
    const { bash, root, made } = setup({
      sandbox: workspaceWrite,
      platform: 'linux',
      bwrapPath: join(tempDir(), 'no-bwrap'),
    })
    const result = await bash.execute(bash.parse({ command: 'sleep 30', background: true }), {
      ...ctx(root),
      granted: [],
    })
    expect(result.isError).toBe(true)
    expect(made.background.status()).toEqual([])
  })

  it('is not offered where the sandbox runs PowerShell itself', () => {
    const root = tempDir()
    const options = baseOptions(root, { sandbox: workspaceWrite })
    const backend = { ...selectSandboxBackend('linux', {}, {}), shell: 'powershell' as const }
    const tool = bashTool(options, backend, new BackgroundCommands())
    expect(Object.keys(tool.spec.parameters.properties as object)).not.toContain('background')
    expect(() => tool.parse({ command: 'Start-Sleep 9', background: true })).toThrow(
      /not available here/,
    )
  })

  it('refuses when the backend runs the command itself', async () => {
    const root = tempDir()
    const options = baseOptions(root, { sandbox: workspaceWrite })
    const real = selectSandboxBackend('linux', {}, {})
    let ran = false
    const backend = {
      name: 'own-runner',
      probe: () => Promise.resolve({ ok: true as const }),
      wrap: () =>
        Promise.resolve({
          ok: true as const,
          file: 'bash',
          args: [],
          env: {},
          run: () => {
            ran = true
            return Promise.resolve({ exitCode: 0, signal: null, timedOut: false, aborted: false })
          },
        }),
    }
    expect(real.name).toBe('bubblewrap')
    const commands = new BackgroundCommands()
    const tool = bashTool(options, backend, commands)
    const result = await call(tool, ctx(root), { command: 'sleep 30', background: true })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('not available here')
    expect(ran).toBe(false)
    expect(commands.status()).toEqual([])
  })
})

describe.skipIf(!probe.active)('background commands in the bubblewrap sandbox', () => {
  it('confines the command like a foreground one and kills it on stop', async () => {
    const outside = tempDir('.wanli-bg-test-', process.cwd())
    const { bash, output, stop, root } = setup({ sandbox: workspaceWrite })
    const context = ctx(root)
    const id = await start(
      bash,
      context,
      `touch '${join(outside, 'escaped')}' || echo denied; echo in > inside; ${ticker(join(root, 'ticks'))} sleep 30`,
    )
    const first = await call(output, context, { id, wait_ms: 10_000 })
    await sleep(300)
    const more = await call(output, context, { id })
    expect(`${first.content}${more.content}`).toContain('denied')
    expect(existsSync(join(outside, 'escaped'))).toBe(false)
    expect(readFileSync(join(root, 'inside'), 'utf8')).toBe('in\n')
    await call(stop, context, { id })
    expect(await hasStopped(join(root, 'ticks'))).toBe(true)
  })

  it('lets a later command read the log of a background one', async () => {
    const { bash, output, root } = setup({ sandbox: workspaceWrite })
    const context = ctx(root)
    const started = await call(bash, context, {
      command: 'echo from-bg; sleep 30',
      background: true,
    })
    const file = /appended to (\S+)\./.exec(started.content)?.[1] as string
    await call(output, context, { id: 'bg-1', wait_ms: 10_000 })
    const read = await call(bash, context, { command: `cat '${file}'; echo x >> '${file}'` })
    expect(read.content).toContain('from-bg')
    expect(readFileSync(file, 'utf8')).toBe('from-bg\n')
  })
})
