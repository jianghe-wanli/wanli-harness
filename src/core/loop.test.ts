import { describe, expect, it } from 'vitest'
import {
  FakeCheckpointer,
  MemorySession,
  ScriptedLLM,
  StaticPermissions,
  noCompaction,
  noContext,
  staticApprover,
  type ScriptedStep,
} from '../testing/fakes.ts'
import { DEFAULT_CONFIG } from './config.ts'
import { ContextOverflowError, RequestAbortedError, RunLimitError } from './errors.ts'
import { EMPTY_REPLY_REMINDER, UNANSWERED_NOTE, runTurn, type LoopDeps } from './loop.ts'
import { estimateTokens } from './tokens.ts'
import { ToolRegistry, asObject, defineTool, requireString } from './tool.ts'
import type { AgentEvent, Compactor, Message, PermissionVerdict, Tool, ToolCall } from './types.ts'

const echo = defineTool<{ text: string }>({
  spec: {
    name: 'echo',
    description: 'Echoes text.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  parse: (raw) => ({ text: requireString(asObject(raw), 'text') }),
  permissions: (args) => [
    { kind: 'read', tool: 'echo', path: `/workspace/${(args as { text: string }).text}` },
  ],
  execute: async (args) => ({ content: `echo:${args.text}` }),
})

function call(id: string, name: string, args: unknown): ToolCall {
  return { id, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) }
}

function setup(steps: ScriptedStep[], overrides: Partial<LoopDeps> = {}) {
  const llm = new ScriptedLLM(steps)
  const session = new MemorySession()
  const events: AgentEvent[] = []
  const deps: LoopDeps = {
    llm,
    tools: new ToolRegistry([echo]),
    permissions: new StaticPermissions('allow'),
    approver: staticApprover({ decision: 'allow' }),
    context: noContext,
    compactor: noCompaction,
    limits: { ...DEFAULT_CONFIG.limits },
    ...overrides,
  }
  const run = (input: string, signal?: AbortSignal) =>
    runTurn(deps, session, input, { signal, onEvent: (event) => events.push(event) })
  return { llm, session, events, deps, run }
}

function toolMessages(messages: Message[]) {
  return messages.filter((message) => message.role === 'tool')
}

