import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG, type HookConfig, type HooksConfig } from '../core/config.ts'
import { runTurn } from '../core/loop.ts'
import { ToolRegistry, asObject, defineTool, requireString } from '../core/tool.ts'
import type { Tool, ToolContext } from '../core/types.ts'
import {
  MemorySession,
  ScriptedLLM,
  StaticPermissions,
  noCompaction,
  noContext,
  staticApprover,
} from '../testing/fakes.ts'
import { createHooks } from './index.ts'

let dir: string
let ran: string[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wanli-hooks-'))
  ran = []
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function hook(command: string, more: Partial<HookConfig> = {}): HookConfig {
  return { command, tools: [], timeoutMs: 5000, ...more }
}

function hooks(config: Partial<HooksConfig>, env: Record<string, string | undefined> = {}) {
  return createHooks({
    config: { PreToolUse: [], PostToolUse: [], UserPromptSubmit: [], Stop: [], ...config },
    env: { PATH: process.env.PATH, ...env },
    hiddenEnv: ['MODEL_KEY'],
    projectRoot: dir,
  })
}

function echo(execute?: Tool['execute']): Tool {
  return defineTool<{ text: string }>({
    spec: { name: 'echo', description: 'Echoes text.', parameters: { type: 'object' } },
    parse: (raw) => ({ text: requireString(asObject(raw), 'text') }),
    permissions: () => [],
    execute:
      execute ??
      (async (args) => {
        ran.push(args.text)
        return { content: `echo:${args.text}` }
      }),
  })
}

function context(signal = new AbortController().signal): ToolContext {
  return { cwd: dir, sessionId: 's1', signal }
}

describe('PreToolUse', () => {
  it('leaves a tool no hook matches as it is', () => {
    const tool = echo()
    expect(
      hooks({ PreToolUse: [hook('exit 2', { tools: ['bash', 'mcp__*'] })] }).wrapTool(tool),
    ).toBe(tool)
  })

  it('keeps what the tool says about running beside other calls', () => {
    const wrap = hooks({ PreToolUse: [hook('exit 0')] }).wrapTool
    const beside: Tool = {
      ...echo(),
      concurrent: (args) => (args as { text: string }).text === 'a',
    }
    expect(wrap(beside).concurrent?.({ text: 'a' })).toBe(true)
    expect(wrap(beside).concurrent?.({ text: 'b' })).toBe(false)
    expect(wrap(echo()).concurrent).toBeUndefined()
  })

  it('runs hooks of calls made at the same time one after another', async () => {
    const lock = join(dir, 'lock')
    // Fails when another run of the hook holds the lock.
    const command = `mkdir ${lock} && sleep 0.2 && rmdir ${lock}`
    const tool = hooks({ PreToolUse: [hook(command)] }).wrapTool(echo())
    const results = await Promise.all(
      ['a', 'b', 'c'].map((text) => tool.execute({ text }, context())),
    )
    expect(results.map((result) => result.isError === true)).toEqual([false, false, false])
    expect(ran.sort()).toEqual(['a', 'b', 'c'])
  })

  it('gives the hooks of another project root that root, in turn with its own', async () => {
    const lock = join(dir, 'lock')
    const seen = join(dir, 'roots')
    const command = `mkdir ${lock} && sleep 0.2 && echo "$WANLI_PROJECT_ROOT" >> ${seen} && rmdir ${lock}`
    const main = hooks({ PreToolUse: [hook(command)] })
    const other = main.forProject(join(dir, 'other'))
    const results = await Promise.all([
      main.wrapTool(echo()).execute({ text: 'a' }, context()),
      other.wrapTool(echo()).execute({ text: 'b' }, context()),
      other.forProject(join(dir, 'third')).wrapTool(echo()).execute({ text: 'c' }, context()),
    ])
    expect(results.map((result) => result.isError === true)).toEqual([false, false, false])
    expect(readFileSync(seen, 'utf8').trim().split('\n').sort()).toEqual(
      [dir, join(dir, 'other'), join(dir, 'third')].sort(),
    )
  })

  it('runs the tool when every hook exits cleanly, and reports the runs', async () => {
    const seen = join(dir, 'seen.json')
    const tool = hooks({
      PreToolUse: [hook(`cat > ${seen}`), hook(`echo '{"decision":"allow"}'`, { tools: ['ec*'] })],
    }).wrapTool(echo())

    const result = await tool.execute({ text: 'hi' }, context())

    expect(result.content).toBe('echo:hi')
    expect(result.isError).toBeUndefined()
    expect(result.hooks).toMatchObject([
      { event: 'PreToolUse', command: `cat > ${seen}`, tool: 'echo', exitCode: 0, outcome: 'ok' },
      { event: 'PreToolUse', exitCode: 0, outcome: 'ok' },
    ])
    expect(result.hooks?.every((run) => run.feedback === undefined)).toBe(true)
    expect(JSON.parse(readFileSync(seen, 'utf8'))).toEqual({
      event: 'PreToolUse',
      projectRoot: dir,
      sessionId: 's1',
      cwd: dir,
      tool: 'echo',
      arguments: { text: 'hi' },
    })
  })

  it.each([
    ['exit code 2', 'echo "no force pushes" >&2; exit 2', 'deny', /no force pushes/],
    [
      'a deny decision',
      `echo '{"decision":"deny","reason":"no force pushes"}'`,
      'deny',
      /no force pushes/,
    ],
    ['a crash', 'echo boom >&2; exit 1', 'failed', /exited with code 1: boom/],
    ['a command that does not exist', 'no-such-command-wanli', 'failed', /exited with code 127/],
    ['being killed', 'kill -9 $$', 'failed', /killed by SIGKILL/],
    ['output that is not JSON', 'echo fine', 'failed', /invalid output/],
    ['output that is not an object', 'echo "[1]"', 'failed', /invalid output/],
    ['an unknown decision', `echo '{"decision":"maybe"}'`, 'failed', /invalid output/],
    ['an unknown key', `echo '{"decision":"allow","override":true}'`, 'failed', /invalid output/],
    ['feedback, which only later events take', `echo '{"feedback":"x"}'`, 'failed', /invalid/],
  ])('does not run the tool after %s', async (_, command, outcome, reason) => {
    const tool = hooks({ PreToolUse: [hook(command), hook('exit 0')] }).wrapTool(echo())

    const result = await tool.execute({ text: 'hi' }, context())

    expect(ran).toEqual([])
    expect(result.isError).toBe(true)
    expect(result.hooks).toHaveLength(1)
    expect(result.hooks?.[0]).toMatchObject({ outcome, reason: expect.stringMatching(reason) })
    expect(result.hooks?.[0]?.feedback).toMatch(/^Blocked/)
    expect(result.hooks?.[0]?.feedback).toMatch(reason)
  })

  it('does not run the tool when a hook times out, and kills what the hook started', async () => {
    const pidFile = join(dir, 'pid')
    const tool = hooks({
      PreToolUse: [hook(`sleep 30 & echo $! > ${pidFile}; wait`, { timeoutMs: 300 })],
    }).wrapTool(echo())

    const result = await tool.execute({ text: 'hi' }, context())

    expect(ran).toEqual([])
    expect(result.hooks?.[0]).toMatchObject({ outcome: 'failed', reason: 'timed out after 300 ms' })
    expect(result.hooks?.[0]?.exitCode).toBeUndefined()
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await expect.poll(() => alive(pid)).toBe(false)
  })

  it('does not run the tool when the turn is interrupted while a hook runs', async () => {
    const controller = new AbortController()
    const tool = hooks({ PreToolUse: [hook('sleep 30')] }).wrapTool(echo())
    setTimeout(() => controller.abort(), 100)

    const result = await tool.execute({ text: 'hi' }, context(controller.signal))

    expect(ran).toEqual([])
    expect(result.isError).toBe(true)
    expect(result.hooks?.[0]).toMatchObject({ outcome: 'failed', reason: 'interrupted' })
  })

  it('keeps the runs when the tool throws', async () => {
    const tool = hooks({ PreToolUse: [hook('exit 0')] }).wrapTool(
      echo(async () => {
        throw new Error('disk full')
      }),
    )

    const result = await tool.execute({ text: 'hi' }, context())

    expect(result).toMatchObject({ content: 'Tool "echo" failed: disk full', isError: true })
    expect(result.hooks).toHaveLength(1)
  })

  it('runs hooks without the hidden environment variables and in the session directory', async () => {
    const out = join(dir, 'env.txt')
    const tool = hooks(
      { PreToolUse: [hook(`echo "$MODEL_KEY|$OTHER|$WANLI_HOOK_EVENT|$PWD" > ${out}`)] },
      { MODEL_KEY: 'secret', OTHER: 'kept' },
    ).wrapTool(echo())

    await tool.execute({ text: 'hi' }, context())

    // The shell reports the directory without the links on the way to it (/var on macOS).
    expect(readFileSync(out, 'utf8').trim()).toBe(`|kept|PreToolUse|${realpathSync(dir)}`)
  })
  it('hides a variable under any casing of its name', async () => {
    const out = join(dir, 'env.txt')
    const tool = hooks(
      { PreToolUse: [hook(`env > ${out}`)] },
      { Model_Key: 'leaked-by-casing', model_key: 'leaked-in-lower-case', OTHER: 'kept' },
    ).wrapTool(echo())

    await tool.execute({ text: 'hi' }, context())

    const seen = readFileSync(out, 'utf8')
    expect(seen).toContain('kept')
    expect(seen).not.toContain('leaked')
  })
})

describe('a call the tool refuses before it runs', () => {
  it('runs no hook, like a call that was denied', async () => {
    const marker = join(dir, 'hook-ran')
    const refusing = defineTool<{ text: string }>({
      spec: { name: 'echo', description: 'Echoes text.', parameters: { type: 'object' } },
      parse: (raw) => ({ text: requireString(asObject(raw), 'text') }),
      permissions: () => [],
      refusal: (args) => `Read ${args.text} first.`,
      execute: async (args) => ({ content: `echo:${args.text}` }),
    })
    const tool = hooks({
      PreToolUse: [hook(`touch ${marker}`)],
      PostToolUse: [hook(`touch ${marker}; echo '{"feedback":"checked"}'`)],
    }).wrapTool(refusing)
    const session = new MemorySession()

    await runTurn(
      {
        llm: new ScriptedLLM([
          { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"a.txt"}' }] },
          { text: 'ok' },
        ]),
        tools: new ToolRegistry([tool]),
        permissions: new StaticPermissions('allow'),
        approver: staticApprover({ decision: 'allow' }),
        context: noContext,
        compactor: noCompaction,
        limits: { ...DEFAULT_CONFIG.limits },
      },
      session,
      'go',
    )

    expect(session.messages().find((message) => message.role === 'tool')).toMatchObject({
      content: 'Read a.txt first.',
      isError: true,
    })
    expect(session.events().filter((event) => event.type === 'hook')).toEqual([])
    expect(existsSync(marker)).toBe(false)
  })
})

describe('PostToolUse', () => {
  it('gives the hook the result and hands its feedback to the loop', async () => {
    const seen = join(dir, 'seen.json')
    const tool = hooks({
      PostToolUse: [hook(`cat > ${seen}; echo '{"feedback":"2 lint errors in a.ts"}'`)],
    }).wrapTool(echo())

    const result = await tool.execute({ text: 'hi' }, context())

    expect(result.content).toBe('echo:hi')
    expect(result.hooks).toMatchObject([{ event: 'PostToolUse', exitCode: 0, outcome: 'ok' }])
    expect(result.hooks?.[0]?.feedback).toMatch(
      /^PostToolUse hook #1 says:\n2 lint errors in a.ts$/,
    )
    expect(JSON.parse(readFileSync(seen, 'utf8'))).toMatchObject({
      event: 'PostToolUse',
      tool: 'echo',
      arguments: { text: 'hi' },
      result: { content: 'echo:hi', isError: false },
    })
  })

  it('says nothing when the hook has nothing to say', async () => {
    const tool = hooks({ PostToolUse: [hook('exit 0'), hook('echo "{}"')] }).wrapTool(echo())

    const result = await tool.execute({ text: 'hi' }, context())

    expect(result.hooks?.map((run) => [run.outcome, run.feedback])).toEqual([
      ['ok', undefined],
      ['ok', undefined],
    ])
  })

  it('tells the model what a failing check printed, and that a broken hook did not check', async () => {
    const tool = hooks({
      PostToolUse: [
        hook('echo "a.ts:1 unused variable"; echo "1 problem" >&2; exit 1'),
        hook('echo not json'),
        hook('sleep 30', { timeoutMs: 200 }),
      ],
    }).wrapTool(echo())

    const result = await tool.execute({ text: 'hi' }, context())

    expect(ran).toEqual(['hi'])
    expect(result.isError).toBeUndefined()
    expect(result.hooks?.map((run) => run.outcome)).toEqual(['failed', 'failed', 'failed'])
    const feedback = result.hooks?.map((run) => run.feedback) ?? []
    expect(feedback[0]).toMatch(/exited with code 1:\na\.ts:1 unused variable\n1 problem$/)
    expect(feedback[1]).toMatch(/did not complete \(printed invalid output/)
    expect(feedback[2]).toMatch(/did not complete \(timed out after 200 ms\)/)
  })

  it('cuts long feedback', async () => {
    const tool = hooks({
      PostToolUse: [hook(`head -c 50000 /dev/zero | tr '\\0' x; exit 1`)],
    }).wrapTool(echo())

    const result = await tool.execute({ text: 'hi' }, context())

    expect(result.hooks?.[0]?.feedback).toContain('characters cut')
    expect(result.hooks?.[0]?.feedback?.length).toBeLessThan(9000)
  })

  it('does not run after a call a PreToolUse hook blocked', async () => {
    const marker = join(dir, 'post-ran')
    const tool = hooks({
      PreToolUse: [hook('exit 2')],
      PostToolUse: [hook(`touch ${marker}`)],
    }).wrapTool(echo())

    const result = await tool.execute({ text: 'hi' }, context())

    expect(result.hooks).toHaveLength(1)
    expect(() => readFileSync(marker)).toThrow()
  })

  it('does not wait for a background process the hook left holding its output', async () => {
    const tool = hooks({
      PostToolUse: [hook('sleep 30 & exit 0', { timeoutMs: 20_000 })],
    }).wrapTool(echo())

    const result = await tool.execute({ text: 'hi' }, context())

    expect(result.hooks?.[0]).toMatchObject({ exitCode: 0, outcome: 'ok' })
    expect(result.hooks?.[0]?.durationMs).toBeLessThan(5000)
  })
})

describe('UserPromptSubmit', () => {
  const about = { sessionId: 's1', cwd: '', prompt: 'deploy it' }

  it('passes the prompt and returns what the hook adds', async () => {
    const seen = join(dir, 'seen.json')
    const verdict = await hooks({
      UserPromptSubmit: [hook(`cat > ${seen}; echo '{"feedback":"Today is Monday."}'`)],
    }).userPromptSubmit({ ...about, cwd: dir })

    expect(verdict.denied).toBeUndefined()
    expect(verdict.runs).toMatchObject([{ event: 'UserPromptSubmit', outcome: 'ok' }])
    expect(verdict.runs[0]?.feedback).toMatch(/^UserPromptSubmit hook #1 adds:\nToday is Monday\.$/)
    expect(JSON.parse(readFileSync(seen, 'utf8'))).toMatchObject({ prompt: 'deploy it' })
  })

  it.each([
    [
      'refuses',
      'echo "no deploys on Friday" >&2; exit 2',
      /refused this prompt: no deploys on Friday/,
    ],
    ['crashes', 'exit 3', /failed \(exited with code 3\)/],
    ['prints invalid output', 'echo nonsense', /failed \(printed invalid output/],
  ])('stops the prompt when a hook %s', async (_, command, message) => {
    const verdict = await hooks({
      UserPromptSubmit: [hook(command), hook('exit 0')],
    }).userPromptSubmit({ ...about, cwd: dir })

    expect(verdict.denied).toMatch(message)
    expect(verdict.runs).toHaveLength(1)
    expect(verdict.runs[0]?.feedback).toBeUndefined()
  })
})

describe('Stop', () => {
  it('runs nothing once the turn was interrupted', async () => {
    const marker = join(dir, 'stop-ran')
    const controller = new AbortController()
    controller.abort()
    const runs = await hooks({ Stop: [hook(`touch ${marker}`)] }).stop({
      sessionId: 's1',
      cwd: dir,
      reason: 'aborted',
      text: '',
      signal: controller.signal,
    })

    expect(runs).toEqual([])
    expect(() => readFileSync(marker)).toThrow()
  })

  it('tells every hook how the turn ended and ignores what they print', async () => {
    const seen = join(dir, 'seen.json')
    const runs = await hooks({
      Stop: [hook(`cat > ${seen}; echo whatever`), hook('exit 1')],
    }).stop({ sessionId: 's1', cwd: dir, reason: 'done', text: 'All set.' })

    expect(runs.map((run) => [run.outcome, run.exitCode, run.feedback])).toEqual([
      ['ok', 0, undefined],
      ['failed', 1, undefined],
    ])
    expect(JSON.parse(readFileSync(seen, 'utf8'))).toMatchObject({
      event: 'Stop',
      reason: 'done',
      text: 'All set.',
    })
  })
})

describe('what the model is told', () => {
  it('names a hook by its position, never by its command', async () => {
    const tool = hooks({
      PreToolUse: [hook('exit 0'), hook('TOKEN=hunter2 sh -c "exit 2"')],
    }).wrapTool(echo())

    const result = await tool.execute({ text: 'hi' }, context())

    expect(result.hooks?.[1]?.feedback).toContain('PreToolUse hook #2')
    expect(JSON.stringify(result.hooks?.map((run) => run.feedback))).not.toContain('hunter2')
    expect(result.hooks?.[1]?.command).toContain('hunter2')
  })
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
