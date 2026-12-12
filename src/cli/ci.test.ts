import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createApp, type App } from '../app.ts'
import { defineTool } from '../core/tool.ts'
import type { Tool } from '../core/types.ts'
import { ScriptedLLM, type ScriptedStep } from '../testing/fakes.ts'
import { UsageError, parseArgs } from './args.ts'
import type { HeadlessResult } from './headless.ts'
import { main } from './index.ts'
import { call, cli, tempDir } from './testkit.test.ts'

class Capture extends Writable {
  text = ''

  override _write(chunk: Buffer, _encoding: string, done: () => void): void {
    this.text += chunk.toString('utf8')
    done()
  }
}

/** The CLI over the real app (config, permission engine, tools) with a scripted model. */
function real(steps: ScriptedStep[], userConfig = '', extraTools: Tool[] = []) {
  const cwd = tempDir()
  const home = tempDir()
  writeFileSync(join(home, 'config.yaml'), userConfig)
  writeFileSync(join(cwd, 'a.txt'), 'alpha\n')
  const llm = new ScriptedLLM(steps)
  const stdout = new Capture()
  const stderr = new Capture()
  const apps: App[] = []
  const stdin = new PassThrough()
  stdin.end()
  return {
    cwd,
    llm,
    apps,
    out: () => stdout.text,
    err: () => stderr.text,
    run: (argv: string[]) =>
      main(argv, {
        stdin,
        stdout,
        stderr,
        cwd,
        env: { WANLI_HOME: home },
        createApp: async (options) => {
          const app = await createApp({ ...options, llm })
          for (const tool of extraTools) app.tools.register(tool)
          apps.push(app)
          return app
        },
        onInterrupt: () => () => {},
      }),
  }
}

function resultLine(out: string): HeadlessResult {
  const lines = out.split('\n')
  expect(lines.pop()).toBe('')
  return JSON.parse(lines.at(-1) ?? '') as HeadlessResult
}

function toolResults(llm: ScriptedLLM): string[] {
  return (llm.requests.at(-1)?.messages ?? []).flatMap((message) =>
    message.role === 'tool' ? [message.content] : [],
  )
}

const PRICED =
  'pricing:\n  inputPerMillion: 1000000\n  cachedInputPerMillion: 0\n  outputPerMillion: 0\n'