describe('runTurn', () => {
  it('ends when the model answers without tool calls', async () => {
    const { run, session, events } = setup([{ text: 'hello' }])
    const result = await run('hi')

    expect(result).toMatchObject({ reason: 'done', text: 'hello', steps: 1 })
    expect(session.messages().map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(events.map((event) => event.type)).toEqual([
      'text_delta',
      'assistant_message',
      'turn_end',
    ])
  })

  it('names the model that made a reply in its event', async () => {
    const { run, events } = setup([{ text: 'hello' }])
    await run('hi')

    expect(events.find((event) => event.type === 'assistant_message')).toMatchObject({
      model: 'scripted-model',
    })
  })

  it('executes tool calls and feeds results back to the model', async () => {
    const { run, llm, session } = setup([
      { toolCalls: [call('c1', 'echo', { text: 'a' }), call('c2', 'echo', { text: 'b' })] },
      { text: 'done' },
    ])
    const result = await run('go')

    expect(result).toMatchObject({ reason: 'done', steps: 2 })
    expect(result.usage).toMatchObject({ inputTokens: 20, outputTokens: 10 })
    expect(toolMessages(llm.requests[1]!.messages)).toEqual([
      { role: 'tool', toolCallId: 'c1', name: 'echo', content: 'echo:a' },
      { role: 'tool', toolCallId: 'c2', name: 'echo', content: 'echo:b' },
    ])
    expect(session.events().filter((event) => event.type === 'usage')).toHaveLength(2)
  })

  it('reports unknown tools and invalid arguments as tool errors', async () => {
    const { run, session } = setup([
      {
        toolCalls: [
          call('c1', 'nope', {}),
          call('c2', 'echo', '{not json'),
          call('c3', 'echo', { text: 1 }),
        ],
      },
      { text: 'ok' },
    ])
    await run('go')

    const results = toolMessages(session.messages())
    expect(results).toHaveLength(3)
    expect(results.every((message) => message.role === 'tool' && message.isError)).toBe(true)
    expect(results[0]!.content).toContain('Unknown tool "nope"')
    expect(results[2]!.content).toContain('"text" must be a string')
  })

  it('does not execute a denied call and logs the verdict', async () => {
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'echo', { text: 'a' })] }, { text: 'ok' }],
      {
        permissions: new StaticPermissions('deny'),
      },
    )
    await run('go')

    expect(toolMessages(session.messages())[0]).toMatchObject({
      isError: true,
      content: 'Permission denied: static deny',
    })
    expect(session.events().some((event) => event.type === 'permission')).toBe(true)
  })

  it('gives the refusal a tool is bound to give without asking anyone or running the call', async () => {
    let executed = false
    const picky = defineTool<{ text: string }>({
      spec: { name: 'picky', description: 'Refuses.', parameters: { type: 'object' } },
      parse: (raw) => ({ text: requireString(asObject(raw), 'text') }),
      permissions: (args) => [{ kind: 'write', tool: 'picky', path: `/workspace/${args.text}` }],
      refusal: (args) => (args.text === 'a' ? 'Read a first.' : undefined),
      execute: async (args) => {
        executed = true
        return { content: `done:${args.text}` }
      },
    })
    const approver = staticApprover({ decision: 'allow' })
    const { run, session, events } = setup(
      [{ toolCalls: [call('c1', 'picky', { text: 'a' })] }, { text: 'ok' }],
      { tools: new ToolRegistry([picky]), permissions: new StaticPermissions('ask'), approver },
    )
    await run('go')

    expect(toolMessages(session.messages())[0]).toMatchObject({
      isError: true,
      content: 'Read a first.',
    })
    expect(executed).toBe(false)
    expect(approver.asked).toEqual([])
    expect(events.find((event) => event.type === 'tool_end')).toMatchObject({ durationMs: 0 })
  })

  it('asks the approver, remembers the answer and relays feedback', async () => {
    const permissions = new StaticPermissions('ask')
    const approver = staticApprover({ decision: 'deny', remember: 'session', feedback: 'not now' })
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'echo', { text: 'a' })] }, { text: 'ok' }],
      {
        permissions,
        approver,
      },
    )
    await run('go')

    expect(approver.asked).toHaveLength(1)
    expect(permissions.remembered).toMatchObject([{ decision: 'deny', scope: 'session' }])
    expect(toolMessages(session.messages())[0]!.content).toBe(
      'Permission denied by the user. User feedback: not now',
    )
  })

  it('runs the call when the approver allows it', async () => {
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'echo', { text: 'a' })] }, { text: 'ok' }],
      {
        permissions: new StaticPermissions('ask'),
      },
    )
    await run('go')
    expect(toolMessages(session.messages())[0]!.content).toBe('echo:a')
  })

  it('turns a throwing tool into an error result', async () => {
    const boom = defineTool<object>({
      spec: { name: 'boom', description: 'Throws.', parameters: { type: 'object' } },
      parse: () => ({}),
      permissions: () => [],
      execute: async () => {
        throw new Error('kaput')
      },
    })
    const { run, session } = setup([{ toolCalls: [call('c1', 'boom', {})] }, { text: 'ok' }], {
      tools: new ToolRegistry([boom]),
    })
    await run('go')
    expect(toolMessages(session.messages())[0]).toMatchObject({
      isError: true,
      content: 'Tool "boom" failed: kaput',
    })
  })

  it('appends nested context notes to the tool result', async () => {
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'echo', { text: 'a' })] }, { text: 'ok' }],
      {
        context: { ...noContext, onPathAccess: async (path) => `note for ${path}` },
      },
    )
    await run('go')
    expect(toolMessages(session.messages())[0]!.content).toBe('echo:a\n\nnote for /workspace/a')
  })

  it('caps oversized tool results', async () => {
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'echo', { text: 'x'.repeat(500) })] }, { text: 'ok' }],
      { limits: { ...DEFAULT_CONFIG.limits, maxToolResultChars: 100 } },
    )
    await run('go')
    const content = toolMessages(session.messages())[0]!.content
    expect(content).toContain('characters truncated')
    expect(content.length).toBeLessThan(200)
  })

  it('keeps nested context notes whole when the tool output is capped', async () => {
    const note = `note ${'n'.repeat(300)}`
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'echo', { text: 'x'.repeat(500) })] }, { text: 'ok' }],
      {
        limits: { ...DEFAULT_CONFIG.limits, maxToolResultChars: 100 },
        context: { ...noContext, onPathAccess: async () => note },
      },
    )
    await run('go')
    const content = toolMessages(session.messages())[0]!.content
    expect(content).toContain('characters truncated')
    expect(content.endsWith(`\n\n${note}`)).toBe(true)
  })

  it('logs the hook runs a tool reports and shows the model exactly their feedback', async () => {
    const feedback = `lint: ${'e'.repeat(300)}`
    const hooked: Tool = {
      ...echo,
      execute: async () => ({
        content: 'x'.repeat(500),
        hooks: [
          {
            event: 'PreToolUse',
            command: 'guard',
            tool: 'echo',
            exitCode: 0,
            durationMs: 1,
            outcome: 'ok',
          },
          {
            event: 'PostToolUse',
            command: 'lint',
            tool: 'echo',
            exitCode: 1,
            durationMs: 2,
            outcome: 'failed',
            feedback,
          },
        ],
      }),
    }
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'echo', { text: 'a' })] }, { text: 'ok' }],
      {
        tools: new ToolRegistry([hooked]),
        limits: { ...DEFAULT_CONFIG.limits, maxToolResultChars: 100 },
      },
    )
    await run('go')

    const content = toolMessages(session.messages())[0]!.content
    expect(content).toContain('characters truncated')
    expect(content.endsWith(`\n\n${feedback}`)).toBe(true)
    const events = session.events()
    const logged = events.filter((event) => event.type === 'hook')
    expect(
      logged.map((event) => [event.run.command, event.toolCallId, event.run.feedback]),
    ).toEqual([
      ['guard', 'c1', undefined],
      ['lint', 'c1', feedback],
    ])
    const result = events.findIndex(
      (event) => event.type === 'message' && event.message.role === 'tool',
    )
    expect(events.findLastIndex((event) => event.type === 'hook')).toBeLessThan(result)
  })

  it('does not run tool calls cut off by the output limit and lets the model retry', async () => {
    let executed = 0
    const counting: Tool = {
      ...echo,
      spec: { ...echo.spec, name: 'counting' },
      execute: async () => {
        executed += 1
        return { content: 'ran' }
      },
    }
    const { run, session } = setup(
      [
        { toolCalls: [call('c1', 'counting', '{"text":"par')], finishReason: 'length' },
        { toolCalls: [call('c2', 'counting', '{}')], finishReason: 'length' },
        { text: 'ok' },
      ],
      { tools: new ToolRegistry([counting]) },
    )
    const result = await run('go')

    expect(executed).toBe(0)
    expect(result).toMatchObject({ reason: 'done', steps: 3 })
    const results = toolMessages(session.messages())
    expect(results.map((message) => message.toolCallId)).toEqual(['c1', 'c2'])
    for (const message of results) {
      expect(message).toMatchObject({ isError: true })
      expect(message.content).toContain('output limit')
    }
  })

  it('reminds the model once when it returns neither text nor a tool call', async () => {
    const { run, session, llm } = setup([{}, { text: 'the answer' }])
    const result = await run('go')

    expect(result).toMatchObject({ reason: 'done', text: 'the answer', steps: 2 })
    expect(session.messages().map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ])
    expect(llm.requests[1]!.messages.at(-1)).toEqual({
      role: 'user',
      content: EMPTY_REPLY_REMINDER,
    })
  })

  it('ends the turn as empty when the reminder gets no answer either', async () => {
    const { run, events } = setup([{}, { text: '  \n' }])
    const result = await run('go')

    expect(result).toMatchObject({ reason: 'empty', text: '', steps: 2 })
    expect(events.at(-1)).toEqual({ type: 'turn_end', reason: 'empty' })
  })

  it('reminds only once per turn, also when tool calls come in between', async () => {
    const { run } = setup([{}, { toolCalls: [call('c1', 'echo', { text: 'x' })] }, {}])
    expect(await run('go')).toMatchObject({ reason: 'empty', steps: 3 })
  })

  it('tells a tool which requests were authorised for the call', async () => {
    let granted: unknown
    const probe: Tool = {
      ...echo,
      permissions: () => [{ kind: 'read', tool: 'echo', path: '/workspace/a' }],
      execute: async (_args, ctx) => {
        granted = ctx.granted
        return { content: 'ok' }
      },
    }
    const { run } = setup([{ toolCalls: [call('c1', 'echo', { text: 'a' })] }, { text: 'ok' }], {
      tools: new ToolRegistry([probe]),
    })
    await run('go')
    expect(granted).toEqual([{ kind: 'read', tool: 'echo', path: '/workspace/a' }])
  })

  it('tells the permission engine what a person approved when a tool asks about a path it found', async () => {
    const seen: unknown[] = []
    const probe: Tool = {
      ...echo,
      permissions: (args) => [
        { kind: 'read', tool: 'echo', path: `/workspace/${(args as { text: string }).text}` },
      ],
      execute: async (_args, ctx) => {
        ctx.decide?.({ kind: 'read', tool: 'echo', path: '/workspace/found' })
        return { content: 'ok' }
      },
    }
    const verdicts: Record<string, PermissionVerdict> = {
      '/workspace/policy': { decision: 'allow', reason: 'rule' },
      '/workspace/remembered': { decision: 'allow', reason: 'answer', answered: true },
      '/workspace/asked': { decision: 'ask', reason: 'mode' },
    }
    const { run } = setup(
      [
        {
          toolCalls: ['policy', 'remembered', 'asked'].map((text, index) =>
            call(`c${index}`, 'echo', { text }),
          ),
        },
        { text: 'ok' },
      ],
      {
        tools: new ToolRegistry([probe]),
        permissions: {
          evaluate: (request, approved) => {
            if (!('path' in request)) return { decision: 'deny', reason: 'no' }
            if (request.path !== '/workspace/found')
              return verdicts[request.path] as PermissionVerdict
            seen.push(approved)
            return { decision: 'ask', reason: 'mode' }
          },
          remember: async () => {},
        },
        approver: { ask: async () => ({ decision: 'allow' }) },
      },
    )
    await run('go')
    expect(seen).toEqual([
      [],
      [{ kind: 'read', tool: 'echo', path: '/workspace/remembered' }],
      [{ kind: 'read', tool: 'echo', path: '/workspace/asked' }],
    ])
  })

  it('lets a tool ask what the permission engine decides for a path it found', async () => {
    let seen: string | undefined
    const probe: Tool = {
      ...echo,
      execute: async (_args, ctx) => {
        seen = ctx.decide?.({ kind: 'read', tool: 'echo', path: '/workspace/found' })
        return { content: 'ok' }
      },
    }
    const { run } = setup([{ toolCalls: [call('c1', 'echo', { text: 'a' })] }, { text: 'ok' }], {
      tools: new ToolRegistry([probe]),
      permissions: new StaticPermissions((request) =>
        'path' in request && request.path === '/workspace/found'
          ? { decision: 'deny', reason: 'found' }
          : { decision: 'allow', reason: 'rest' },
      ),
    })
    await run('go')
    expect(seen).toBe('deny')
  })

  it('stops at maxSteps', async () => {
    const loopForever = () => ({ toolCalls: [call('c', 'echo', { text: 'a' })] })
    const { run } = setup([loopForever, loopForever, loopForever], {
      limits: { ...DEFAULT_CONFIG.limits, maxSteps: 2 },
    })
    expect(await run('go')).toMatchObject({ reason: 'max_steps', steps: 2 })
  })

  it('stops when the turn token budget is spent', async () => {
    const { run } = setup([{ toolCalls: [call('c', 'echo', { text: 'a' })] }, { text: 'never' }], {
      limits: { ...DEFAULT_CONFIG.limits, maxTurnTokens: 15 },
    })
    expect(await run('go')).toMatchObject({ reason: 'token_budget', steps: 1 })
  })

  it('does not spend more on a reminder once the token budget is gone', async () => {
    const { run, session } = setup([{}, { text: 'never' }], {
      limits: { ...DEFAULT_CONFIG.limits, maxTurnTokens: 15 },
    })
    expect(await run('go')).toMatchObject({ reason: 'token_budget', steps: 1 })
    expect(session.messages().map((message) => message.role)).toEqual(['user', 'assistant'])
  })

  it('records what an aborted model request used, marked when it is an estimate', async () => {
    for (const estimated of [true, false]) {
      const controller = new AbortController()
      const { run, session } = setup([
        () => {
          controller.abort()
          return {
            error: new RequestAbortedError(undefined, {
              usage: { inputTokens: 40, outputTokens: 6 },
              estimated,
            }),
          }
        },
      ])
      const result = await run('go', controller.signal)

      expect(result).toMatchObject({
        reason: 'aborted',
        usage: { inputTokens: 40, outputTokens: 6 },
      })
      const logged = session.events().filter((event) => event.type === 'usage')
      expect(logged).toMatchObject([{ usage: { inputTokens: 40, outputTokens: 6 }, aborted: true }])
      expect(session.messages().at(-1)).toEqual({ role: 'user', content: UNANSWERED_NOTE })
      expect((logged[0] as { estimated?: true }).estimated).toBe(estimated ? true : undefined)
    }
  })

  it('records no usage for an aborted request that reports none', async () => {
    const controller = new AbortController()
    const { run, session } = setup([
      () => {
        controller.abort()
        return { error: new RequestAbortedError() }
      },
    ])
    expect(await run('go', controller.signal)).toMatchObject({ reason: 'aborted' })
    expect(session.events().filter((event) => event.type === 'usage')).toEqual([])
  })

  it('times a tool without the wait for approval', async () => {
    const { run, events } = setup(
      [{ toolCalls: [call('c1', 'echo', { text: 'a' })] }, { text: 'ok' }],
      {
        permissions: new StaticPermissions('ask'),
        approver: {
          ask: async () => {
            await new Promise((resolve) => setTimeout(resolve, 150))
            return { decision: 'allow' }
          },
        },
      },
    )
    await run('go')
    const end = events.find((event) => event.type === 'tool_end')
    expect(end).toMatchObject({ result: { content: 'echo:a' } })
    expect((end as { durationMs: number }).durationMs).toBeLessThan(100)
  })

  it('reports no duration for a tool call that was refused', async () => {
    const { run, events } = setup(
      [{ toolCalls: [call('c1', 'echo', { text: 'a' })] }, { text: 'ok' }],
      {
        permissions: new StaticPermissions('ask'),
        approver: {
          ask: async () => {
            await new Promise((resolve) => setTimeout(resolve, 30))
            return { decision: 'deny' }
          },
        },
      },
    )
    await run('go')
    expect(events.find((event) => event.type === 'tool_end')).toMatchObject({ durationMs: 0 })
  })

  it('names the limit in the tool results when a limit, not the user, stopped the run', async () => {
    const controller = new AbortController()
    const stopping = defineTool<object>({
      spec: { name: 'stop', description: 'Stops.', parameters: { type: 'object' } },
      parse: () => ({}),
      permissions: () => [],
      execute: async () => {
        controller.abort(new RunLimitError('the --max-cost limit was reached'))
        throw new Error('killed')
      },
    })
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'stop', {}), call('c2', 'echo', { text: 'a' })] }],
      { tools: new ToolRegistry([stopping, echo]) },
    )
    expect(await run('go', controller.signal)).toMatchObject({ reason: 'aborted' })
    for (const message of toolMessages(session.messages())) {
      expect(message.content).toBe(
        'Stopped because the --max-cost limit was reached before this tool call completed.',
      )
    }
  })

  it('answers every pending tool call when aborted mid-turn', async () => {
    const controller = new AbortController()
    const aborting = defineTool<object>({
      spec: { name: 'abort', description: 'Aborts.', parameters: { type: 'object' } },
      parse: () => ({}),
      permissions: () => [],
      execute: async () => {
        controller.abort()
        return { content: 'aborted here' }
      },
    })
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'abort', {}), call('c2', 'echo', { text: 'a' })] }],
      { tools: new ToolRegistry([aborting, echo]) },
    )
    const result = await run('go', controller.signal)

    expect(result.reason).toBe('aborted')
    const results = toolMessages(session.messages())
    expect(results.map((message) => message.role === 'tool' && message.toolCallId)).toEqual([
      'c1',
      'c2',
    ])
    expect(results[1]).toMatchObject({ isError: true })
  })

  it('answers tool calls left without a result by an earlier crash before starting the turn', async () => {
    const { run, session, llm } = setup([{ text: 'ok' }])
    await session.append({ type: 'message', message: { role: 'user', content: 'earlier' } })
    await session.append({
      type: 'message',
      message: {
        role: 'assistant',
        content: '',
        toolCalls: [call('c1', 'echo', { text: 'a' }), call('c2', 'echo', { text: 'b' })],
      },
    })
    await session.append({
      type: 'message',
      message: { role: 'tool', toolCallId: 'c1', name: 'echo', content: 'echo:a' },
    })
    await run('continue')

    const sent = llm.requests[0]!.messages
    expect(sent.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
    ])
    expect(sent[3]).toMatchObject({ role: 'tool', toolCallId: 'c2', isError: true })
    expect(sent[3]!.content).toContain('stopped before this tool call finished')
  })

  it('compacts before the request when the compactor asks for it', async () => {
    let compactions = 0
    const compactor: Compactor = {
      shouldCompact: () => compactions === 0,
      compact: async ({ session }) => {
        compactions += 1
        return session.append({
          type: 'compaction',
          summary: 'earlier work',
          firstKeptSeq: 1,
          tokensBefore: 1,
        })
      },
    }
    const { run, events, llm } = setup([{ text: 'ok' }], { compactor })
    await run('go')

    expect(compactions).toBe(1)
    expect(events.some((event) => event.type === 'compaction')).toBe(true)
    expect(llm.requests[0]!.messages[0]!.content).toContain('earlier work')
  })

  it('notes a turn stopped before the model replied, so the next turn does not take it up', async () => {
    const controller = new AbortController()
    const { run, session, llm } = setup([
      () => {
        controller.abort()
        return { error: new Error('request aborted') }
      },
      { text: 'second answer' },
    ])

    expect(await run('write an essay', controller.signal)).toMatchObject({ reason: 'aborted' })
    expect(session.messages().map((message) => message.content)).toEqual([
      'write an essay',
      UNANSWERED_NOTE,
    ])

    await run('what time is it')
    expect(llm.requests[1]!.messages.map((message) => message.content)).toEqual([
      'write an essay',
      UNANSWERED_NOTE,
      'what time is it',
    ])
  })

  it('ends the turn as aborted when the signal fires during compaction', async () => {
    const controller = new AbortController()
    const compactor: Compactor = {
      shouldCompact: () => true,
      compact: async () => {
        controller.abort()
        throw new Error('summary request aborted')
      },
    }
    const { run, llm } = setup([{ text: 'never sent' }], { compactor })

    expect(await run('go', controller.signal)).toMatchObject({ reason: 'aborted' })
    expect(llm.requests).toHaveLength(0)
  })

  it('fails the turn when the usage of an aborted request cannot be logged', async () => {
    const controller = new AbortController()
    const { run, session } = setup([
      () => {
        controller.abort()
        return {
          error: new RequestAbortedError(undefined, {
            usage: { inputTokens: 40, outputTokens: 6 },
          }),
        }
      },
    ])
    const append = session.append.bind(session)
    session.append = async (event) => {
      if (event.type === 'usage') throw new Error('disk full')
      return append(event)
    }

    await expect(run('go', controller.signal)).rejects.toThrow('disk full')
  })

  it('does not log an aborted summary request as usage of the conversation', async () => {
    const controller = new AbortController()
    const compactor: Compactor = {
      shouldCompact: () => true,
      compact: async () => {
        controller.abort()
        throw new RequestAbortedError(undefined, { usage: { inputTokens: 9, outputTokens: 9 } })
      },
    }
    const { run, session } = setup([{ text: 'never sent' }], { compactor })

    const result = await run('go', controller.signal)
    expect(result).toMatchObject({ reason: 'aborted', usage: { inputTokens: 0, outputTokens: 0 } })
    expect(session.events().filter((event) => event.type === 'usage')).toEqual([])
  })

  it('compacts and retries once on context overflow', async () => {
    let compactions = 0
    const compactor: Compactor = {
      shouldCompact: () => false,
      compact: async ({ session }) => {
        compactions += 1
        return session.append({
          type: 'compaction',
          summary: 's',
          firstKeptSeq: 1,
          tokensBefore: 1,
        })
      },
    }
    const { run } = setup([{ error: new ContextOverflowError() }, { text: 'ok' }], { compactor })
    expect(await run('go')).toMatchObject({ reason: 'done', text: 'ok' })
    expect(compactions).toBe(1)
  })

  it('rethrows context overflow when nothing can be compacted', async () => {
    const { run } = setup([{ error: new ContextOverflowError() }])
    await expect(run('go')).rejects.toBeInstanceOf(ContextOverflowError)
  })
})

