import { describe, expect, it } from 'vitest'
import type { Config } from '../core/config.ts'
import type { AgentEvent, Compactor } from '../core/types.ts'
import { call, cli, fakeTaskTool } from './testkit.test.ts'

const priced = (config: Config): void => {
  config.pricing = {
    inputPerMillion: 1000,
    cachedInputPerMillion: 100,
    outputPerMillion: 2000,
    currency: 'CNY',
  }
}

/** Compacts once, before the first request, and logs what the summary request cost. */
function compactsOnce(): Compactor {
  let done = false
  return {
    shouldCompact: () => !done,
    async compact({ session }) {
      done = true
      await session.append({
        type: 'usage',
        usage: { inputTokens: 100, outputTokens: 20 },
        model: 'deepseek-flash',
        source: 'compaction',
      })
      return session.append({
        type: 'compaction',
        summary: 'earlier',
        firstKeptSeq: 1,
        tokensBefore: 10,
      })
    },
  }
}

const delegating = {
  steps: [
    { toolCalls: [call('t1', 'task', { description: 'look around', prompt: 'look' })] },
    { text: 'Done.' },
  ],
  tools: (env: Parameters<typeof fakeTaskTool>[0]) => [fakeTaskTool(env, [{ text: 'report' }])],
}

describe('usage and cost after a turn', () => {
  it('shows the tokens of the turn, and no cost when no price is configured', async () => {
    const t = cli({ steps: [{ text: 'hi' }] })
    expect(await t.run([], 'hello\n/exit\n')).toBe(0)
    expect(t.out()).toContain('10 in, 5 out · 1 step(s)')
    expect(t.out()).not.toContain('cost')
  })

  it('shows the cost in the configured currency when prices are configured', async () => {
    const t = cli({ steps: [{ text: 'hi' }], config: priced })
    expect(await t.run([], 'hello\n/exit\n')).toBe(0)
    expect(t.out()).toContain('10 in, 5 out · cost 0.0200 CNY · 1 step(s)')
  })

  it('counts subagent and compaction requests of the turn and says how much they were', async () => {
    const t = cli({ ...delegating, compactor: compactsOnce(), config: priced })
    expect(await t.run([], 'go\n/exit\n')).toBe(0)
    expect(t.out()).toContain(
      '130 in, 35 out (incl. subagents 10 in, 5 out; compaction 100 in, 20 out) · cost 0.2000 CNY · 2 step(s)',
    )
  })

  it('counts only what the turn added, not earlier turns', async () => {
    const t = cli({ steps: [{ text: 'one' }, { text: 'two' }] })
    expect(await t.run([], 'first\nsecond\n/exit\n')).toBe(0)
    expect(t.out().split('10 in, 5 out · 1 step(s)')).toHaveLength(3)
    expect(t.out()).not.toContain('20 in')
  })

  it('still shows what a failed turn used', async () => {
    const t = cli({
      steps: [
        { toolCalls: [call('c1', 'read', { path: '/a' })] },
        { error: new Error('provider down') },
      ],
    })
    expect(await t.run([], 'go\n/exit\n')).toBe(0)
    expect(t.out()).toContain('10 in, 5 out\n')
    expect(t.out()).toContain('error: provider down')
  })

  it('does not let a currency label from the config write escape sequences', async () => {
    const t = cli({
      steps: [{ text: 'hi' }],
      config: (config) => {
        priced(config)
        config.pricing.currency = '\u001b[2JUSD'
      },
    })
    expect(await t.run([], 'hello\n/exit\n')).toBe(0)
    expect(t.out()).toContain('cost 0.0200 [2JUSD')
    expect(t.out()).not.toContain('\u001b')
  })
})

