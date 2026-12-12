import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  createAskUserTool,
  createMemoryStore,
  type App,
  type AppOptions,
  type Skill,
  type UndoResult,
} from '../app.ts'
import { DEFAULT_CONFIG, resolvePaths, type Config } from '../core/config.ts'
import { HarnessError } from '../core/errors.ts'
import { runTurn } from '../core/loop.ts'
import type { ClientCapabilities, ProtocolError } from '../core/protocol.ts'
import { ToolRegistry, asObject, defineTool, requireString } from '../core/tool.ts'
import type {
  BackgroundCommandStatus,
  ChatRequest,
  Decision,
  LspServerStatus,
  McpServerStatus,
  PermissionEngine,
  PermissionRequest,
  PermissionVerdict,
  Session,
  SessionEventBody,
  SessionMeta,
  SessionStore,
  ToolCall,
} from '../core/types.ts'
import {
  MemorySession,
  ScriptedLLM,
  noCompaction,
  noContext,
  type ScriptedStep,
} from '../testing/fakes.ts'
import { serve } from './index.ts'
import type { ServeSignal } from './server.ts'

/** Test kit for the server: a fake `App` over the real loop, and a protocol client on in-memory streams. */

export function call(id: string, name: string, args: unknown): ToolCall {
  return { id, name, arguments: JSON.stringify(args) }
}

/** A model step that never answers until the turn is aborted. */
export const hang: ScriptedStep = (request: ChatRequest) =>
  new Promise<ScriptedStep>((_resolve, reject) => {
    const abort = (): void => reject(new Error('request aborted'))
    if (request.signal?.aborted) abort()
    else request.signal?.addEventListener('abort', abort, { once: true })
  })

export class MemoryStore implements SessionStore {
  readonly sessions: MemorySession[] = []
  /** Ids whose `open` fails, like a corrupt file. */
  readonly broken = new Set<string>()
  /** Every session object `open` handed out. */
  readonly opened: MemorySession[] = []

  add(meta: Partial<SessionMeta> & { id: string; cwd: string }): MemorySession {
    const session = new MemorySession({
      createdAt: new Date((this.sessions.length + 1) * 1000).toISOString(),
      ...meta,
    })
    this.sessions.push(session)
    return session
  }

  async create(input: { cwd: string; parentId?: string; kind?: 'subagent' }): Promise<Session> {
    return this.add({ ...input, id: `session-${this.sessions.length + 1}` })
  }

  async open(id: string): Promise<Session> {
    const session = this.sessions.find((candidate) => candidate.meta.id === id)
    if (session === undefined) {
      throw new HarnessError('session_not_found', `Session "${id}" does not exist.`)
    }
    if (this.broken.has(id)) throw new HarnessError('session_corrupt', `Session ${id} is corrupt.`)
    this.opened.push(session)
    return session
  }

  async list(cwd?: string): Promise<SessionMeta[]> {
    return this.sessions
      .map((session) => session.meta)
      .filter((meta) => cwd === undefined || meta.cwd === cwd)
      .reverse()
  }

  async fork(id: string, uptoSeq?: number): Promise<Session> {
    const source = await this.open(id)
    const fork = this.add({
      id: `session-${this.sessions.length + 1}`,
      cwd: source.meta.cwd,
      parentId: id,
    })
    for (const event of source.events()) {
      if (uptoSeq !== undefined && event.seq > uptoSeq) break
      const { seq: _seq, ts: _ts, ...body } = event
      await fork.append(body as SessionEventBody)
    }
    return fork
  }
}

export interface FakeAppSpec {
  steps?: ScriptedStep[]
  /** Policy per request; defaults to ask for writes, allow otherwise. */
  decide?: (request: PermissionRequest) => Decision
  sandbox?:
    { active: boolean; backend: string; reason?: string; networkUnavailable?: string } | Error
  warnings?: string[]
  mcp?: McpServerStatus[]
  /** What `lspStatus` reports. */
  lsp?: LspServerStatus[]
  /** What `restartLsp` turns the status into; it is left as it is when absent. */
  restartLsp?: (server: string | undefined) => LspServerStatus[]
  /** What `reconnectMcp` turns the status into; it is left as it is when absent. */
  reconnectMcp?: (server: string | undefined) => McpServerStatus[]
  /** The background commands the app reports; `stopBackground` marks a running one as stopped by the user. */
  background?: BackgroundCommandStatus[]
  /** Makes `createApp` fail this many times before it works. */
  createErrors?: Error[]
  config?: (config: Config) => void
  undo?: (session: Session) => Promise<UndoResult | undefined>
  /** What `compact` does; defaults to "nothing to compact". */
  compact?: (session: Session, signal?: AbortSignal) => Promise<boolean>
  /** Skills that can be run as commands, with the instructions `expandSkill` puts in the turn input. */
  skills?: Array<Skill & { body: string }>
  closeError?: Error
  /** Harness home the memory files live under; a directory that does not exist by default. */
  home?: string
}