describe('runTurn after a restart', () => {
  type Seen = Parameters<Compactor['shouldCompact']>[0]

  /** Decides like the session compactor: measured tokens when given, else the character estimate. */
  function watching(threshold: number) {
    const seen: Seen[] = []
    const decisions: boolean[] = []
    const compactor: Compactor = {
      shouldCompact(input) {
        seen.push(input)
        const tokens =
          input.lastUsage !== undefined
            ? input.lastUsage.inputTokens + input.lastUsage.outputTokens
            : estimateTokens(input.messages)
        decisions.push(tokens > threshold)
        return false
      },
      compact: async () => undefined,
    }
    return { compactor, seen, decisions }
  }

  /** A Chinese conversation the provider counted at 3,587 input tokens; the estimate says about 2,000. */
  async function chineseSession(): Promise<MemorySession> {
    const session = new MemorySession()
    await session.append({
      type: 'message',
      message: { role: 'user', content: '请为调度服务写一份设计文档。' },
    })
    await session.append({
      type: 'message',
      message: { role: 'assistant', content: '调度服务的设计要点如下。'.repeat(660) },
    })
    await session.append({
      type: 'usage',
      usage: { inputTokens: 3587, outputTokens: 163 },
      model: 'scripted-model',
    })
    return session
  }

  function resume(session: MemorySession, compactor: Compactor, model = 'scripted-model') {
    const llm = Object.assign(new ScriptedLLM([{ text: '好的' }]), { model })
    const deps: LoopDeps = {
      llm,
      tools: new ToolRegistry([echo]),
      permissions: new StaticPermissions('allow'),
      approver: staticApprover({ decision: 'allow' }),
      context: noContext,
      compactor,
      limits: { ...DEFAULT_CONFIG.limits },
    }
    return runTurn(deps, session, '继续')
  }

  it('decides the first compaction check of a resumed Chinese session from the logged usage', async () => {
    const session = await chineseSession()
    const estimate = estimateTokens(session.messages())
    expect(estimate).toBeLessThan(2100)
    const { compactor, seen, decisions } = watching(3000)

    await resume(session, compactor)

    // 3,587 in + 163 out measured before the restart, plus the estimate of the new user message.
    expect(seen[0]?.lastUsage).toEqual({ inputTokens: 3587 + 5, outputTokens: 163 })
    expect(decisions[0]).toBe(true)
  })

  it('counts messages logged after the last measurement', async () => {
    const session = await chineseSession()
    const { compactor, seen } = watching(3000)
    const llm = new ScriptedLLM([{ text: 'ok' }])
    const deps: LoopDeps = {
      llm,
      tools: new ToolRegistry([echo]),
      permissions: new StaticPermissions('allow'),
      approver: staticApprover({ decision: 'allow' }),
      context: noContext,
      compactor,
      limits: { ...DEFAULT_CONFIG.limits },
    }

    await runTurn(deps, session, 'x'.repeat(40_000))

    expect(seen[0]?.lastUsage?.inputTokens).toBe(3587 + 10_004)
  })

  it('falls back to the estimate when a compaction followed the last measurement', async () => {
    const session = await chineseSession()
    await session.append({
      type: 'usage',
      usage: { inputTokens: 900, outputTokens: 400 },
      model: 'scripted-model',
      source: 'compaction',
    })
    await session.append({ type: 'compaction', summary: '摘要', firstKeptSeq: 4, tokensBefore: 1 })
    const { compactor, seen, decisions } = watching(3000)

    await resume(session, compactor)

    expect(seen[0]?.lastUsage).toBeUndefined()
    expect(decisions[0]).toBe(false)
  })

  it('ignores usage of summary requests and nested runs', async () => {
    const session = await chineseSession()
    await session.append({
      type: 'usage',
      usage: { inputTokens: 1, outputTokens: 1 },
      model: 'scripted-model',
      source: 'subagent',
    })
    await session.append({
      type: 'usage',
      usage: { inputTokens: 2, outputTokens: 2 },
      model: 'scripted-model',
      source: 'compaction',
    })
    const { compactor, seen } = watching(3000)

    await resume(session, compactor)

    expect(seen[0]?.lastUsage).toEqual({ inputTokens: 3587 + 5, outputTokens: 163 })
  })

  it('ignores usage of an aborted request, whose reply never entered the conversation', async () => {
    const session = await chineseSession()
    await session.append({
      type: 'usage',
      usage: { inputTokens: 3600, outputTokens: 5000 },
      model: 'scripted-model',
      aborted: true,
    })
    const { compactor, seen } = watching(3000)

    await resume(session, compactor)

    expect(seen[0]?.lastUsage).toEqual({ inputTokens: 3587 + 5, outputTokens: 163 })
  })

  it('does not trust a measurement made by another model', async () => {
    const session = await chineseSession()
    const { compactor, seen } = watching(3000)

    await resume(session, compactor, 'other-model')

    expect(seen[0]?.lastUsage).toBeUndefined()
  })

  it('still estimates in a session with no measurement, and uses each response within a turn', async () => {
    const { compactor, seen } = watching(3000)
    const { run } = setup([{ toolCalls: [call('c1', 'echo', { text: 'a' })] }, { text: 'done' }], {
      compactor,
    })

    await run('go')

    expect(seen.map((input) => input.lastUsage)).toEqual([
      undefined,
      { inputTokens: 10, outputTokens: 5 },
    ])
  })
})

