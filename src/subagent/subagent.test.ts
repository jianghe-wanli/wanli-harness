import { describe, expect, it } from 'vitest'
import { HarnessError, ProviderError, RunLimitError, ToolInputError } from '../core/errors.ts'
import { runTurn, type LoopDeps } from '../core/loop.ts'
import { defineTool, ToolRegistry } from '../core/tool.ts'
import type {
  AgentEvent,
  Approver,
  Compactor,
  ContextLoader,
  PermissionRequest,
  Session,
  SessionStore,
  Tool,
  ToolCall,
  ToolContext,
  ToolResult,
} from '../core/types.ts'
import {
  MemorySession,
  noCompaction,
  noContext,
  ScriptedLLM,
  staticApprover,
  StaticPermissions,
  type ScriptedStep,
} from '../testing/fakes.ts'
import { createTaskTool, type TaskToolOptions } from './index.ts'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach } from 'vitest'
import { removeTempDir } from '../testing/temp.ts'

class MemoryStore implements SessionStore {
  readonly created: MemorySession[] = []
  failCreate: unknown

  async create(input: { cwd: string; parentId?: string; kind?: 'subagent' }): Promise<Session> {
    if (this.failCreate !== undefined) throw this.failCreate
    const session = new MemorySession({ id: `child-${this.created.length + 1}`, ...input })
    this.created.push(session)
    return session
  }
  async open(): Promise<Session> {
    throw new HarnessError('session_not_found', 'not found')
  }
  async list() {
    return []
  }
  async fork(): Promise<Session> {
    throw new Error('not used')
  }
}

function fakeTool(
  name: string,
  options: {
    requests?: (ctx: ToolContext) => PermissionRequest[]
    execute?: (ctx: ToolContext) => Promise<ToolResult>
  } = {},
): Tool & { contexts: ToolContext[] } {
  const contexts: ToolContext[] = []
  return {
    contexts,
    ...defineTool<unknown>({
      spec: { name, description: `fake ${name}`, parameters: { type: 'object' } },
      parse: (raw) => raw,
      permissions: (_args, ctx) => options.requests?.(ctx) ?? [],
      async execute(_args, ctx) {
        contexts.push(ctx)
        return (await options.execute?.(ctx)) ?? { content: `${name} ran` }
      },
    }),
  }
}

const call = (name: string, args: unknown = {}, id = `call-${name}`): ToolCall => ({
  id,
  name,
  arguments: JSON.stringify(args),
})

interface Harness {
  tool: Tool
  llm: ScriptedLLM
  store: MemoryStore
  permissions: StaticPermissions
  approver: ReturnType<typeof staticApprover>
  events: AgentEvent[]
  contexts: ContextLoader[]
  ctx: ToolContext
  run(args: unknown, ctx?: Partial<ToolContext>): Promise<ToolResult>
}

function harness(
  steps: ScriptedStep[],
  overrides: {
    tools?: Tool[]
    registry?: ToolRegistry
    config?: Partial<TaskToolOptions['config']>
    maxToolResultChars?: number
    permissions?: StaticPermissions
    compactor?: Compactor
    context?: () => ContextLoader
    approver?: Approver
    worktrees?: TaskToolOptions['worktrees']
    agents?: TaskToolOptions['agents']
    createLlm?: TaskToolOptions['createLlm']
    onWarning?: TaskToolOptions['onWarning']
  } = {},
): Harness {
  const llm = new ScriptedLLM(steps)
  const store = new MemoryStore()
  const permissions = overrides.permissions ?? new StaticPermissions('allow')
  const approver = staticApprover({ decision: 'allow' })
  const events: AgentEvent[] = []
  const contexts: ContextLoader[] = []
  const tools = overrides.tools ?? ['read', 'grep', 'glob', 'write', 'bash'].map((n) => fakeTool(n))
  const tool = createTaskTool({
    config: { enabled: true, maxSteps: 5, maxTurnTokens: 0, maxConcurrent: 4, ...overrides.config },
    deps: {
      llm,
      tools: overrides.registry ?? new ToolRegistry(tools),
      permissions,
      approver: overrides.approver ?? approver,
      compactor: overrides.compactor ?? noCompaction,
    },
    maxToolResultChars: overrides.maxToolResultChars ?? 10_000,
    sessions: store,
    createContext() {
      const context = overrides.context?.() ?? { ...noContext }
      contexts.push(context)
      return context
    },
    ...(overrides.worktrees !== undefined ? { worktrees: overrides.worktrees } : {}),
    ...(overrides.agents !== undefined ? { agents: overrides.agents } : {}),
    ...(overrides.createLlm !== undefined ? { createLlm: overrides.createLlm } : {}),
    ...(overrides.onWarning !== undefined ? { onWarning: overrides.onWarning } : {}),
  })
  const ctx: ToolContext = {
    cwd: '/work/project',
    sessionId: 'parent-session',
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
  }
  return {
    tool,
    llm,
    store,
    permissions,
    approver,
    events,
    contexts,
    ctx,
    run: (args, extra = {}) => tool.execute(tool.parse(args), { ...ctx, ...extra }),
  }
}

const TASK = { description: 'Find the parser', prompt: 'Find where config files are parsed.' }
const toolNames = (llm: ScriptedLLM, request = 0): string[] =>
  (llm.requests[request]?.tools ?? []).map((spec) => spec.name)

describe('task tool arguments', () => {
  const { tool } = harness([])

  it('defaults to the general agent', () => {
    expect(tool.parse(TASK)).toEqual({ ...TASK, agent: 'general', worktree: false })
    expect(tool.parse({ ...TASK, agent: 'explore' })).toMatchObject({ agent: 'explore' })
  })

  it.each([
    ['a non-object', 'text'],
    ['a missing prompt', { description: 'x' }],
    ['a missing description', { prompt: 'x' }],
    ['a blank prompt', { description: 'x', prompt: '  ' }],
    ['a blank description', { description: ' ', prompt: 'x' }],
    ['a non-string prompt', { description: 'x', prompt: 5 }],
    ['an unknown agent', { ...TASK, agent: 'root' }],
    ['a non-string agent', { ...TASK, agent: ['explore'] }],
  ])('rejects %s', (_name, raw) => {
    expect(() => tool.parse(raw)).toThrow(ToolInputError)
  })

  it('names the valid agents when the agent is unknown', () => {
    expect(() => tool.parse({ ...TASK, agent: 'planner' })).toThrow(/general, explore/)
  })

  it('asks for no permission of its own', () => {
    expect(tool.permissions(tool.parse(TASK), harness([]).ctx)).toEqual([])
  })

  it('is called task and tells the model when to use it', () => {
    expect(tool.spec.name).toBe('task')
    expect(tool.spec.description).toMatch(/Do not use it for/)
    expect(tool.spec.description).toMatch(/sees nothing of this conversation/)
    expect(tool.spec.parameters).toMatchObject({ required: ['description', 'prompt'] })
  })
})