describe('flags that restrict a run', () => {
  it('parses limits and denied tools', () => {
    const parsed = parseArgs([
      '-p',
      'go',
      '--max-steps=3',
      '--max-turn-tokens',
      '5000',
      '--max-cost',
      '0.25',
      '--deny-tool',
      'bash',
      '--deny-tool',
      'write',
      '--deny-tool',
      'bash',
    ])
    expect(parsed).toMatchObject({
      kind: 'run',
      options: { maxSteps: 3, maxTurnTokens: 5000, maxCost: 0.25, denyTools: ['bash', 'write'] },
    })
  })

  it.each([
    [['--max-steps', '0']],
    [['--max-steps', '1.5']],
    [['--max-steps', 'many']],
    [['--max-turn-tokens', '-5']],
    [['-p', 'go', '--max-cost', '0']],
    [['-p', 'go', '--max-cost', '1e3']],
    [['--max-cost', '1']],
    [['--deny-tool', ' ']],
    [['--deny-tool']],
  ])('rejects %j', (argv) => {
    expect(() => parseArgs(argv)).toThrow(UsageError)
  })

  it('lowers the configured step limit and never raises it', async () => {
    const lowered = real([{ text: 'ok' }], 'limits:\n  maxSteps: 10\n')
    expect(await lowered.run(['-p', 'go', '--max-steps', '4'])).toBe(0)
    expect(lowered.apps[0]?.config.limits.maxSteps).toBe(4)

    const kept = real([{ text: 'ok' }], 'limits:\n  maxSteps: 10\n')
    expect(await kept.run(['-p', 'go', '--max-steps', '40'])).toBe(0)
    expect(kept.apps[0]?.config.limits.maxSteps).toBe(10)
  })

  it('sets a token budget where none is configured and keeps a lower configured one', async () => {
    const unset = real([{ text: 'ok' }])
    expect(await unset.run(['-p', 'go', '--max-turn-tokens', '9000'])).toBe(0)
    expect(unset.apps[0]?.config.limits.maxTurnTokens).toBe(9000)
    expect(unset.apps[0]?.config.subagents.maxTurnTokens).toBe(9000)

    const lower = real([{ text: 'ok' }], 'limits:\n  maxTurnTokens: 500\n')
    expect(await lower.run(['-p', 'go', '--max-turn-tokens', '9000'])).toBe(0)
    expect(lower.apps[0]?.config.limits.maxTurnTokens).toBe(500)
  })

  it('exits 3 when the turn stops at --max-steps or --max-turn-tokens', async () => {
    const read = { toolCalls: [call('c1', 'read', { path: 'a.txt' })] }
    const steps = real([read, { text: 'never asked for' }])
    expect(await steps.run(['-p', 'go', '--json', '--max-steps', '1'])).toBe(3)
    expect(resultLine(steps.out())).toMatchObject({ reason: 'max_steps', exitCode: 3, steps: 1 })
    expect(steps.err()).toContain('step limit reached')

    const tokens = real([read, { text: 'never asked for' }])
    expect(await tokens.run(['-p', 'go', '--json', '--max-turn-tokens', '15'])).toBe(3)
    expect(resultLine(tokens.out())).toMatchObject({ reason: 'token_budget', exitCode: 3 })
    expect(tokens.llm.requests).toHaveLength(1)
  })

  it('--deny-tool denies a tool that the mode and a user allow rule would let through', async () => {
    const config = 'permissions:\n  rules:\n    - { action: allow, tool: read, match: "**" }\n'
    const t = real(
      [
        { toolCalls: [call('c1', 'read', { path: 'a.txt' })] },
        { toolCalls: [call('c2', 'bash', { command: 'echo hi > made.txt' })] },
        { toolCalls: [call('c3', 'glob', { pattern: '*.txt' })] },
        { text: 'could not' },
      ],
      config,
    )
    const argv = ['-p', 'go', '--json', '--mode', 'yolo', '--sandbox', 'off']
    expect(await t.run([...argv, '--deny-tool', 'read', '--deny-tool=bash'])).toBe(0)

    const [read, bash, glob] = toolResults(t.llm)
    expect(read).toMatch(/^Permission denied: .*deny read/)
    expect(bash).toMatch(/^Permission denied: .*deny bash/)
    expect(glob).toContain('a.txt')
    expect(existsSync(join(t.cwd, 'made.txt'))).toBe(false)
    expect(resultLine(t.out())).toMatchObject({ reason: 'done', permissionDenials: 2 })
  })

  it('--deny-tool task does not offer subagents', async () => {
    const t = real([{ text: 'ok' }])
    expect(await t.run(['-p', 'go', '--deny-tool', 'task'])).toBe(0)
    expect(t.llm.requests[0]?.tools?.map((tool) => tool.name)).not.toContain('task')
    expect(t.apps[0]?.tools.get('task')).toBeUndefined()
  })

  it('ask_user fails at once in a headless run and tells the model to go on without asking', async () => {
    const t = real([
      { toolCalls: [call('q1', 'ask_user', { question: 'Which db?', options: ['pg', 'sqlite'] })] },
      { text: 'assumed sqlite' },
    ])
    expect(await t.run(['-p', 'go', '--json'])).toBe(0)
    const [result] = toolResults(t.llm)
    expect(result).toContain(
      'No user is available to answer questions in this run (headless mode (-p))',
    )
    expect(result).toContain('Do not ask again')
    expect(resultLine(t.out())).toMatchObject({ reason: 'done', text: 'assumed sqlite' })
  })

  it('--deny-tool ask_user does not offer the tool', async () => {
    const offered = real([{ text: 'ok' }])
    expect(await offered.run(['-p', 'go'])).toBe(0)
    expect(offered.llm.requests[0]?.tools?.map((tool) => tool.name)).toContain('ask_user')

    const t = real([{ text: 'ok' }])
    expect(await t.run(['-p', 'go', '--deny-tool', 'ask_user'])).toBe(0)
    expect(t.llm.requests[0]?.tools?.map((tool) => tool.name)).not.toContain('ask_user')
    expect(t.apps[0]?.tools.get('ask_user')).toBeUndefined()
  })

  it('--deny-tool todo does not offer the todo list', async () => {
    const t = real([{ text: 'ok' }])
    expect(await t.run(['-p', 'go', '--deny-tool', 'todo'])).toBe(0)
    expect(t.llm.requests[0]?.tools?.map((tool) => tool.name)).not.toContain('todo')
    expect(t.apps[0]?.tools.get('todo')).toBeUndefined()
  })

  it('refuses to run with a --deny-tool that names no tool', async () => {
    const t = real([{ text: 'ok' }])
    expect(await t.run(['-p', 'go', '--deny-tool', 'bsah'])).toBe(2)
    expect(t.err()).toContain('no tool named "bsah"')
    expect(t.err()).toContain('bash')
    expect(t.llm.requests).toHaveLength(0)
  })

  it('--max-cost stops the run with exit 3 once the cost is reached', async () => {
    const read = (id: string) => ({ toolCalls: [call(id, 'read', { path: 'a.txt' })] })
    const t = real([read('c1'), read('c2'), read('c3'), { text: 'never' }], PRICED)
    expect(await t.run(['-p', 'go', '--json', '--max-cost', '15'])).toBe(3)

    // 10 input tokens per request at 1 per token: the second request reaches 15.
    expect(t.llm.requests).toHaveLength(2)
    expect(resultLine(t.out())).toMatchObject({
      reason: 'cost_budget',
      exitCode: 3,
      cost: 20,
      currency: 'USD',
      usage: { inputTokens: 20, outputTokens: 10 },
    })
    expect(t.err()).toContain('of --max-cost 15; stopping]')
    // The call the limit cut short says so; nobody interrupted it.
    expect(t.out()).toContain('Stopped because the --max-cost limit was reached before')
    expect(t.out()).not.toContain('Interrupted by the user')
    expect(t.err()).not.toContain('[interrupted]')
  })

  it('prices the replies of a running subagent with the rates of the model that made them', async () => {
    let stopped: boolean | undefined
    // Stands for a subagent on another model: one reply of 10 input tokens, not in the log yet.
    const nested = defineTool<unknown>({
      spec: { name: 'nested', description: 'Runs a nested agent.', parameters: { type: 'object' } },
      parse: (raw) => raw,
      permissions: () => [],
      async execute(_args, ctx) {
        ctx.emit?.({
          type: 'assistant_message',
          message: { role: 'assistant', content: 'inner' },
          usage: { inputTokens: 10, outputTokens: 0 },
          model: 'dear-model',
        })
        stopped = ctx.signal.aborted
        return { content: 'nested ran' }
      },
    })
    const priced = `${PRICED}  models:\n    dear-model:\n      inputPerMillion: 3000000\n      outputPerMillion: 0\n`
    const t = real([{ toolCalls: [call('c1', 'nested', {})] }, { text: 'never' }], priced, [nested])
    // 10 for the outer request, then 30 for the inner one: 20 at the outer model's rate would stay below 25.
    expect(await t.run(['-p', 'go', '--json', '--max-cost', '25'])).toBe(3)
    expect(stopped).toBe(true)
    expect(t.llm.requests).toHaveLength(1)
    expect(t.err()).toContain('of --max-cost 25; stopping]')
  })

  it.each([
    ['at the input price, with a warning, when they have no price', '', 20, true],
    [
      'at their own price when it is configured',
      '  cacheWriteInputPerMillion: 3000000\n',
      40,
      false,
    ],
    ['as free when their price is 0', '  cacheWriteInputPerMillion: 0\n', 10, false],
  ])('--max-cost counts cache writes %s', async (_name, price, cost, warns) => {
    const nested = defineTool<unknown>({
      spec: { name: 'nested', description: 'Runs a nested agent.', parameters: { type: 'object' } },
      parse: (raw) => raw,
      permissions: () => [],
      async execute(_args, ctx) {
        ctx.emit?.({
          type: 'assistant_message',
          message: { role: 'assistant', content: 'inner' },
          usage: { inputTokens: 10, outputTokens: 0, cacheWriteInputTokens: 10 },
        })
        return { content: 'nested ran' }
      },
    })
    const t = real(
      [{ toolCalls: [call('c1', 'nested', {})] }, { text: 'never' }],
      `${PRICED}${price}`,
      [nested],
    )
    // 10 for the outer request, then the inner one: 10 tokens, all written to the cache.
    const stops = cost >= 15
    expect(await t.run(['-p', 'go', '--json', '--max-cost', '15'])).toBe(stops ? 3 : 0)
    expect(t.llm.requests).toHaveLength(stops ? 1 : 2)
    expect(t.err().includes('cache writes have no price')).toBe(warns)
  })

  it('stops at a cost that only rounding keeps below --max-cost', async () => {
    const read = (id: string) => ({ toolCalls: [call(id, 'read', { path: 'a.txt' })] })
    // Three requests at 0.7 each: floats sum them to just under 2.1.
    const priced = 'pricing:\n  inputPerMillion: 70000\n  outputPerMillion: 0\n'
    const t = real([read('c1'), read('c2'), read('c3'), read('c4'), { text: 'never' }], priced)
    expect(0.7 + 0.7 + 0.7).toBeLessThan(2.1)
    expect(await t.run(['-p', 'go', '--json', '--max-cost', '2.1'])).toBe(3)
    expect(t.llm.requests).toHaveLength(3)
  })

  it('a run that finishes on the request that reaches --max-cost has completed', async () => {
    const t = real([{ text: 'answer' }], PRICED)
    expect(await t.run(['-p', 'go', '--max-cost', '5'])).toBe(0)
    expect(t.out()).toBe('answer\n')
    // The limit did not stop anything, and the line about it does not say it did.
    expect(t.err()).toContain('cost limit reached: ')
    expect(t.err()).toContain('of --max-cost 5, by the final reply; the run completed]')
    expect(t.err()).not.toContain('stopping')
  })

  it('says it is stopping when an empty reply reaches --max-cost and would have been retried', async () => {
    const t = real([{ text: '' }, { text: 'never' }], PRICED)
    expect(await t.run(['-p', 'go', '--json', '--max-cost', '5'])).toBe(3)
    expect(t.llm.requests).toHaveLength(1)
    expect(resultLine(t.out())).toMatchObject({ reason: 'cost_budget' })
    expect(t.err()).toContain('of --max-cost 5; stopping]')
    expect(t.err()).not.toContain('the run completed')
  })

  it('refuses --max-cost when no price is configured', async () => {
    const t = real([{ text: 'ok' }])
    expect(await t.run(['-p', 'go', '--max-cost', '1'])).toBe(2)
    expect(t.err()).toContain('pricing')
    expect(t.llm.requests).toHaveLength(0)
  })

  it('denies a request that would ask, as nobody can answer in headless mode', async () => {
    const t = real([
      { toolCalls: [call('c1', 'write', { path: 'new.txt', content: 'x' })] },
      { text: 'not written' },
    ])
    expect(await t.run(['-p', 'go', '--json'])).toBe(0)
    expect(existsSync(join(t.cwd, 'new.txt'))).toBe(false)
    expect(toolResults(t.llm)[0]).toContain('nobody is available to approve')
    expect(resultLine(t.out())).toMatchObject({ permissionDenials: 1 })
  })
})