describe('runTurn checkpoints', () => {
  const types = (session: MemorySession) => session.events().map((event) => event.type)

  const checkpoints = (session: MemorySession) =>
    session
      .events()
      .flatMap((event) =>
        event.type === 'checkpoint'
          ? [
              `${event.id}${event.turnStart === true ? ' turn' : ''}${event.beforeTools === true ? ' before' : ''}`,
            ]
          : event.type === 'message' && event.message.role === 'tool'
            ? ['tool']
            : [],
      )

  it('records the files before the turn and around each batch of tool calls', async () => {
    const { run, session } = setup(
      [
        { toolCalls: [call('c1', 'echo', { text: 'a' }), call('c2', 'echo', { text: 'b' })] },
        { toolCalls: [call('c3', 'echo', { text: 'c' })] },
        { text: 'done' },
      ],
      { checkpointer: new FakeCheckpointer(['k1', 'k1', 'k2', 'k3', 'k3']) },
    )
    await run('go')

    // Each is logged although the files may not have changed: undo reads where tools ran from them.
    expect(checkpoints(session)).toEqual([
      'k1 turn',
      'k1 before',
      'tool',
      'tool',
      'k2',
      'k3 before',
      'tool',
      'k3',
    ])
    expect(types(session).slice(0, 2)).toEqual(['checkpoint', 'message'])
    expect(session.messages().map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'assistant',
      'tool',
      'assistant',
    ])
  })

  it('keeps the time a person takes to answer out of what the tools are recorded to have changed', async () => {
    const { run, session } = setup(
      [
        { toolCalls: [call('c1', 'echo', { text: 'a' }), call('c2', 'echo', { text: 'ask' })] },
        { text: 'done' },
      ],
      {
        checkpointer: new FakeCheckpointer(['k1', 'k2', 'k3', 'k4', 'k5']),
        permissions: new StaticPermissions((request) => ({
          decision: JSON.stringify(request).includes('ask') ? 'ask' : 'allow',
          reason: 'test',
        })),
      },
    )
    await run('go')

    // k3 is taken before the person is asked, k4 once they have answered.
    expect(checkpoints(session)).toEqual([
      'k1 turn',
      'k2 before',
      'tool',
      'k3',
      'k4 before',
      'tool',
      'k5',
    ])
  })

  it('takes no checkpoint for a tool call that does not run', async () => {
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'echo', { text: 'a' })] }, { text: 'done' }],
      {
        checkpointer: new FakeCheckpointer(['k1', 'k2', 'k3']),
        permissions: new StaticPermissions('ask'),
        approver: staticApprover({ decision: 'deny' }),
      },
    )
    await run('go')

    expect(checkpoints(session)).toEqual(['k1 turn', 'tool'])
  })

  it('runs the turn when no checkpoint can be taken', async () => {
    const failing = {
      save: async () => Promise.reject(new Error('disk full')),
      restore: async () => [],
      revert: async () => [],
    }
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'echo', { text: 'a' })] }, { text: 'done' }],
      { checkpointer: failing },
    )

    expect(await run('go')).toMatchObject({ reason: 'done' })
    expect(types(session)).not.toContain('checkpoint')
  })

  it('marks a checkpoint a background command ended during and ends its span at once', async () => {
    // The command writes after its files were saved and ends before the save returns:
    // only a marked checkpoint puts what it wrote in a span undo takes back.
    let running = false
    let saves = 0
    const checkpointer = {
      save: async () => {
        saves += 1
        // The third save follows the tool call, which started the command.
        if (saves === 3) running = false
        return `k${saves}`
      },
      restore: async () => [],
      revert: async () => [],
    }
    const start = defineTool<Record<string, never>>({
      spec: { name: 'start', description: 'Starts a command.', parameters: { type: 'object' } },
      parse: () => ({}),
      permissions: () => [],
      execute: async () => {
        running = true
        return { content: 'started' }
      },
    })
    const { run, session } = setup([{ toolCalls: [call('c1', 'start', {})] }, { text: 'done' }], {
      checkpointer,
      tools: new ToolRegistry([start]),
      backgroundRunning: () => running,
    })
    await run('go')

    const marked = session
      .events()
      .flatMap((event) => (event.type === 'checkpoint' ? [[event.id, event.background]] : []))
    expect(marked).toEqual([
      ['k1', undefined],
      ['k2', undefined],
      ['k3', true],
      // Ends the span at once: what somebody else changes while the model answers is not in it.
      ['k4', undefined],
    ])
  })
})