describe('tools of a subagent', () => {
  it('gives the general agent every tool it was built with', async () => {
    const h = harness([{ text: 'report' }])
    await h.run(TASK)
    expect(toolNames(h.llm)).toEqual(['read', 'grep', 'glob', 'write', 'bash'])
  })

  it('gives the explore agent only read, grep and glob', async () => {
    const write = fakeTool('write')
    const tools = [
      write,
      ...['bash', 'glob', 'mcp__srv__read', 'read', 'grep'].map((n) => fakeTool(n)),
    ]
    const h = harness([{ toolCalls: [call('write'), call('read')] }, { text: 'report' }], { tools })
    const result = await h.run({ ...TASK, agent: 'explore' })

    expect(toolNames(h.llm).sort()).toEqual(['glob', 'grep', 'read'])
    expect(write.contexts).toHaveLength(0)
    const answers = h.store.created[0]!.messages().filter((message) => message.role === 'tool')
    expect(answers[0]).toMatchObject({ name: 'write', isError: true })
    expect(answers[0]?.content).toMatch(/Unknown tool/)
    expect(answers[1]).toMatchObject({ name: 'read', content: 'read ran' })
    expect(result).toMatchObject({ content: 'report' })
    expect(h.store.created[0]!.messages()[0]?.content).toMatch(/only read and search/)
  })

  it('offers a running general agent the tools as they are now', async () => {
    const registry = new ToolRegistry([fakeTool('mcp__s__old')])
    const swap = fakeTool('swap', {
      async execute() {
        registry.unregister('mcp__s__old')
        registry.register(fakeTool('mcp__s__new'))
        return { content: 'swapped' }
      },
    })
    registry.register(swap)
    const h = harness(
      [
        { toolCalls: [call('swap')] },
        { toolCalls: [call('mcp__s__old', {}, 'c2'), call('mcp__s__new', {}, 'c3')] },
        { text: 'report' },
      ],
      { registry },
    )
    await h.run(TASK)

    expect(toolNames(h.llm, 0)).toEqual(['mcp__s__old', 'swap'])
    expect(toolNames(h.llm, 1)).toEqual(['swap', 'mcp__s__new'])
    const answers = h.store.created[0]!.messages().filter((message) => message.role === 'tool')
    expect(answers[1]?.content).toMatch(/Unknown tool/)
    expect(answers[2]).toMatchObject({ content: 'mcp__s__new ran' })
  })

  it('never hands the task tool to a subagent, even when it is among the tools given', async () => {
    const inner = fakeTool('task')
    for (const agent of ['general', 'explore']) {
      const h = harness([{ toolCalls: [call('task', TASK)] }, { text: 'report' }], {
        tools: [fakeTool('read'), inner],
      })
      await h.run({ ...TASK, agent })
      expect(toolNames(h.llm)).toEqual(['read'])
      expect(h.store.created).toHaveLength(1)
    }
    expect(inner.contexts).toHaveLength(0)
  })

  it('does not offer the explore agent when none of its tools exist', () => {
    const { tool } = harness([], { tools: [fakeTool('bash')] })
    expect(() => tool.parse({ ...TASK, agent: 'explore' })).toThrow(ToolInputError)
    expect(tool.spec.description).not.toMatch(/explore/)
    expect(tool.parse(TASK)).toMatchObject({ agent: 'general' })
  })
})

describe('the subagent session', () => {
  it('is a child of the calling session, holds everything the model saw, and is closed', async () => {
    const h = harness([{ text: 'The parser is in src/config.ts.' }], {
      context: () => ({
        ...noContext,
        systemPrompt: async (input) =>
          `base prompt for ${input.cwd} with ${input.tools.map((t) => t.name).join(',')} on ${input.model}`,
      }),
    })
    const result = await h.run({ ...TASK, agent: 'explore' })

    expect(result).toEqual({
      content: 'The parser is in src/config.ts.',
      spent: [
        {
          model: 'scripted-model',
          usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
        },
      ],
    })
    const child = h.store.created[0]!
    expect(child.meta).toMatchObject({
      cwd: '/work/project',
      parentId: 'parent-session',
      kind: 'subagent',
    })
    expect(child.closed).toBe(true)

    const sent = h.llm.requests[0]!.messages
    expect(sent).toEqual(child.messages().slice(0, sent.length))
    expect(sent.map((message) => message.role)).toEqual(['system', 'user'])
    expect(sent[0]?.content).toMatch(
      /^base prompt for \/work\/project with read,grep,glob on scripted-model\n\n# Subagent\n/,
    )
    expect(sent[0]?.content).toMatch(/Nobody answers questions/)
    expect(sent[0]?.content).toMatch(/last message is the report/)
    expect(sent[0]?.content).toMatch(/paths of the files/)
    expect(sent[0]?.content).toMatch(/at most 5 model requests/)
    expect(sent[1]?.content).toBe(TASK.prompt)
  })

  it('uses a fresh context loader and session for every call', async () => {
    const h = harness([{ text: 'one' }, { text: 'two' }])
    await h.run(TASK)
    await h.run(TASK)
    expect(h.contexts).toHaveLength(2)
    expect(h.contexts[0]).not.toBe(h.contexts[1])
    expect(h.store.created.map((session) => session.meta.id)).toEqual(['child-1', 'child-2'])
    expect(h.llm.requests[1]!.messages).toHaveLength(2)
  })

  it('runs the tools of the subagent in the child session with its own context loader', async () => {
    const read = fakeTool('read', {
      requests: (ctx) => [{ kind: 'read', tool: 'read', path: `${ctx.cwd}/a.ts` }],
    })
    const h = harness([{ toolCalls: [call('read')] }, { text: 'done' }], {
      tools: [read],
      context: () => ({ ...noContext, onPathAccess: async (path) => `nested rules for ${path}` }),
    })
    await h.run(TASK)

    expect(read.contexts[0]).toMatchObject({ sessionId: 'child-1', cwd: '/work/project' })
    const answer = h.store.created[0]!.messages().find((message) => message.role === 'tool')
    expect(answer?.content).toBe('read ran\n\nnested rules for /work/project/a.ts')
  })
})

describe('permissions of a subagent', () => {
  const request = (ctx: ToolContext): PermissionRequest[] => [
    { kind: 'exec', tool: 'bash', command: 'rm -rf build', cwd: ctx.cwd },
  ]

  it('sends each tool call through the same engine and approver as the main agent', async () => {
    const bash = fakeTool('bash', { requests: request })
    const h = harness([{ toolCalls: [call('bash')] }, { text: 'done' }], {
      tools: [bash],
      permissions: new StaticPermissions('ask'),
    })
    await h.run(TASK)

    expect(h.permissions.evaluated).toContainEqual(
      expect.objectContaining({ kind: 'exec', command: 'rm -rf build' }),
    )
    expect(h.approver.asked).toHaveLength(1)
    expect(bash.contexts).toHaveLength(1)
    expect(h.events).toContainEqual(expect.objectContaining({ type: 'permission' }))
  })

  it('does not run a denied tool call and lets the subagent report it', async () => {
    const bash = fakeTool('bash', { requests: request })
    const h = harness([{ toolCalls: [call('bash')] }, { text: 'bash was denied' }], {
      tools: [bash],
      permissions: new StaticPermissions('deny'),
    })
    const result = await h.run(TASK)

    expect(bash.contexts).toHaveLength(0)
    expect(h.approver.asked).toHaveLength(0)
    expect(result).toMatchObject({ content: 'bash was denied' })
    const child = h.store.created[0]!
    expect(child.events().some((event) => event.type === 'permission')).toBe(true)
  })
})