export interface FakeWorld {
  createApp(options: AppOptions): Promise<App>
  readonly appOptions: AppOptions[]
  readonly llm: ScriptedLLM
  readonly store: MemoryStore
  /** Writes that actually executed. */
  readonly executed: string[]
  readonly remembered: Array<{ request: PermissionRequest; decision: string; scope: string }>
  /** Times `app.close()` was called. */
  appClosed: number
  backgroundListeners: Set<() => void>
  lspListeners: Set<() => void>
}

export function fakeWorld(spec: FakeAppSpec = {}): FakeWorld {
  const llm = new ScriptedLLM(spec.steps ?? [])
  const store = new MemoryStore()
  const executed: string[] = []
  const createErrors = [...(spec.createErrors ?? [])]
  const decide =
    spec.decide ?? ((request: PermissionRequest) => (request.kind === 'write' ? 'ask' : 'allow'))
  const answers = new Map<string, 'allow' | 'deny'>()
  const key = (request: PermissionRequest): string => JSON.stringify(request)

  const world: FakeWorld = {
    appOptions: [],
    llm,
    store,
    executed,
    remembered: [],
    appClosed: 0,
    backgroundListeners: new Set(),
    lspListeners: new Set(),
    async createApp(options) {
      world.appOptions.push(options)
      const failure = createErrors.shift()
      if (failure !== undefined) throw failure
      const config = structuredClone(DEFAULT_CONFIG)
      spec.config?.(config)
      Object.assign(config.provider, options.overrides?.provider)
      Object.assign(config.permissions, options.overrides?.permissions)
      Object.assign(config.sandbox, options.overrides?.sandbox)
      const permissions: PermissionEngine = {
        evaluate(request): PermissionVerdict {
          const decision = answers.get(key(request)) ?? decide(request)
          return { decision, reason: `test policy says ${decision}` }
        },
        async remember(request, decision, scope) {
          world.remembered.push({ request, decision, scope })
          answers.set(key(request), decision)
        },
      }
      const tools = new ToolRegistry([
        defineTool<{ path: string; content: string }>({
          spec: { name: 'write', description: 'Writes a file.', parameters: { type: 'object' } },
          parse: (raw) => ({
            path: requireString(asObject(raw), 'path'),
            content: requireString(asObject(raw), 'content'),
          }),
          permissions: (args) => [{ kind: 'write', tool: 'write', path: args.path }],
          execute: async (args) => {
            executed.push(`write ${args.path}`)
            return { content: 'written' }
          },
        }),
        createAskUserTool({
          ...(options.questioner !== undefined ? { questioner: options.questioner } : {}),
          ...(options.noQuestionerReason !== undefined
            ? { unavailable: options.noQuestionerReason }
            : {}),
        }),
      ])
      const model = {
        id: llm.id,
        model: config.provider.model,
        contextWindow: llm.contextWindow,
        chat: llm.chat.bind(llm),
      }
      const paths = resolvePaths({
        cwd: options.cwd,
        env: { WANLI_HOME: spec.home ?? '/nonexistent/wanli-home' },
      })
      return {
        config,
        paths,
        memory: createMemoryStore({ home: paths.home, projectStateDir: paths.projectStateDir }),
        worktrees: {
          list: async () => ({ dir: join(paths.home, 'worktrees'), worktrees: [], branches: [] }),
          prune: async () => ({ removed: [], kept: [], problems: [] }),
        },
        warnings: spec.warnings ?? [],
        llm: model,
        tools,
        sessions: store,
        skills: async () => (spec.skills ?? []).map(({ body: _body, ...skill }) => skill),
        async expandSkill(name, args) {
          const found = (spec.skills ?? []).find((skill) => skill.name === name)
          if (found === undefined) {
            throw new HarnessError('skill_not_found', `No skill named "${name}" can be run.`)
          }
          const { body, ...skill } = found
          const typed = args === '' ? `/${name}` : `/${name} ${args}`
          return {
            skill,
            input: `${typed}\n\n[Skill "${name}" run by the user as a command. Its instructions, from ${skill.path} (${skill.scope} skill), follow.]\n\n${body.split('$ARGUMENTS').join(args)}`,
          }
        },
        async newSession() {
          const session = await store.create({ cwd: options.cwd })
          await session.append({ type: 'message', message: { role: 'system', content: 'system' } })
          return session
        },
        run: (session, input, runOptions) =>
          runTurn(
            {
              llm: model,
              tools,
              permissions,
              approver: options.approver,
              context: noContext,
              compactor: noCompaction,
              limits: config.limits,
            },
            session,
            input,
            runOptions,
          ),
        compact: async (session, signal) => (await spec.compact?.(session, signal)) ?? false,
        async sandboxStatus() {
          if (spec.sandbox instanceof Error) throw spec.sandbox
          return spec.sandbox ?? { active: true, backend: 'bubblewrap' }
        },
        undo: async (session) => spec.undo?.(session),
        lspStatus: () => spec.lsp ?? [],
        async restartLsp(server) {
          if (spec.restartLsp !== undefined) spec.lsp = spec.restartLsp(server)
          for (const listener of world.lspListeners) listener()
          return spec.lsp ?? []
        },
        onLspChange(listener) {
          world.lspListeners.add(listener)
          return () => world.lspListeners.delete(listener)
        },
        mcpStatus: () => spec.mcp ?? [],
        async reconnectMcp(server) {
          if (spec.reconnectMcp !== undefined) spec.mcp = spec.reconnectMcp(server)
          return spec.mcp ?? []
        },
        background: () => spec.background ?? [],
        async stopBackground(id) {
          const found = spec.background?.find((each) => each.id === id && each.state === 'running')
          if (found === undefined) return false
          found.state = 'stopped'
          found.stoppedBy = 'user'
          for (const listener of world.backgroundListeners) listener()
          return true
        },
        onBackgroundChange(listener) {
          world.backgroundListeners.add(listener)
          return () => world.backgroundListeners.delete(listener)
        },
        async close() {
          world.appClosed += 1
          if (spec.closeError !== undefined) throw spec.closeError
        },
      }
    },
  }
  return world
}

