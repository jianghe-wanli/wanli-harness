import { Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { AgentEvent, Decision, PermissionRequest } from '../core/types.ts'
import { Printer } from './printer.ts'
import { createRenderer, createSubagentTracker } from './render.ts'
import { createStyle } from './style.ts'
import { call, cli, fakeTaskTool, type FakeAppSpec } from './testkit.test.ts'

const task = call('t1', 'task', { description: 'find the bug', prompt: 'look everywhere' })

function delegating(subSteps: Parameters<typeof fakeTaskTool>[1]): FakeAppSpec {
  return {
    steps: [{ text: 'Delegating.', toolCalls: [task] }, { text: 'All done.' }],
    tools: (env) => [fakeTaskTool(env, subSteps)],
  }
}

const exploring = [
  { text: 'SUBAGENT-THOUGHTS', toolCalls: [call('s1', 'read', { path: '/work/a.ts' })] },
  { toolCalls: [call('s2', 'bash', { command: 'false --flag' })] },
  { text: 'SUBAGENT-REPORT' },
]

function render(events: AgentEvent[]): string {
  let text = ''
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      text += chunk.toString('utf8')
      done()
    },
  })
  const draw = createRenderer({
    out: new Printer(stream),
    style: createStyle(false),
    showText: true,
    transient: false,
  })
  for (const event of events) draw(event)
  return text
}