describe('how a subagent run ends', () => {
  const twoSteps = { toolCalls: [call('read')] }

  it('reports running out of steps with the partial text and the session id', async () => {
    const h = harness(
      [{ text: 'Looking at src/a.ts first.', toolCalls: [call('read')] }, twoSteps],
      { config: { maxSteps: 2 } },
    )
    const result = await h.run(TASK)

    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/did not finish: it used all 2 of its model requests/)
    expect(result.content).toMatch(/session child-1\b/)
    expect(result.content).toMatch(/Looking at src\/a\.ts first\./)
    expect(h.store.created[0]!.closed).toBe(true)
  })

  it('says so when a stopped subagent wrote nothing', async () => {
    const h = harness([twoSteps], { config: { maxSteps: 1 } })
    const result = await h.run(TASK)
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/had not written any text/)
    expect(result.content).toMatch(/child-1/)
  })

  it('reports a spent token budget', async () => {
    const h = harness([{ text: 'halfway', toolCalls: [call('read')] }], {
      config: { maxTurnTokens: 12 },
    })
    const result = await h.run(TASK)
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/token budget ran out/)
    expect(result.content).toMatch(/halfway/)
    expect(result.content).toMatch(/child-1/)
  })

  it('reports a final message cut off by the output limit', async () => {
    const h = harness([{ text: 'The answer is', finishReason: 'length' }])
    const result = await h.run(TASK)
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/output limit/)
    expect(result.content).toMatch(/The answer is/)
    expect(result.content).toMatch(/child-1/)
  })

  it('reports a model that keeps returning nothing', async () => {
    const h = harness([{ text: 'I will look.', toolCalls: [call('read')] }, {}, {}])
    const result = await h.run(TASK)
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/neither text nor a tool call/)
    expect(result.content).toMatch(/I will look\./)
    expect(result.content).toMatch(/child-1/)
    expect(h.store.created[0]!.closed).toBe(true)
  })

  it('turns a provider failure into an error result that keeps the usage so far', async () => {
    const h = harness([
      { text: 'Checked src/a.ts.', toolCalls: [call('read')] },
      { error: new ProviderError('upstream returned 502', { status: 502 }) },
    ])
    const result = await h.run(TASK)

    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/failed with an error: upstream returned 502/)
    expect(result.content).toMatch(/Checked src\/a\.ts\./)
    expect(result.content).toMatch(/child-1/)
    expect(result.spent).toEqual([
      {
        model: 'scripted-model',
        usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
      },
    ])
    expect(h.store.created[0]!.closed).toBe(true)
  })

  it('returns an error result when the system prompt cannot be built, and closes the session', async () => {
    const h = harness([], {
      context: () => ({
        ...noContext,
        systemPrompt: async () => {
          throw new Error('context files unreadable')
        },
      }),
    })
    const result = await h.run(TASK)
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/context files unreadable/)
    expect(result.spent).toBeUndefined()
    expect(h.llm.requests).toHaveLength(0)
    expect(h.store.created[0]!.closed).toBe(true)
  })

  it('returns an error result when the session cannot be created', async () => {
    const h = harness([{ text: 'unused' }])
    h.store.failCreate = new HarnessError('session_io', 'disk full')
    const result = await h.run(TASK)
    expect(result).toEqual({
      content: expect.stringMatching(/could not be started: disk full/),
      isError: true,
    })
    expect(h.llm.requests).toHaveLength(0)
  })

  it('still returns the report when closing the session fails, and says so', async () => {
    const h = harness([{ text: 'report' }])
    const create = h.store.create.bind(h.store)
    h.store.create = async (input) => {
      const session = await create(input)
      session.close = async () => {
        throw new Error('unlock failed')
      }
      return session
    }
    const result = await h.run(TASK)
    expect(result.isError).toBeUndefined()
    expect(result.content).toMatch(/^report\n/)
    expect(result.content).toMatch(/child-1 could not be closed: unlock failed/)
  })

  it('keeps an oversized report within the tool result limit', async () => {
    const h = harness([{ text: `START${'x'.repeat(5_000)}END` }], { maxToolResultChars: 1_000 })
    const result = await h.run(TASK)
    expect(result.isError).toBeUndefined()
    expect(result.content.length).toBeLessThanOrEqual(1_000)
    expect(result.content).toMatch(/^START/)
    expect(result.content).toMatch(/END$/)
    expect(result.content).toMatch(/characters left out/)
  })

  it('keeps an oversized partial text within the limit and still names the session', async () => {
    const h = harness([{ text: 'y'.repeat(5_000), finishReason: 'length' }], {
      maxToolResultChars: 1_000,
    })
    const result = await h.run(TASK)
    expect(result.content.length).toBeLessThanOrEqual(1_000)
    expect(result.content).toMatch(/session child-1\b/)
  })
})

describe('a very small tool result limit', () => {
  it.each([64, 256, 400])(
    'keeps the session id and the reason within %i characters',
    async (max) => {
      const h = harness([{ text: 'z'.repeat(3_000), toolCalls: [call('read')] }], {
        config: { maxSteps: 1 },
        maxToolResultChars: max,
      })
      const result = await h.run(TASK)
      expect(result.isError).toBe(true)
      expect(result.content).toMatch(/^The subagent \(session child-1\) did not finish/)
      if (max >= 256) expect(result.content.length).toBeLessThanOrEqual(max)
    },
  )

  it('cuts an oversized report to the limit', async () => {
    const h = harness([{ text: 'r'.repeat(500) }], { maxToolResultChars: 64 })
    const result = await h.run(TASK)
    expect(result.content).toBe('r'.repeat(64))
  })
})