export type Line = Record<string, unknown>

export interface Harness {
  /** Every line the server wrote to stdout, parsed, in order. */
  readonly lines: Line[]
  /** Raw stdout text. */
  stdout(): string
  stderr(): string
  /** Writes raw text to the server's stdin. */
  raw(text: string): void
  send(line: unknown): void
  /** Sends a request and resolves with its result; rejects with the protocol error. */
  request(method: string, params?: unknown): Promise<unknown>
  /** Like `request`, but resolves with the error instead of rejecting. */
  failure(method: string, params?: unknown): Promise<ProtocolError>
  /** Resolves with the first line, already written or still to come, that matches. */
  waitFor(match: (line: Line) => boolean): Promise<Line>
  /** initialize, then session/open with a new session. */
  start(capabilities?: ClientCapabilities): Promise<void>
  /** Ends stdin. */
  disconnect(): void
  signal(signal: ServeSignal): void
  /** The exit code `serve` resolves with. */
  readonly exit: Promise<number>
}

export const CWD = resolve('/workspace/project')

export function startServer(world: FakeWorld, argv: string[] = [], cwd = CWD): Harness {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const lines: Line[] = []
  let out = ''
  let err = ''
  let buffered = ''
  let nextId = 1
  let signalHandler: ((signal: ServeSignal) => void) | undefined
  const waiters: Array<{ match: (line: Line) => boolean; resolve: (line: Line) => void }> = []

  stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')))
  stdout.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8')
    out += text
    buffered += text
    for (;;) {
      const newline = buffered.indexOf('\n')
      if (newline === -1) break
      const line = JSON.parse(buffered.slice(0, newline)) as Line
      buffered = buffered.slice(newline + 1)
      lines.push(line)
      for (const waiter of [...waiters]) {
        if (!waiter.match(line)) continue
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.resolve(line)
      }
    }
  })

  const exit = serve(argv, {
    stdin,
    stdout,
    stderr,
    env: {},
    cwd,
    createApp: world.createApp,
    onSignal(handler) {
      signalHandler = handler
      return () => (signalHandler = undefined)
    },
  })

  const harness: Harness = {
    lines,
    exit,
    stdout: () => out,
    stderr: () => err,
    raw: (text) => void stdin.write(text),
    send: (line) => void stdin.write(`${JSON.stringify(line)}\n`),
    waitFor(match) {
      const seen = lines.find(match)
      if (seen !== undefined) return Promise.resolve(seen)
      return new Promise((resolve) => waiters.push({ match, resolve }))
    },
    async request(method, params) {
      const id = nextId
      nextId += 1
      harness.send({ id, method, ...(params !== undefined ? { params } : {}) })
      const response = await harness.waitFor((line) => line.id === id && !('method' in line))
      if ('error' in response) {
        const error = response.error as ProtocolError
        throw new HarnessError(error.code, error.message)
      }
      return response.result
    },
    async failure(method, params) {
      try {
        await harness.request(method, params)
      } catch (error) {
        if (error instanceof HarnessError) return { code: error.code, message: error.message }
        throw error
      }
      throw new Error(`${method} did not fail`)
    },
    async start(capabilities) {
      await harness.request('initialize', {
        protocolVersion: 1,
        client: { name: 'test', version: '0' },
        ...(capabilities !== undefined ? { capabilities } : {}),
      })
      await harness.request('session/open', {})
    },
    disconnect: () => void stdin.end(),
    signal: (signal) => signalHandler?.(signal),
  }
  return harness
}