describe('subagent display', () => {
  it('draws the tool calls of a subagent indented below its task call, without its text', async () => {
    const t = cli(delegating(exploring))
    expect(await t.run([], 'fix it\n/exit\n')).toBe(0)

    const out = t.out()
    expect(out).toContain('\n▸ task: find the bug\n')
    expect(out).toMatch(/\n {2}✓ read \/work\/a\.ts \(\d+ms\)\n/)
    expect(out).toMatch(/\n {2}✗ bash false --flag \(\d+ms\) error: exit code 1 boom\n/)
    expect(out).toContain('\n  subagent finished · 3 step(s)\n')
    expect(out).toMatch(/\n✓ task find the bug \(\d+ms\)\n/)
    expect(out).not.toContain('SUBAGENT-THOUGHTS')
    expect(out).not.toContain('SUBAGENT-REPORT')

    const order = ['Delegating.', '▸ task', '✓ read', '✗ bash', 'subagent finished', '✓ task']
    const positions = order.map((text) => out.indexOf(text))
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
    expect(out.indexOf('All done.')).toBeGreaterThan(out.indexOf('✓ task'))
  })

  it('replaces the running-tool placeholder of the task call on a colour terminal', async () => {
    const t = cli(delegating(exploring), { tty: true })
    expect(await t.run([], 'fix it\n/exit\n')).toBe(0)
    expect(t.out()).toContain('▸\u001b[39m \u001b[1mtask: find the bug')
    expect(t.out()).toMatch(/… task find the bug\u001b\[22m\r\u001b\[2K/)
  })

  it('says why a subagent stopped early, with its steps', () => {
    const out = render([
      { type: 'tool_start', call: task },
      {
        type: 'subagent',
        call: task,
        event: {
          type: 'assistant_message',
          message: { role: 'assistant', content: '' },
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      },
      { type: 'subagent', call: task, event: { type: 'turn_end', reason: 'max_steps' } },
    ])
    expect(out).toBe('▸ task: find the bug\n  subagent stopped at its step limit · 1 step(s)\n')
  })

  it('counts the steps of each task call separately', async () => {
    const second = call('t2', 'task', { description: 'second look', prompt: 'again' })
    const t = cli({
      steps: [{ toolCalls: [task] }, { toolCalls: [second] }, { text: 'ok' }],
      tools: (env) => [
        fakeTaskTool(env, [
          { toolCalls: [call('s1', 'read', { path: '/a' })] },
          { text: 'r1' },
          { text: 'r2' },
        ]),
      ],
    })
    expect(await t.run([], 'go\n/exit\n')).toBe(0)
    expect(t.out()).toContain('subagent finished · 2 step(s)')
    expect(t.out()).toContain('▸ task: second look\n  subagent finished · 1 step(s)')
  })

  it('keeps one header and the full step count when a child call reuses the id of its task', async () => {
    const t = cli(
      delegating([
        { toolCalls: [call('t1', 'read', { path: '/work/a.ts' })] },
        { toolCalls: [call('t1', 'read', { path: '/work/b.ts' })] },
        { text: 'r' },
      ]),
    )
    expect(await t.run([], 'fix it\n/exit\n')).toBe(0)
    expect(t.out().split('▸ task: find the bug')).toHaveLength(2)
    expect(t.out()).toContain('subagent finished · 3 step(s)')
  })

  it('shows a denial inside a subagent below its task call', async () => {
    const t = cli({
      ...delegating([{ toolCalls: [call('s1', 'bash', { command: 'rm -rf /' })] }, { text: 'r' }]),
      decide: (request) => (request.kind === 'exec' ? 'deny' : 'allow'),
    })
    expect(await t.run(['-p', 'go'])).toBe(0)
    expect(t.err()).toContain(
      '\n▸ task: find the bug\n  denied: run rm -rf / — test policy says deny',
    )
    expect(t.world.executed).toEqual([])
  })

  it('does not let a task description write escape sequences', async () => {
    const evil = call('t1', 'task', {
      description: 'x\u001b]0;owned\u0007\nfake line',
      prompt: 'p',
    })
    const out = render([
      { type: 'subagent', call: evil, event: { type: 'turn_end', reason: 'done' } },
    ])
    expect(out).toBe('▸ task: x]0;owned fake line\n  subagent finished · 0 step(s)\n')
  })
})

describe('approval prompts while a subagent runs', () => {
  const askWrites = (request: PermissionRequest): Decision =>
    request.kind === 'write' ? 'ask' : 'allow'
  const write = (id: string) => call(id, 'write', { path: '/work/a.txt', content: 'new' })

  it('says the request comes from a subagent, and only then', async () => {
    const t = cli({
      steps: [{ toolCalls: [task] }, { toolCalls: [write('c2')] }, { text: 'done' }],
      tools: (env) => [fakeTaskTool(env, [{ toolCalls: [write('s1')] }, { text: 'r' }])],
      decide: askWrites,
    })
    expect(await t.run([], 'go\ny\ny\n/exit\n')).toBe(0)

    const out = t.out()
    expect(out.split('Permission required')).toHaveLength(3)
    expect(out.split('Asked by a subagent')).toHaveLength(2)
    const fromSubagent = out.indexOf('Asked by a subagent (task: find the bug), not by the main')
    expect(fromSubagent).toBeGreaterThan(out.indexOf('▸ task: find the bug'))
    expect(fromSubagent).toBeLessThan(out.indexOf('Permission required'))
    expect(t.world.executed).toEqual(['write /work/a.txt', 'write /work/a.txt'])
  })

  it('tracks which call runs a subagent from the events of the turn', () => {
    const tracker = createSubagentTracker()
    const other = call('c9', 'read', { path: '/a' })
    const result = { content: 'ok' }
    tracker.observe({ type: 'tool_start', call: task })
    expect(tracker.current()).toBeUndefined()
    tracker.observe({ type: 'subagent', call: task, event: { type: 'tool_start', call: other } })
    expect(tracker.current()).toEqual(task)
    tracker.observe({
      type: 'subagent',
      call: task,
      event: { type: 'tool_end', call: other, result, durationMs: 1 },
    })
    expect(tracker.current()).toEqual(task)
    tracker.observe({ type: 'tool_end', call: task, result, durationMs: 1 })
    expect(tracker.current()).toBeUndefined()

    tracker.observe({ type: 'subagent', call: task, event: { type: 'tool_start', call: other } })
    tracker.observe({ type: 'turn_end', reason: 'aborted' })
    expect(tracker.current()).toBeUndefined()
  })
})

describe('subagents that run at the same time', () => {
  const other = call('t2', 'task', { description: 'read the docs', prompt: 'all of them' })
  const read = (id: string, path: string): AgentEvent => ({
    type: 'tool_end',
    call: call(id, 'read', { path }),
    result: { content: 'x' },
    durationMs: 1,
  })

  it('says again whose lines follow when they take turns', () => {
    const out = render([
      { type: 'subagent', call: task, event: read('a1', '/work/a.ts') },
      { type: 'subagent', call: other, event: read('b1', '/work/b.ts') },
      { type: 'subagent', call: other, event: read('b2', '/work/c.ts') },
      { type: 'subagent', call: task, event: read('a2', '/work/d.ts') },
    ])
    const lines = out.split('\n').filter((line) => line.includes('▸') || line.includes('/work/'))
    expect(
      lines.map(
        (line) =>
          line
            .trim()
            .replace(/^▸ /, '> ')
            .split(/ {2,}| · /)[0],
      ),
    ).toEqual([
      expect.stringContaining('find the bug'),
      expect.stringContaining('a.ts'),
      expect.stringContaining('read the docs'),
      expect.stringContaining('b.ts'),
      expect.stringContaining('c.ts'),
      expect.stringContaining('find the bug'),
      expect.stringContaining('d.ts'),
    ])
  })

  it('finds the call an approval request names', () => {
    const tracker = createSubagentTracker()
    tracker.observe({ type: 'tool_start', call: task })
    tracker.observe({ type: 'tool_start', call: other })
    tracker.observe({ type: 'subagent', call: other, event: read('b1', '/work/b.ts') })
    expect(tracker.current()).toEqual(other)
    expect(tracker.call('t1')).toEqual(task)
    expect(tracker.call('nope')).toBeUndefined()
    tracker.reset()
    expect(tracker.call('t1')).toBeUndefined()
  })
})

describe('--json with a subagent', () => {
  it('writes subagent events unchanged, one event per line', async () => {
    const t = cli(delegating(exploring))
    expect(await t.run(['-p', 'go', '--json'])).toBe(0)

    const events = t
      .out()
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as AgentEvent)
    const nested = events.filter((event) => event.type === 'subagent')
    expect(nested.length).toBeGreaterThan(0)
    for (const event of nested) expect(event.call).toEqual(task)
    expect(nested.map((event) => event.event.type)).toEqual([
      'text_delta',
      'assistant_message',
      'tool_start',
      'tool_end',
      'assistant_message',
      'tool_start',
      'tool_end',
      'text_delta',
      'assistant_message',
      'turn_end',
    ])
    expect(nested.at(-1)?.event).toEqual({ type: 'turn_end', reason: 'done' })
    expect(Object.keys(nested[0] as object).sort()).toEqual(['call', 'event', 'type'])
    expect(t.err()).toContain('▸ task: find the bug')
    expect(t.err()).toContain('  subagent finished · 3 step(s)')
  })
})