describe('aborting', () => {
  it('passes the signal to the tools of the subagent and reports the interruption', async () => {
    const controller = new AbortController()
    const read = fakeTool('read', {
      async execute(ctx) {
        controller.abort()
        return { content: `aborted=${ctx.signal.aborted}` }
      },
    })
    const h = harness(
      [{ text: 'Reading.', toolCalls: [call('read')] }, { text: 'never requested' }],
      { tools: [read] },
    )
    const result = await h.run(TASK, { signal: controller.signal })

    expect(read.contexts[0]?.signal).toBe(controller.signal)
    expect(h.llm.requests).toHaveLength(1)
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/the user interrupted it/)
    expect(result.content).toMatch(/Reading\./)
    expect(result.content).toMatch(/child-1/)
    expect(result.spent).toHaveLength(1)
    expect(h.store.created[0]!.closed).toBe(true)
  })

  it('names the limit when a limit of the run, not the user, stopped it', async () => {
    const controller = new AbortController()
    const h = harness([
      () => {
        controller.abort(new RunLimitError('the --max-cost limit was reached'))
        return { error: new Error('request aborted') }
      },
    ])
    const result = await h.run(TASK, { signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/the --max-cost limit was reached/)
    expect(result.content).not.toMatch(/user/)
  })

  it('passes the signal to the model request and reports an abort during it', async () => {
    const controller = new AbortController()
    const h = harness([
      (request) => {
        expect(request.signal).toBe(controller.signal)
        controller.abort()
        return { error: new Error('request aborted') }
      },
    ])
    const result = await h.run(TASK, { signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/the user interrupted it/)
    expect(result.content).not.toMatch(/request aborted/)
    expect(h.store.created[0]!.closed).toBe(true)
  })

  it('makes no model request when already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const h = harness([{ text: 'unused' }])
    const result = await h.run(TASK, { signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(h.llm.requests).toHaveLength(0)
    expect(h.store.created[0]!.closed).toBe(true)
  })
})

describe('usage', () => {
  it('reports every model request of the child session, compaction included, per model', async () => {
    let compacted = false
    const compactor: Compactor = {
      shouldCompact: () => !compacted,
      async compact({ session }) {
        compacted = true
        await session.append({
          type: 'usage',
          usage: { inputTokens: 300, outputTokens: 40, cachedInputTokens: 100 },
          model: 'summary-model',
          source: 'compaction',
        })
        await session.append({
          type: 'usage',
          usage: { inputTokens: 7, outputTokens: 1 },
          model: 'scripted-model',
          source: 'compaction',
        })
        return undefined
      },
    }
    const h = harness([{ toolCalls: [call('read')] }, { text: 'report' }], { compactor })
    const result = await h.run(TASK)

    expect(result.spent).toEqual([
      {
        model: 'summary-model',
        usage: { inputTokens: 300, outputTokens: 40, cachedInputTokens: 100 },
      },
      {
        model: 'scripted-model',
        usage: { inputTokens: 27, outputTokens: 11, cachedInputTokens: 0 },
      },
    ])
  })
})

describe('events', () => {
  it('forwards the events of the subagent run to the interface layer', async () => {
    const h = harness([{ text: 'Reading.', toolCalls: [call('read')] }, { text: 'report' }])
    await h.run(TASK)
    expect(h.events.map((event) => event.type)).toEqual([
      'text_delta',
      'assistant_message',
      'tool_start',
      'tool_end',
      'text_delta',
      'assistant_message',
      'turn_end',
    ])
    expect(h.events.at(-1)).toEqual({ type: 'turn_end', reason: 'done' })
  })

  it('runs without an event sink', async () => {
    const h = harness([{ text: 'report' }])
    const result = await h.run(TASK, { emit: undefined })
    expect(result.content).toBe('report')
  })
})

describe('inside the loop of the main agent', () => {
  it('shows the main conversation only the report, logs the usage and wraps the events', async () => {
    const h = harness([{ toolCalls: [call('read')] }, { text: 'The parser is in src/config.ts.' }])
    const main = new ScriptedLLM([
      { toolCalls: [call('task', { ...TASK, agent: 'explore' }, 'call-1')] },
      { text: 'Found it.' },
    ])
    const deps: LoopDeps = {
      llm: main,
      tools: new ToolRegistry([h.tool]),
      permissions: h.permissions,
      approver: h.approver,
      context: noContext,
      compactor: noCompaction,
      limits: { maxSteps: 10, maxTurnTokens: 0, maxToolResultChars: 10_000 },
    }
    const session = new MemorySession({ id: 'main', cwd: '/work/project' })
    const events: AgentEvent[] = []
    const turn = await runTurn(deps, session, 'Where is the parser?', {
      onEvent: (event) => events.push(event),
    })

    expect(turn.reason).toBe('done')
    expect(turn.usage).toMatchObject({ inputTokens: 40, outputTokens: 20 })
    expect(h.store.created[0]!.meta).toMatchObject({ parentId: 'main', cwd: '/work/project' })

    const roles = session.messages().map((message) => message.role)
    expect(roles).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(session.messages()[2]).toMatchObject({
      name: 'task',
      content: 'The parser is in src/config.ts.',
    })
    expect(
      session.events().filter((event) => event.type === 'usage' && event.source === 'subagent'),
    ).toMatchObject([{ model: 'scripted-model', usage: { inputTokens: 20, outputTokens: 10 } }])

    const nested = events.filter((event) => event.type === 'subagent')
    expect(nested.length).toBeGreaterThan(0)
    expect(nested.every((event) => event.call.id === 'call-1')).toBe(true)
    expect(nested.map((event) => event.event.type)).toContain('tool_start')
    expect(nested.at(-1)?.event).toEqual({ type: 'turn_end', reason: 'done' })
  })

  it('counts what the subagent spent toward the token budget of the main turn', async () => {
    const h = harness([{ text: 'report' }])
    const main = new ScriptedLLM([{ toolCalls: [call('task', TASK)] }, { text: 'unused' }])
    const turn = await runTurn(
      {
        llm: main,
        tools: new ToolRegistry([h.tool]),
        permissions: h.permissions,
        approver: h.approver,
        context: noContext,
        compactor: noCompaction,
        limits: { maxSteps: 10, maxTurnTokens: 30, maxToolResultChars: 10_000 },
      },
      new MemorySession(),
      'go',
    )
    expect(turn.reason).toBe('token_budget')
    expect(main.requests).toHaveLength(1)
  })
})

describe('explore subagents called in one step', () => {
  const explore = (name: string): ToolCall =>
    call('task', { description: `Task ${name}`, prompt: `prompt ${name}`, agent: 'explore' }, name)
  const general = (name: string): ToolCall =>
    call('task', { description: `Task ${name}`, prompt: `prompt ${name}` }, name)

  /** Which task a model request of a subagent belongs to, read from its prompt. */
  const taskOf = (request: { messages: { role: string; content: string }[] }): string =>
    request.messages.find((message) => message.role === 'user')?.content.replace('prompt ', '') ??
    ''
  const asked = (request: { messages: { role: string }[] }): boolean =>
    request.messages.some((message) => message.role === 'tool')

  /** A subagent model that reads once and then reports; every request goes through `each`. */
  function reader(count: number, each?: (name: string, second: boolean) => Promise<void>) {
    const state = { active: 0, most: 0, order: [] as string[] }
    const step: ScriptedStep = async (request) => {
      const name = taskOf(request)
      const second = asked(request)
      if (!second) {
        state.order.push(name)
        state.active += 1
        state.most = Math.max(state.most, state.active)
      }
      await each?.(name, second)
      if (!second) return { toolCalls: [call('read', {}, `read-${name}`)] }
      state.active -= 1
      return { text: `report ${name}` }
    }
    return { steps: Array.from({ length: count * 2 }, () => step), state }
  }

  async function turn(h: Harness, calls: ToolCall[], options: { signal?: AbortSignal } = {}) {
    const session = new MemorySession({ id: 'main', cwd: '/work/project' })
    const events: AgentEvent[] = []
    const result = await runTurn(
      {
        llm: new ScriptedLLM([{ toolCalls: calls }, { text: 'done' }]),
        tools: new ToolRegistry([h.tool]),
        permissions: h.permissions,
        approver: h.approver,
        context: noContext,
        compactor: noCompaction,
        limits: { maxSteps: 10, maxTurnTokens: 0, maxToolResultChars: 10_000 },
      },
      session,
      'go',
      {
        onEvent: (event) => events.push(event),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
    )
    const results = session
      .messages()
      .flatMap((message) => (message.role === 'tool' ? [message] : []))
    return { session, events, result, results }
  }

  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 2))

  it('runs them at the same time and returns the reports in the order of the calls', async () => {
    let bDone = (): void => {}
    const afterB = new Promise<void>((resolve) => {
      bDone = resolve
    })
    // The first subagent reports only after the second has: one after another would never finish.
    const { steps, state } = reader(2, async (name, second) => {
      if (!second) return
      if (name === 'a') await afterB
      else bDone()
    })
    const h = harness(steps)
    const { results, session, result } = await turn(h, [explore('a'), explore('b')])

    expect(state.most).toBe(2)
    expect(results).toMatchObject([
      { toolCallId: 'a', content: 'report a' },
      { toolCallId: 'b', content: 'report b' },
    ])
    const spent = session
      .events()
      .filter((event) => event.type === 'usage' && event.source === 'subagent')
    expect(spent).toMatchObject([
      { usage: { inputTokens: 20, outputTokens: 10 } },
      { usage: { inputTokens: 20, outputTokens: 10 } },
    ])
    expect(result.usage).toMatchObject({ inputTokens: 60, outputTokens: 30 })
    expect(h.store.created.map((child) => child.meta.parentId)).toEqual(['main', 'main'])
  })

  it('keeps what each subagent saw in its own session', async () => {
    const { steps } = reader(2, tick)
    const h = harness(steps)
    await turn(h, [explore('a'), explore('b')])

    for (const child of h.store.created) {
      const messages = child.messages()
      const name = taskOf({ messages })
      expect(messages.map((message) => message.role)).toEqual([
        'system',
        'user',
        'assistant',
        'tool',
        'assistant',
      ])
      expect(messages.at(-1)).toMatchObject({ content: `report ${name}` })
      expect(messages[3]).toMatchObject({ toolCallId: `read-${name}` })
    }
  })

  it('names the call each nested event belongs to', async () => {
    const { steps } = reader(2, tick)
    const h = harness(steps)
    const { events } = await turn(h, [explore('a'), explore('b')])

    for (const name of ['a', 'b']) {
      const own = events.flatMap((event) =>
        event.type === 'subagent' && event.call.id === name ? [event.event] : [],
      )
      expect(own.at(-1)).toEqual({ type: 'turn_end', reason: 'done' })
      expect(own).toContainEqual(
        expect.objectContaining({ type: 'tool_end', call: call('read', {}, `read-${name}`) }),
      )
    }
  })

  it('runs them one after another when a general subagent is among them', async () => {
    const { steps, state } = reader(3, tick)
    const h = harness(steps)
    const { results } = await turn(h, [explore('a'), general('b'), explore('c')])

    expect(state.most).toBe(1)
    expect(state.order).toEqual(['a', 'b', 'c'])
    expect(results.map((message) => message.content)).toEqual(['report a', 'report b', 'report c'])
  })

  it('runs no more at a time than the configured number', async () => {
    const { steps, state } = reader(5, tick)
    const h = harness(steps, { config: { maxConcurrent: 2 } })
    const { results } = await turn(h, ['a', 'b', 'c', 'd', 'e'].map(explore))

    expect(state.most).toBe(2)
    expect(results.map((message) => message.content)).toEqual(
      ['a', 'b', 'c', 'd', 'e'].map((name) => `report ${name}`),
    )
  })

  it.each([1, 0, -3, Number.NaN, Number.POSITIVE_INFINITY])(
    'runs them one after another when the configured number is %s',
    async (maxConcurrent) => {
      const { steps, state } = reader(3, tick)
      const h = harness(steps, { config: { maxConcurrent } })
      await turn(h, ['a', 'b', 'c'].map(explore))

      expect(state.most).toBe(1)
      expect(state.order).toEqual(['a', 'b', 'c'])
    },
  )

  it('tells the model how many run at once, and nothing of it when it is one', () => {
    expect(harness([]).tool.spec.description).toContain('up to 4 run at once')
    expect(harness([], { config: { maxConcurrent: 1 } }).tool.spec.description).not.toContain(
      'at once',
    )
  })

  const outside = (ctx: ToolContext): PermissionRequest[] => [
    { kind: 'read', tool: 'read', path: `/outside/${ctx.sessionId}` },
  ]

  it('asks for approvals one at a time and says which call each comes from', async () => {
    const { steps } = reader(3)
    let asking = 0
    let most = 0
    const origins: (string | undefined)[] = []
    const approver: Approver = {
      async ask(_request, _verdict, _signal, origin) {
        asking += 1
        most = Math.max(most, asking)
        origins.push(origin?.toolCallId)
        await tick()
        asking -= 1
        return { decision: 'allow' }
      },
    }
    const h = harness(steps, {
      approver,
      tools: [fakeTool('read', { requests: outside })],
      permissions: new StaticPermissions('ask'),
    })
    const { results } = await turn(h, ['a', 'b', 'c'].map(explore), {})

    expect(most).toBe(1)
    expect([...origins].sort()).toEqual(['a', 'b', 'c'])
    expect(results.every((message) => message.isError !== true)).toBe(true)
    for (const child of h.store.created) {
      expect(child.events().filter((event) => event.type === 'permission')).toHaveLength(1)
    }
  })

  it('does not ask again for what an answer remembered meanwhile already settles', async () => {
    const { steps } = reader(2)
    let remembered = false
    const permissions = new StaticPermissions(() =>
      remembered
        ? { decision: 'allow', reason: 'remembered', answered: true }
        : { decision: 'ask', reason: 'outside the project' },
    )
    permissions.remember = async () => {
      remembered = true
    }
    const read = fakeTool('read', {
      requests: () => [{ kind: 'read', tool: 'read', path: '/outside/shared' }],
    })
    let asked = 0
    const approver: Approver = {
      async ask() {
        asked += 1
        await tick()
        return { decision: 'allow', remember: 'session' }
      },
    }
    const h = harness(steps, {
      approver,
      tools: [read],
      permissions,
    })
    await turn(h, [explore('a'), explore('b')], {})

    expect(asked).toBe(1)
    expect(read.contexts).toHaveLength(2)
  })

  it('stops all of them on abort and gives every call a result', async () => {
    const controller = new AbortController()
    const { steps } = reader(3, async (name) => {
      if (name === 'b') controller.abort()
      await tick()
    })
    const h = harness(steps, { config: { maxConcurrent: 2 } })
    const { result, results } = await turn(h, ['a', 'b', 'c'].map(explore), {
      signal: controller.signal,
    })

    expect(result.reason).toBe('aborted')
    expect(results.map((message) => message.toolCallId)).toEqual(['a', 'b', 'c'])
    expect(results.every((message) => message.isError === true)).toBe(true)
    // The third was waiting for a free place and never started.
    expect(h.store.created).toHaveLength(2)
    expect(results[2]?.content).toContain('not started')
  })

  it('withdraws approvals still waiting when the turn is aborted', async () => {
    const controller = new AbortController()
    const { steps } = reader(2)
    let asked = 0
    const approver: Approver = {
      ask(_request, _verdict, signal) {
        asked += 1
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('cancelled')))
          setTimeout(() => controller.abort(), 2)
        })
      },
    }
    const h = harness(steps, {
      approver,
      tools: [fakeTool('read', { requests: outside })],
      permissions: new StaticPermissions('ask'),
    })
    const { results } = await turn(h, [explore('a'), explore('b')], {
      signal: controller.signal,
    })

    expect(asked).toBe(1)
    expect(results).toMatchObject([{ isError: true }, { isError: true }])
  })
})