describe('the result line of --json', () => {
  it('comes last and carries reason, text, usage and session id', async () => {
    const t = cli({
      steps: [{ toolCalls: [call('c1', 'bash', { command: 'ls' })] }, { text: 'all good' }],
    })
    expect(await t.run(['-p', 'go', '--json'])).toBe(0)

    const lines = t.out().trimEnd().split('\n')
    expect(JSON.parse(lines.at(-2) ?? '')).toEqual({ type: 'turn_end', reason: 'done' })
    expect(JSON.parse(lines.at(-1) ?? '')).toEqual({
      type: 'result',
      reason: 'done',
      exitCode: 0,
      text: 'all good',
      sessionId: t.world.store.sessions[0]?.meta.id,
      steps: 2,
      usage: { inputTokens: 20, outputTokens: 10, cachedInputTokens: 0 },
      cost: null,
      currency: null,
      permissionDenials: 0,
    })
  })

  it('reports a failed run with the error and the exit code', async () => {
    const t = cli({ steps: [{ error: new Error('upstream exploded') }] })
    expect(await t.run(['-p', 'go', '--json'])).toBe(1)
    expect(resultLine(t.out())).toMatchObject({
      reason: 'error',
      exitCode: 1,
      text: '',
      error: { code: 'error', message: 'upstream exploded' },
    })

    const empty = cli()
    expect(await empty.run(['-p', '--json'], ' \n')).toBe(2)
    expect(resultLine(empty.out())).toMatchObject({
      reason: 'error',
      exitCode: 2,
      sessionId: null,
      error: { code: 'usage' },
    })
  })

  it('is not written without --json', async () => {
    const t = cli({ steps: [{ text: 'plain' }] })
    expect(await t.run(['-p', 'go'])).toBe(0)
    expect(t.out()).toBe('plain\n')
  })
})