describe('runTurn nested runs', () => {
  const nested = defineTool<Record<string, never>>({
    spec: { name: 'nested', description: 'Runs a nested agent.', parameters: { type: 'object' } },
    parse: () => ({}),
    permissions: () => [],
    execute: async (_args, ctx) => {
      ctx.emit?.({ type: 'text_delta', text: 'inner' })
      return {
        content: 'report',
        spent: [{ usage: { inputTokens: 100, outputTokens: 20 }, model: 'inner-model' }],
      }
    },
  })

  it('wraps events of a nested run and counts what it spent', async () => {
    const nestedCall = call('c1', 'nested', {})
    const { run, session, events } = setup([{ toolCalls: [nestedCall] }, { text: 'done' }], {
      tools: new ToolRegistry([nested]),
    })
    const result = await run('go')

    expect(events).toContainEqual({
      type: 'subagent',
      call: nestedCall,
      event: { type: 'text_delta', text: 'inner' },
    })
    expect(result.usage).toMatchObject({ inputTokens: 120, outputTokens: 30 })
    expect(session.events().filter((event) => event.type === 'usage')).toMatchObject([
      { model: 'scripted-model' },
      { model: 'inner-model', source: 'subagent', usage: { inputTokens: 100 } },
      { model: 'scripted-model' },
    ])
  })

  it('ends the turn when a nested run exhausts the token budget', async () => {
    const { run } = setup([{ toolCalls: [call('c1', 'nested', {})] }, { text: 'done' }], {
      tools: new ToolRegistry([nested]),
      limits: { ...DEFAULT_CONFIG.limits, maxTurnTokens: 100 },
    })

    expect(await run('go')).toMatchObject({ reason: 'token_budget', steps: 1 })
  })
})