describe('the explore agent', () => {
  it('is refused anything but reading, whatever its tools ask for', async () => {
    const read = fakeTool('read', {
      requests: (ctx) => [{ kind: 'exec', tool: 'read', command: 'rm -rf .', cwd: ctx.cwd }],
    })
    const h = harness([{ toolCalls: [call('read')] }, { text: 'could not' }], {
      tools: [read],
      permissions: new StaticPermissions('allow'),
    })
    await h.run({ ...TASK, agent: 'explore' })

    expect(read.contexts).toHaveLength(0)
    expect(h.approver.asked).toHaveLength(0)
    const tool = h.store.created[0]!.messages().find((message) => message.role === 'tool')
    expect(tool).toMatchObject({ isError: true })
    expect(tool?.content).toContain('can only read')
  })

  it('may run beside others; the general agent may not', () => {
    const h = harness([])
    expect(h.tool.concurrent?.(h.tool.parse({ ...TASK, agent: 'explore' }))).toBe(true)
    expect(h.tool.concurrent?.(h.tool.parse(TASK))).toBe(false)
  })
})

describe('a subagent in a git worktree', () => {
  let base: string
  let project: string
  const scoped: { root: string; gitDir: string }[] = []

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

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'wanli-task-worktree-'))
    project = join(base, 'project')
    mkdirSync(join(project, 'src'), { recursive: true })
    mkdirSync(join(base, 'home'))
    git(['init', '-q', '-b', 'main'])
    writeFileSync(join(project, 'src', 'a.txt'), 'a\n')
    git(['add', '-A'])
    git(['commit', '-q', '-m', 'first'])
    scoped.length = 0
  })

  afterEach(() => {
    removeTempDir(base)
  })

  /** A `write` tool that creates `made.txt` in the directory it is run in. */
  const writer = (): ReturnType<typeof fakeTool> =>
    fakeTool('write', {
      async execute(ctx) {
        writeFileSync(join(ctx.cwd, 'made.txt'), 'made\n')
        return { content: 'written' }
      },
    })

  function isolated(
    steps: ScriptedStep[],
    options: {
      projectRoot?: string
      scopeTools?: Tool[]
      scope?: NonNullable<TaskToolOptions['worktrees']>['scope']
      maxToolResultChars?: number
      permissions?: StaticPermissions
      approver?: Approver
      config?: Partial<TaskToolOptions['config']>
      tools?: Tool[]
    } = {},
  ): Harness & { scopePermissions: StaticPermissions; scopeContexts: ContextLoader[] } {
    const scopePermissions = new StaticPermissions('allow')
    const scopeContexts: ContextLoader[] = []
    const made = harness(steps, {
      ...(options.maxToolResultChars !== undefined
        ? { maxToolResultChars: options.maxToolResultChars }
        : {}),
      ...(options.permissions !== undefined ? { permissions: options.permissions } : {}),
      ...(options.approver !== undefined ? { approver: options.approver } : {}),
      ...(options.config !== undefined ? { config: options.config } : {}),
      ...(options.tools !== undefined ? { tools: options.tools } : {}),
      worktrees: {
        projectRoot: options.projectRoot ?? project,
        dir: join(base, 'worktrees'),
        home: join(base, 'home'),
        env: { ...process.env },
        scope:
          options.scope ??
          ((root, gitDir) => {
            scoped.push({ root, gitDir })
            return {
              tools: new ToolRegistry(options.scopeTools ?? [writer(), fakeTool('task')]),
              permissions: scopePermissions,
              createContext() {
                const context = { ...noContext }
                scopeContexts.push(context)
                return context
              },
            }
          }),
      },
    })
    return {
      ...made,
      scopePermissions,
      scopeContexts,
      run: (args, extra = {}) =>
        made.tool.execute(made.tool.parse(args), { ...made.ctx, cwd: project, ...extra }),
    }
  }

  const WORK = { ...TASK, worktree: true }

  describe('called with others in one step', () => {
    const work = (name: string, more: Record<string, unknown> = {}): ToolCall =>
      call(
        'task',
        { description: `Task ${name}`, prompt: `prompt ${name}`, worktree: true, ...more },
        name,
      )
    const taskOf = (request: { messages: { role: string; content: string }[] }): string =>
      request.messages.find((message) => message.role === 'user')?.content.replace('prompt ', '') ??
      ''

    /** Subagents that each write a file named after their task; `state.most` is how many worked at once. */
    function writers(count: number, hold?: (name: string) => Promise<void>) {
      const state = { active: 0, most: 0 }
      const step: ScriptedStep = async (request) => {
        const name = taskOf(request)
        if (request.messages.some((message) => message.role === 'tool')) {
          state.active -= 1
          return { text: `report ${name}` }
        }
        state.active += 1
        state.most = Math.max(state.most, state.active)
        await hold?.(name)
        return { toolCalls: [call('write', { name }, `write-${name}`)] }
      }
      const tool = defineTool<{ name: string }>({
        spec: { name: 'write', description: 'Writes.', parameters: { type: 'object' } },
        parse: (raw) => ({ name: String((raw as { name?: unknown }).name ?? 'general') }),
        permissions: () => [],
        async execute(args, ctx) {
          writeFileSync(join(ctx.cwd, `${args.name}.txt`), `${args.name}\n`)
          return { content: 'written' }
        },
      })
      return { steps: Array.from({ length: count * 2 }, () => step), state, tool }
    }

    async function turn(h: Harness, calls: ToolCall[], signal?: AbortSignal) {
      const session = new MemorySession({ id: 'main', cwd: project })
      await runTurn(
        {
          llm: new ScriptedLLM([{ toolCalls: calls }, { text: 'done' }]),
          tools: new ToolRegistry([h.tool]),
          permissions: h.permissions,
          approver: h.approver,
          context: noContext,
          compactor: noCompaction,
          limits: { maxSteps: 10, maxTurnTokens: 0, maxToolResultChars: 10_000 },
        },
        session,
        'go',
        signal !== undefined ? { signal } : {},
      )
      return session.messages().flatMap((message) => (message.role === 'tool' ? [message] : []))
    }

    const branchOf = (content: string): string =>
      /`(wanli\/task-[0-9a-f]{8})`/.exec(content)?.[1] as string

    /** Lets the first `count` subagents go on only when all of them have started. */
    function allStarted(count: number): () => Promise<void> {
      let started = 0
      let open = (): void => {}
      const all = new Promise<void>((resolve) => {
        open = resolve
      })
      return async () => {
        started += 1
        if (started >= count) open()
        await all
      }
    }

    it('may run beside others, unlike one that works in the workspace', () => {
      const h = isolated([])
      expect(h.tool.concurrent?.(h.tool.parse(WORK))).toBe(true)
      expect(h.tool.concurrent?.(h.tool.parse(TASK))).toBe(false)
      const one = isolated([], { config: { maxConcurrent: 1 } })
      expect(one.tool.concurrent?.(one.tool.parse(WORK))).toBe(false)
    })

    it('tells the model that they run at the same time, and nothing of it when the limit is one', () => {
      expect(isolated([]).tool.spec.description).toContain('up to 4 at once together')
      expect(isolated([], { config: { maxConcurrent: 1 } }).tool.spec.description).not.toContain(
        'at once',
      )
    })

    it('runs them at the same time, each in a worktree and with a branch of its own', async () => {
      // One after another would never finish: each waits for the other to have started.
      const { steps, state, tool } = writers(2, allStarted(2))
      const h = isolated(steps, { scopeTools: [tool] })

      const results = await turn(h, [work('a'), work('b')])

      expect(state.most).toBe(2)
      expect(results.map((result) => result.toolCallId)).toEqual(['a', 'b'])
      expect(results.map((result) => result.isError === true)).toEqual([false, false])
      expect(new Set(scoped.map((scope) => scope.root)).size).toBe(2)
      const [a, b] = results.map((result) => branchOf(result.content)) as [string, string]
      expect(a).not.toBe(b)
      expect(git(['show', '--name-only', '--format=', a]).trim()).toBe('a.txt')
      expect(git(['show', '--name-only', '--format=', b]).trim()).toBe('b.txt')
      expect(git(['status', '--porcelain'])).toBe('')
      expect(readdirSync(join(base, 'worktrees'))).toEqual([])
      expect(git(['worktree', 'list']).trim().split('\n')).toHaveLength(1)
    })

    it('tells the answer of a person to the others only when it names no file', async () => {
      const fetch: PermissionRequest = {
        kind: 'fetch',
        tool: 'web_fetch',
        url: 'https://example.com/',
        host: 'example.com',
      }
      const engines: StaticPermissions[] = []
      const start = allStarted(2)
      const step: ScriptedStep = async (request) => {
        if (request.messages.some((message) => message.role === 'tool')) return { text: 'report' }
        await start()
        return { toolCalls: [call('use', {}, `use-${taskOf(request)}`)] }
      }
      const use = (root: string): Tool =>
        fakeTool('use', {
          requests: () => [fetch, { kind: 'read', tool: 'read', path: join(root, 'a.txt') }],
        })
      const h = isolated(
        Array.from({ length: 4 }, () => step),
        {
          approver: staticApprover({ decision: 'allow', remember: 'session' }),
          scope: (root) => {
            const permissions = new StaticPermissions('ask')
            engines.push(permissions)
            return {
              tools: new ToolRegistry([use(root)]),
              permissions,
              createContext: () => ({ ...noContext }),
            }
          },
        },
      )

      await turn(h, [work('a'), work('b')])

      expect(engines).toHaveLength(2)
      for (const engine of engines) {
        const kinds = engine.remembered.map((given) => given.request.kind).sort()
        // Its own two answers, and the one of the other about the host.
        expect(kinds).toEqual(['fetch', 'fetch', 'read'])
      }
    })

    it('runs them beside explore subagents', async () => {
      const { steps, state, tool } = writers(2, allStarted(2))
      const h = isolated(steps, { scopeTools: [tool], tools: [fakeTool('read')] })

      const results = await turn(h, [work('a'), work('b', { worktree: false, agent: 'explore' })])

      expect(state.most).toBe(2)
      expect(results.map((result) => result.isError === true)).toEqual([false, false])
      expect(scoped).toHaveLength(1)
    })

    it('runs one after another when one of them works in the workspace', async () => {
      const { steps, state, tool } = writers(2)
      const h = isolated(steps, { scopeTools: [tool], tools: [tool] })

      const results = await turn(h, [work('a'), work('b', { worktree: false })])

      expect(state.most).toBe(1)
      expect(results.map((result) => result.isError === true)).toEqual([false, false])
      expect(readFileSync(join(project, 'b.txt'), 'utf8')).toBe('b\n')
      expect(existsSync(join(project, 'a.txt'))).toBe(false)
    })

    it('runs no more at once than the limit', async () => {
      const { steps, state, tool } = writers(3, allStarted(2))
      const h = isolated(steps, { scopeTools: [tool], config: { maxConcurrent: 2 } })

      const results = await turn(h, [work('a'), work('b'), work('c')])

      expect(state.most).toBe(2)
      expect(new Set(results.map((result) => branchOf(result.content))).size).toBe(3)
    })

    it('keeps the changes of the ones that were stopped, and starts none that waited', async () => {
      const stop = new AbortController()
      const { steps, tool } = writers(3)
      const stopping = defineTool<{ name: string }>({
        spec: tool.spec,
        parse: (raw) => tool.parse(raw) as { name: string },
        permissions: () => [],
        async execute(args, ctx) {
          const result = await tool.execute(args, ctx)
          if (args.name === 'a') stop.abort()
          return result
        },
      })
      const h = isolated(steps, { scopeTools: [stopping], config: { maxConcurrent: 2 } })

      const results = await turn(h, [work('a'), work('b'), work('c')], stop.signal)

      console.log(JSON.stringify(results, null, 1))
      expect(git(['show', '--name-only', '--format=', branchOf(results[0]!.content)]).trim()).toBe(
        'a.txt',
      )
      expect(results[2]!.content).toContain('was not started')
      expect(scoped.length).toBeLessThan(3)
      expect(git(['status', '--porcelain'])).toBe('')
      expect(readdirSync(join(base, 'worktrees'))).toEqual([])
    })
  })

  it('offers the argument only when worktrees are available', () => {
    const plain = harness([]).tool
    expect(JSON.stringify(plain.spec.parameters)).not.toContain('worktree')
    expect(plain.spec.description).not.toContain('worktree')
    expect(() => plain.parse(WORK)).toThrow(ToolInputError)

    const { tool } = isolated([])
    expect(JSON.stringify(tool.spec.parameters)).toContain('worktree')
    expect(tool.spec.description).toContain('`worktree: true`')
    expect(tool.parse(WORK)).toMatchObject({ agent: 'general', worktree: true })
    expect(() => tool.parse({ ...WORK, agent: 'explore' })).toThrow(/does not apply/)
    expect(() => tool.parse({ ...TASK, worktree: 'yes' })).toThrow(ToolInputError)
  })

  it('runs the subagent with the tools, permissions and context of the worktree', async () => {
    const h = isolated([{ toolCalls: [call('write')] }, { text: 'The file is made.' }])

    const result = await h.run(WORK, { cwd: join(project, 'src') })

    expect(result.isError).toBeUndefined()
    expect(scoped).toHaveLength(1)
    const root = scoped[0]?.root as string
    expect(root.startsWith(join(base, 'worktrees'))).toBe(true)
    expect(scoped[0]?.gitDir).toBe(join(project, '.git'))
    expect(toolNames(h.llm)).toEqual(['write'])
    expect(h.store.created[0]?.meta.cwd).toBe(join(root, 'src'))
    expect(h.scopeContexts).toHaveLength(1)
    expect(h.contexts).toHaveLength(0)
    expect(h.permissions.evaluated).toEqual([])
    expect(String(h.llm.requests[0]?.messages[0]?.content)).toContain(
      `You work in a git worktree at ${root}`,
    )
  })

  it('returns the report with the branch and leaves the workspace unchanged', async () => {
    const h = isolated([{ toolCalls: [call('write')] }, { text: 'The file is made.' }])

    const result = await h.run(WORK)

    const branch = /`(wanli\/task-[0-9a-f]{8})`/.exec(result.content)?.[1] as string
    expect(result.content.startsWith('The file is made.')).toBe(true)
    expect(result.content).toContain('Nothing was changed in the workspace')
    expect(result.content).toContain('made.txt')
    expect(result.content).toContain(`git show --format= --binary ${branch} | git apply`)
    expect(existsSync(join(project, 'made.txt'))).toBe(false)
    expect(git(['status', '--porcelain'])).toBe('')
    expect(git(['show', '--stat', '--format=', branch])).toContain('made.txt')
    expect(readdirSync(join(base, 'worktrees'))).toEqual([])
  })

  it('says where to run git for the branch', async () => {
    const h = isolated([{ toolCalls: [call('write')] }, { text: 'The file is made.' }])
    const result = await h.run(WORK, { cwd: join(project, 'src') })
    expect(result.content).toContain(`Run git for them in ${project}`)
  })

  it('refuses when the session works outside the project', async () => {
    const h = isolated([{ text: 'never' }])

    const result = await h.run(WORK, { cwd: base })

    expect(result.isError).toBe(true)
    expect(result.content).toContain('outside the project')
    expect(h.llm.requests).toHaveLength(0)
    expect(existsSync(join(base, 'worktrees'))).toBe(false)
  })

  it('takes over only a denial from the engine of the main agent', async () => {
    for (const [decision, outcome] of [
      ['ask', 'bash ran'],
      ['deny', 'Permission denied'],
    ] as const) {
      const permissions = new StaticPermissions(decision)
      const h = isolated([{ toolCalls: [call('bash')] }, { text: 'Done.' }], {
        permissions,
        scope: () => ({
          tools: new ToolRegistry([
            fakeTool('bash', {
              requests: (ctx) => [
                { kind: 'exec', tool: 'bash', command: 'npm test', cwd: ctx.cwd },
              ],
            }),
          ]),
          permissions: new StaticPermissions('allow'),
          createContext: () => ({ ...noContext }),
        }),
      })

      await h.run(WORK)

      expect(JSON.stringify(h.llm.requests[1]?.messages)).toContain(outcome)
      expect(h.approver.asked).toHaveLength(0)
      expect(permissions.evaluated).toMatchObject([{ kind: 'exec', command: 'npm test' }])
    }
  })

  it('refuses a command that names the worktree when the path of the project cannot stand in a command', async () => {
    const spaced = join(base, 'my project')
    mkdirSync(spaced)
    writeFileSync(join(spaced, 'a.txt'), 'a\n')
    for (const args of [
      ['init', '-q', '-b', 'main'],
      ['add', '-A'],
      ['commit', '-q', '-m', 'first'],
    ]) {
      execFileSync('git', args, {
        cwd: spaced,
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
    }
    const asProject = new StaticPermissions('allow')
    const bash = (id: string, command: (cwd: string) => string): Tool =>
      fakeTool(id, {
        requests: (ctx) => [
          { kind: 'exec', tool: 'bash', command: command(ctx.cwd), cwd: ctx.cwd },
        ],
      })
    const h = isolated(
      [{ toolCalls: [call('full', {}, 'c1'), call('relative', {}, 'c2')] }, { text: 'Done.' }],
      {
        projectRoot: spaced,
        scope: () => ({
          tools: new ToolRegistry([
            bash('full', (cwd) => `cat ${join(cwd, 'a.txt')}`),
            bash('relative', () => 'cat a.txt'),
          ]),
          permissions: new StaticPermissions('allow'),
          asProject,
          createContext: () => ({ ...noContext }),
        }),
      },
    )

    await h.run(WORK, { cwd: spaced })

    const results = h.llm.requests[1]?.messages.filter((message) => message.role === 'tool')
    expect(results?.[0]?.content).toContain('relative to the working directory')
    expect(results?.[1]?.content).toBe('relative ran')
    expect(asProject.evaluated).toMatchObject([{ command: 'cat a.txt', cwd: spaced }])
  })

  it('judges each request as in the project too, and records the answer of a person in both engines', async () => {
    const answers: PermissionRequest[] = []
    const asProject = new StaticPermissions((request) =>
      answers.some((given) => JSON.stringify(given) === JSON.stringify(request))
        ? { decision: 'allow', reason: 'remembered', answered: true }
        : { decision: 'ask', reason: 'a rule of the project' },
    )
    asProject.remember = async (request) => {
      answers.push(request)
    }
    const scopePermissions = new StaticPermissions('allow')
    const main = new StaticPermissions('ask')
    const asked: PermissionRequest[] = []
    let root = ''
    const h = isolated(
      [{ toolCalls: [call('read')] }, { toolCalls: [call('read')] }, { text: 'Done.' }],
      {
        permissions: main,
        approver: {
          async ask(request) {
            asked.push(request)
            return { decision: 'allow', remember: 'session' }
          },
        },
        scope: (worktreeRoot) => {
          root = worktreeRoot
          return {
            tools: new ToolRegistry([
              fakeTool('read', {
                requests: () => [{ kind: 'read', tool: 'read', path: join(worktreeRoot, 'a.txt') }],
              }),
            ]),
            permissions: scopePermissions,
            asProject,
            createContext: () => ({ ...noContext }),
          }
        },
      },
    )

    await h.run(WORK)

    const inWorktree = { kind: 'read', tool: 'read', path: join(root, 'a.txt') }
    const inProject = { kind: 'read', tool: 'read', path: join(project, 'a.txt') }
    expect(asked).toEqual([inWorktree])
    expect(scopePermissions.remembered).toMatchObject([{ request: inWorktree, scope: 'session' }])
    expect(answers).toEqual([inProject])
    expect(main.remembered).toEqual([])
  })

  it('says so when the subagent changed nothing', async () => {
    const h = isolated([{ text: 'Nothing to do.' }])
    const result = await h.run(WORK)
    expect(result.content).toContain('left no file changes')
    expect(git(['branch', '--list']).trim()).toBe('* main')
  })

  it('keeps the note about the branch when the report is too long', async () => {
    const h = isolated([{ toolCalls: [call('write')] }, { text: 'x'.repeat(20_000) }], {
      maxToolResultChars: 6_000,
    })
    const result = await h.run(WORK)
    expect(result.content.length).toBeLessThanOrEqual(6_000)
    expect(result.content).toMatch(/git branch -D wanli\/task-[0-9a-f]{8}/)
  })

  it('keeps what a subagent that stopped early had changed', async () => {
    const h = isolated([{ toolCalls: [call('write')] }, { error: new Error('boom') }])
    const result = await h.run(WORK)
    expect(result.isError).toBe(true)
    expect(result.content).toContain('did not finish')
    expect(result.content).toMatch(/on the branch `wanli\/task-/)
    expect(existsSync(join(project, 'made.txt'))).toBe(false)
  })

  it('does not start the subagent when the project is not a git repository', async () => {
    const plain = join(base, 'plain')
    mkdirSync(plain)
    const h = isolated([{ text: 'never' }], { projectRoot: plain })

    const result = await h.run(WORK, { cwd: plain })

    expect(result.isError).toBe(true)
    expect(result.content).toContain('was not started')
    expect(result.content).toContain('not a git repository')
    expect(result.content).toContain('without `worktree`')
    expect(h.store.created).toHaveLength(0)
    expect(h.llm.requests).toHaveLength(0)
    expect(scoped).toHaveLength(0)
  })

  it('does not start the subagent when its tools cannot be scoped to the worktree', async () => {
    const h = isolated([{ text: 'never' }], {
      scope: () => {
        throw new Error('no sandbox for the worktree')
      },
    })

    const result = await h.run(WORK)

    expect(result.isError).toBe(true)
    expect(result.content).toContain('no sandbox for the worktree')
    expect(h.store.created).toHaveLength(0)
    expect(h.llm.requests).toHaveLength(0)
    expect(readdirSync(join(base, 'worktrees'))).toEqual([])
    expect(git(['worktree', 'list']).trim().split('\n')).toHaveLength(1)
  })

  it('does not make a worktree when the turn was already stopped', async () => {
    const h = isolated([{ text: 'never' }])
    const controller = new AbortController()
    controller.abort()
    const result = await h.run(WORK, { signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(existsSync(join(base, 'worktrees'))).toBe(false)
  })

  it('leaves a call without the argument in the workspace', async () => {
    const h = isolated([{ toolCalls: [call('write')] }, { text: 'done' }])
    const result = await h.run(TASK)
    expect(result.content).toBe('done')
    expect(scoped).toHaveLength(0)
    expect(h.store.created[0]?.meta.cwd).toBe(project)
  })
})

describe('a defined subagent type', () => {
  const define = (
    name: string,
    rest: Partial<NonNullable<TaskToolOptions['agents']>[number]> = {},
  ): NonNullable<TaskToolOptions['agents']>[number] => ({
    name,
    description: `What ${name} is for.`,
    prompt: `You are the ${name}.`,
    scope: 'project',
    path: `/work/project/.wanli/agents/${name}.md`,
    ...rest,
  })
  const systemPrompt = (llm: ScriptedLLM): string =>
    String(llm.requests[0]?.messages.find((message) => message.role === 'system')?.content)

  it('is offered by name with its description', () => {
    const { tool } = harness([], {
      agents: [define('reviewer', { tools: ['read', 'grep'] }), define('fixer')],
    })
    const schema = tool.spec.parameters as { properties: { agent: { enum: string[] } } }
    expect(schema.properties.agent.enum).toEqual(['general', 'explore', 'reviewer', 'fixer'])
    expect(tool.spec.description).toContain('`reviewer`')
    expect(tool.spec.description).toContain('What reviewer is for.')
    expect(tool.spec.description).toContain('What fixer is for.')
    expect(tool.parse({ ...TASK, agent: 'reviewer' })).toMatchObject({ agent: 'reviewer' })
    expect(() => tool.parse({ ...TASK, agent: 'unknown' })).toThrow(ToolInputError)
  })

  it('gets only the tools it lists and its prompt before the rules of a subagent', async () => {
    const h = harness([{ text: 'done' }], {
      agents: [define('fixer', { tools: ['read', 'write', 'task', 'nonsense'] })],
    })
    await h.run({ ...TASK, agent: 'fixer' })
    expect(toolNames(h.llm)).toEqual(['read', 'write'])
    const prompt = systemPrompt(h.llm)
    expect(prompt).toContain('# Agent: fixer\n\nYou are the fixer.')
    expect(prompt.indexOf('# Agent: fixer')).toBeLessThan(prompt.indexOf('# Subagent'))
    expect(h.store.created[0]?.messages()[0]?.content).toBe(prompt)
  })

  it('gets every tool of a general subagent when it lists none, never the task tool', async () => {
    const registry = new ToolRegistry(['read', 'write', 'bash', 'task'].map((n) => fakeTool(n)))
    const h = harness([{ text: 'done' }], { registry, agents: [define('fixer')] })
    await h.run({ ...TASK, agent: 'fixer' })
    expect(toolNames(h.llm)).toEqual(['read', 'write', 'bash'])
  })

  it('warns about a listed tool a subagent cannot have', () => {
    const warnings: string[] = []
    harness([], {
      agents: [define('fixer', { tools: ['read', 'task', 'todo', 'mcp__later__tool'] })],
      onWarning: (warning) => warnings.push(warning),
    })
    expect(warnings).toEqual([expect.stringContaining('"task", "todo"')])
  })

  it('gets an MCP tool it lists once the server offers it', async () => {
    const registry = new ToolRegistry([fakeTool('read')])
    const h = harness([{ text: 'done' }], {
      registry,
      agents: [define('fixer', { tools: ['read', 'mcp__s__echo'] })],
    })
    registry.register(fakeTool('mcp__s__echo'))
    registry.register(fakeTool('mcp__s__other'))
    await h.run({ ...TASK, agent: 'fixer' })
    expect(toolNames(h.llm)).toEqual(['read', 'mcp__s__echo'])
  })

  it('that lists only reading tools can only read and runs beside others', async () => {
    const permissions = new StaticPermissions('allow')
    const h = harness(
      [{ toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }] }, { text: 'done' }],
      {
        permissions,
        tools: [
          fakeTool('read', {
            requests: () => [{ kind: 'write', tool: 'read', path: '/work/project/a' }],
          }),
          fakeTool('write'),
        ],
        agents: [define('reviewer', { tools: ['read'] }), define('fixer', { tools: ['write'] })],
        worktrees: {
          projectRoot: '/work/project',
          dir: '/work/trees',
          home: '/work/home',
          scope: () => {
            throw new Error('not used')
          },
        },
      },
    )
    expect(h.tool.concurrent?.(h.tool.parse({ ...TASK, agent: 'reviewer' }))).toBe(true)
    expect(h.tool.concurrent?.(h.tool.parse({ ...TASK, agent: 'fixer' }))).toBe(false)
    expect(h.tool.concurrent?.(h.tool.parse({ ...TASK, agent: 'fixer', worktree: true }))).toBe(
      true,
    )
    expect(() => h.tool.parse({ ...TASK, agent: 'reviewer', worktree: true })).toThrow(
      /does not apply/,
    )
    await h.run({ ...TASK, agent: 'reviewer' })
    const results = (h.llm.requests[1]?.messages ?? []).filter((m) => m.role === 'tool')
    expect(String(results[0]?.content)).toContain('can only read')
  })

  it('runs on the model it names and reports the usage under that model', async () => {
    const other = new ScriptedLLM([{ text: 'from the other model' }])
    Object.defineProperty(other, 'model', { value: 'small-model' })
    const asked: string[] = []
    const h = harness([], {
      agents: [define('reviewer', { model: 'small-model' })],
      createLlm: (model) => {
        asked.push(model)
        return other
      },
    })
    const result = await h.run({ ...TASK, agent: 'reviewer' })
    await h.run({ ...TASK, agent: 'reviewer' }).catch(() => undefined)
    expect(asked).toEqual(['small-model'])
    expect(result.content).toContain('from the other model')
    expect(h.llm.requests).toHaveLength(0)
    const usage = h.store.created[0]?.events().find((event) => event.type === 'usage')
    expect(usage).toMatchObject({ model: 'small-model' })
  })

  it('that names a model is left out when no other model can be used', () => {
    const warnings: string[] = []
    const { tool } = harness([], {
      agents: [define('reviewer', { model: 'small-model' })],
      onWarning: (warning) => warnings.push(warning),
    })
    expect(() => tool.parse({ ...TASK, agent: 'reviewer' })).toThrow(ToolInputError)
    expect(warnings).toEqual([expect.stringContaining('names a model')])
  })

  it.each(['general', 'explore'])('cannot take the place of %s', async (name) => {
    const warnings: string[] = []
    const h = harness([{ text: 'done' }], {
      agents: [define(name, { tools: ['bash'], prompt: 'Do anything.' })],
      onWarning: (warning) => warnings.push(warning),
    })
    await h.run({ ...TASK, agent: name })
    expect(systemPrompt(h.llm)).not.toContain('Do anything.')
    expect(warnings).toEqual([expect.stringContaining('already used')])
  })
})