describe('/status usage', () => {
  it('shows session totals with cost, summed over every turn and source', async () => {
    const t = cli({ ...delegating, compactor: compactsOnce(), config: priced })
    expect(await t.run([], 'go\n/status\n/exit\n')).toBe(0)
    const status = t.out().slice(t.out().lastIndexOf('  model'))
    expect(status).toContain(
      'tokens   130 in, 35 out this session (incl. subagents 10 in, 5 out; compaction 100 in, 20 out)',
    )
    expect(status).toContain('cost     0.2000 CNY')
    expect(status).toContain('context  10 of 100000 tokens (0%)')
  })

  it('measures the context only by requests of the main conversation', async () => {
    const t = cli()
    const session = await t.world.store.create({ cwd: t.cwd })
    const usage = (inputTokens: number) => ({ inputTokens, outputTokens: 1 })
    await session.append({ type: 'usage', usage: usage(1000), model: 'deepseek-flash' })
    await session.append({
      type: 'usage',
      usage: usage(90_000),
      model: 'deepseek-flash',
      source: 'subagent',
    })
    await session.append({
      type: 'usage',
      usage: usage(50_000),
      model: 'deepseek-flash',
      source: 'compaction',
    })
    expect(await t.run(['--resume', session.meta.id], '/status\n/exit\n')).toBe(0)
    expect(t.out()).toContain('context  1000 of 100000 tokens (1%)')
    expect(t.out()).toContain('tokens   141000 in, 3 out this session')
    expect(t.out()).not.toContain('cost')
  })

  it('shows cache writes, and marks the cost approximate while they have no price', async () => {
    const run = async (cacheWriteInputPerMillion?: number) => {
      const t = cli({
        config: (config) => {
          priced(config)
          if (cacheWriteInputPerMillion !== undefined) {
            config.pricing.cacheWriteInputPerMillion = cacheWriteInputPerMillion
          }
        },
      })
      const session = await t.world.store.create({ cwd: t.cwd })
      await session.append({
        type: 'usage',
        usage: {
          inputTokens: 1000,
          outputTokens: 0,
          cachedInputTokens: 500,
          cacheWriteInputTokens: 200,
        },
        model: 'deepseek-flash',
      })
      // A request logged before the field existed.
      await session.append({
        type: 'usage',
        usage: { inputTokens: 100, outputTokens: 0 },
        model: 'deepseek-flash',
      })
      expect(await t.run(['--resume', session.meta.id], '/status\n/exit\n')).toBe(0)
      return t.out()
    }
    const unknown = await run()
    expect(unknown).toContain('tokens   1100 in (500 cached, 200 cache write), 0 out this session')
    // 400 plain and 200 written at 1000, 500 cached at 100.
    expect(unknown).toContain('cost     0.6500 CNY (approximate: cache writes have no price')
    const known = await run(1250)
    expect(known).toContain('cost     0.7000 CNY')
    expect(known).not.toContain('approximate')
    expect(await run(0)).toContain('cost     0.4500 CNY')
  })

  it('shows no context figure when only subagent or compaction requests were logged', async () => {
    const t = cli()
    const session = await t.world.store.create({ cwd: t.cwd })
    await session.append({
      type: 'usage',
      usage: { inputTokens: 70_000, outputTokens: 1 },
      model: 'deepseek-flash',
      source: 'subagent',
    })
    expect(await t.run(['--resume', session.meta.id], '/status\n/exit\n')).toBe(0)
    expect(t.out()).not.toContain('context')
    expect(t.out()).toContain('tokens   70000 in, 1 out this session')
  })

  it('marks the cost approximate when part of the usage is from another model', async () => {
    const t = cli({ config: priced })
    const session = await t.world.store.create({ cwd: t.cwd })
    await session.append({
      type: 'usage',
      usage: { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 500_000 },
      model: 'other-model',
    })
    expect(await t.run(['--resume', session.meta.id], '/status\n/exit\n')).toBe(0)
    expect(t.out()).toMatch(/cost {5}550\.00 CNY \(approximate: .*other-model\)/)
  })

  it('prices another model by its own entry, and then the cost is not approximate', async () => {
    const t = cli({
      config: (config) => {
        priced(config)
        config.pricing.models = {
          'other-model': { inputPerMillion: 10, cachedInputPerMillion: 0, outputPerMillion: 0 },
        }
      },
    })
    const session = await t.world.store.create({ cwd: t.cwd })
    await session.append({
      type: 'usage',
      usage: { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 500_000 },
      model: 'other-model',
    })
    expect(await t.run(['--resume', session.meta.id], '/status\n/exit\n')).toBe(0)
    expect(t.out()).toMatch(/cost {5}5\.00 CNY/)
    expect(t.out()).not.toContain('approximate')
  })

  it('shows no cost when every logged request is of a model priced at zero', async () => {
    const t = cli({
      config: (config) => {
        priced(config)
        config.pricing.models = {
          'free-model': { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 },
        }
      },
    })
    const session = await t.world.store.create({ cwd: t.cwd })
    await session.append({
      type: 'usage',
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
      model: 'free-model',
    })
    expect(await t.run(['--resume', session.meta.id], '/status\n/exit\n')).toBe(0)
    expect(t.out()).not.toMatch(/cost\s+\d/)
  })
})

describe('headless usage summary', () => {
  it('writes the summary to stderr and only the answer to stdout', async () => {
    const t = cli({ ...delegating, config: priced })
    expect(await t.run(['-p', 'go'])).toBe(0)
    expect(t.out()).toBe('Done.\n')
    expect(t.err()).toContain(
      'tokens 30 in, 15 out (incl. subagents 10 in, 5 out) · cost 0.0600 CNY · 2 step(s)',
    )
  })

  it('keeps --json stdout to one AgentEvent per line, with the summary on stderr', async () => {
    const t = cli({ ...delegating, config: priced })
    expect(await t.run(['-p', 'go', '--json'])).toBe(0)
    const lines = t.out().trimEnd().split('\n')
    expect(JSON.parse(lines.pop() ?? '')).toMatchObject({ type: 'result', reason: 'done' })
    const events = lines.map((line) => JSON.parse(line) as AgentEvent)
    const known = [
      'text_delta',
      'reasoning_delta',
      'assistant_message',
      'tool_start',
      'tool_end',
      'permission',
      'compaction',
      'turn_end',
      'subagent',
    ]
    for (const event of events) expect(known).toContain(event.type)
    expect(events.at(-1)).toEqual({ type: 'turn_end', reason: 'done' })
    expect(t.out()).not.toContain('tokens ')
    expect(t.err()).toContain('tokens 30 in, 15 out')
  })

  it('reports what was used before a turn failed', async () => {
    const t = cli({
      steps: [
        { toolCalls: [call('c1', 'read', { path: '/a' })] },
        { error: new Error('provider down') },
      ],
    })
    expect(await t.run(['-p', 'go'])).toBe(1)
    expect(t.err()).toContain('tokens 10 in, 5 out\n')
    expect(t.err()).toContain('wanli: error: provider down')
    expect(t.out()).toBe('')
  })
})