describe('runTurn calls that may run together', () => {
  /** A read-only tool; `wait` holds a call until the test lets it go. */
  function look(options: { wait?: (name: string) => Promise<void>; ask?: boolean } = {}) {
    const state = { active: 0, most: 0, started: [] as string[] }
    const tool = defineTool<{ name: string; alone?: boolean }>({
      spec: { name: 'look', description: 'Looks.', parameters: { type: 'object' } },
      parse: (raw) => {
        const args = asObject(raw)
        return { name: requireString(args, 'name'), alone: args.alone === true }
      },
      permissions: (args) =>
        options.ask === true ? [{ kind: 'read', tool: 'look', path: `/outside/${args.name}` }] : [],
      concurrent: (args) => args.alone !== true,
      async execute(args) {
        state.started.push(args.name)
        state.active += 1
        state.most = Math.max(state.most, state.active)
        await options.wait?.(args.name)
        state.active -= 1
        return { content: `saw ${args.name}`, spent: [{ model: 'm', usage: USAGE }] }
      },
    })
    return { tool, state }
  }
  const USAGE = { inputTokens: 3, outputTokens: 1 }

  function gate() {
    let open = (): void => {}
    const opened = new Promise<void>((resolve) => {
      open = resolve
    })
    return { open, opened }
  }

  it('runs them at the same time and logs the results in the order of the calls', async () => {
    const first = gate()
    const { tool, state } = look({
      // The first call ends only after the second: one after another would never finish.
      wait: async (name) => (name === 'a' ? first.opened : first.open()),
    })
    const { run, session, events } = setup(
      [
        { toolCalls: [call('c1', 'look', { name: 'a' }), call('c2', 'look', { name: 'b' })] },
        { text: 'done' },
      ],
      { tools: new ToolRegistry([tool]) },
    )
    const result = await run('go')

    expect(state.most).toBe(2)
    expect(toolMessages(session.messages())).toMatchObject([
      { toolCallId: 'c1', content: 'saw a' },
      { toolCallId: 'c2', content: 'saw b' },
    ])
    const logged = session
      .events()
      .flatMap((event) =>
        event.type === 'message' && event.message.role === 'tool'
          ? [event.message.toolCallId]
          : event.type === 'usage' && event.source === 'subagent'
            ? ['usage']
            : [],
      )
    expect(logged).toEqual(['c1', 'usage', 'c2', 'usage'])
    expect(result.usage).toMatchObject({ inputTokens: 26, outputTokens: 12 })
    const order = events.flatMap((event) =>
      event.type === 'tool_start' || event.type === 'tool_end'
        ? [`${event.type}:${event.call.id}`]
        : [],
    )
    expect(order).toEqual(['tool_start:c1', 'tool_start:c2', 'tool_end:c1', 'tool_end:c2'])
  })

  it('runs the step one call at a time when any call of it may not run beside others', async () => {
    for (const other of [
      call('c2', 'look', { name: 'b', alone: true }),
      call('c2', 'echo', { text: 'b' }),
      call('c2', 'look', '{not json'),
      call('c2', 'missing', {}),
    ]) {
      const { tool, state } = look()
      const { run, session } = setup(
        [
          {
            toolCalls: [
              call('c1', 'look', { name: 'a' }),
              other,
              call('c3', 'look', { name: 'c' }),
            ],
          },
          { text: 'done' },
        ],
        { tools: new ToolRegistry([tool, echo]) },
      )
      await run('go')
      expect(state.most).toBe(1)
      expect(toolMessages(session.messages()).map((message) => message.toolCallId)).toEqual([
        'c1',
        'c2',
        'c3',
      ])
    }
  })

  it('asks for their approvals one at a time', async () => {
    const { tool, state } = look({ ask: true })
    let asking = 0
    let most = 0
    const { run } = setup(
      [
        { toolCalls: ['a', 'b', 'c'].map((name) => call(name, 'look', { name })) },
        { text: 'done' },
      ],
      {
        tools: new ToolRegistry([tool]),
        permissions: new StaticPermissions('ask'),
        approver: {
          async ask() {
            asking += 1
            most = Math.max(most, asking)
            await new Promise((resolve) => setTimeout(resolve, 5))
            asking -= 1
            return { decision: 'allow' }
          },
        },
      },
    )
    await run('go')
    expect(most).toBe(1)
    expect(state.started.sort()).toEqual(['a', 'b', 'c'])
  })

  it('gives every call a result when the turn is aborted while they run', async () => {
    const controller = new AbortController()
    const { tool } = look({
      wait: () =>
        new Promise((_resolve, reject) => {
          controller.signal.addEventListener('abort', () => reject(new Error('stopped')))
          setTimeout(() => controller.abort(), 5)
        }),
    })
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'look', { name: 'a' }), call('c2', 'look', { name: 'b' })] }],
      { tools: new ToolRegistry([tool]) },
    )
    const result = await run('go', controller.signal)

    expect(result.reason).toBe('aborted')
    expect(toolMessages(session.messages())).toMatchObject([
      { toolCallId: 'c1', isError: true },
      { toolCallId: 'c2', isError: true },
    ])
  })

  it('fails the turn only after every call of the step has ended when a result cannot be logged', async () => {
    const second = gate()
    const { tool, state } = look({
      wait: async (name) => (name === 'b' ? second.opened : undefined),
    })
    const { run, session } = setup(
      [{ toolCalls: [call('c1', 'look', { name: 'a' }), call('c2', 'look', { name: 'b' })] }],
      { tools: new ToolRegistry([tool]) },
    )
    const append = session.append.bind(session)
    session.append = async (body) => {
      if (body.type === 'message' && body.message.role === 'tool') throw new Error('disk full')
      return append(body)
    }
    let failed = false
    const turn = run('go').catch((error: unknown) => {
      failed = true
      return error
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(failed).toBe(false)
    expect(state.active).toBe(1)
    second.open()
    expect(await turn).toMatchObject({ message: 'disk full' })
    expect(state.active).toBe(0)
  })

  it('tells a tool the id of the call it runs', async () => {
    const ids: (string | undefined)[] = []
    const tool = defineTool({
      spec: { name: 'who', description: 'x', parameters: { type: 'object' } },
      parse: (raw) => raw,
      permissions: () => [],
      execute: async (_args, ctx) => {
        ids.push(ctx.toolCallId)
        return { content: 'ok' }
      },
    })
    const { run } = setup([{ toolCalls: [call('c7', 'who', {})] }, { text: 'done' }], {
      tools: new ToolRegistry([tool]),
    })
    await run('go')
    expect(ids).toEqual(['c7'])
  })
})
