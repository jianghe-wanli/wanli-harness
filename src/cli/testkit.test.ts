import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, expect, it } from 'vitest'
import type { App, AppOptions } from '../app.ts'
import { DEFAULT_CONFIG, resolvePaths, type Config } from '../core/config.ts'
import { HarnessError } from '../core/errors.ts'
import { runTurn } from '../core/loop.ts'
import { ToolRegistry, asObject, defineTool, requireString } from '../core/tool.ts'
import type {
  ChatRequest,
  Decision,
  PermissionEngine,
  PermissionRequest,
  PermissionVerdict,
  RememberScope,
  Session,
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
import { main, type CliIO } from './index.ts'

/** Test kit for the CLI: a fake `App` over the real loop, and in-memory streams. */

export function call(id: string, name: string, args: unknown): ToolCall {
  return { id, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) }
}

/** A model step that never answers until the turn is aborted. */
export const hang: ScriptedStep = (request: ChatRequest) =>
  new Promise<ScriptedStep>((_resolve, reject) => {
    const abort = (): void => reject(new Error('request aborted'))
    if (request.signal?.aborted) abort()
    else request.signal?.addEventListener('abort', abort, { once: true })
  })

class MemoryStore implements SessionStore {
  readonly sessions: MemorySession[] = []

  async create(input: { cwd: string; parentId?: string }): Promise<Session> {
    const index = this.sessions.length + 1
    const session = new MemorySession({
      id: `session-${index}`,
      cwd: input.cwd,
      createdAt: new Date(index * 1000).toISOString(),
    })
    this.sessions.push(session)
    return session
  }

  async open(id: string): Promise<Session> {
    const session = this.sessions.find((candidate) => candidate.meta.id === id)
    if (session === undefined) {
      throw new HarnessError('session_not_found', `No session with id "${id}".`)
    }
    return session
  }

  async list(cwd?: string): Promise<SessionMeta[]> {
    return this.sessions
      .map((session) => session.meta)
      .filter((meta) => cwd === undefined || meta.cwd === cwd)
      .reverse()
  }

  async fork(): Promise<Session> {
    throw new Error('fork is not used by the CLI')
  }
}

function requestKey(request: PermissionRequest): string {
  if (request.kind === 'exec') return `exec:${request.command}`
  return 'path' in request ? `${request.kind}:${request.path}` : `mcp:${request.tool}`
}

/** Applies a fixed policy, except for requests the user asked to remember. */
class RememberingPermissions implements PermissionEngine {
  readonly remembered: Array<{ request: PermissionRequest; decision: string; scope: string }> = []
  readonly #answers = new Map<string, 'allow' | 'deny'>()
  readonly #decide: (request: PermissionRequest) => Decision

  constructor(decide: (request: PermissionRequest) => Decision) {
    this.#decide = decide
  }

  evaluate(request: PermissionRequest): PermissionVerdict {
    const decision = this.#answers.get(requestKey(request)) ?? this.#decide(request)
    return { decision, reason: `test policy says ${decision}` }
  }

  async remember(
    request: PermissionRequest,
    decision: 'allow' | 'deny',
    scope: RememberScope,
  ): Promise<void> {
    this.remembered.push({ request, decision, scope })
    this.#answers.set(requestKey(request), decision)
  }
}

export interface FakeAppSpec {
  steps?: ScriptedStep[]
  /** Policy per request; defaults to allow. */
  decide?: (request: PermissionRequest) => Decision
  sandbox?: { active: boolean; backend: string; reason?: string } | Error
  warnings?: string[]
  /** What `/compact` reports. */
  compacts?: boolean
  /** Makes `createApp` itself fail. */
  createError?: Error
  /** Applied on top of the defaults before CLI overrides. */
  config?: (config: Config) => void
}

export interface FakeApp extends App {
  readonly options: AppOptions
  readonly permissions: RememberingPermissions
}

export interface FakeWorld {
  createApp(options: AppOptions): Promise<App>
  /** Every App the CLI created, in order. */
  readonly apps: FakeApp[]
  readonly llm: ScriptedLLM
  readonly store: MemoryStore
  /** Commands and writes that actually executed. */
  readonly executed: string[]
  readonly compactCalls: Session[]
}

export function fakeWorld(spec: FakeAppSpec = {}): FakeWorld {
  const llm = new ScriptedLLM(spec.steps ?? [])
  const store = new MemoryStore()
  const executed: string[] = []
  const apps: FakeApp[] = []
  const compactCalls: Session[] = []

  const tools = [
    defineTool<{ path: string }>({
      spec: { name: 'read', description: 'Reads a file.', parameters: { type: 'object' } },
      parse: (raw) => ({ path: requireString(asObject(raw), 'path') }),
      permissions: (args) => [{ kind: 'read', tool: 'read', path: args.path }],
      execute: async (args) => ({ content: `contents of ${args.path}` }),
    }),
    defineTool<{ path: string; content: string }>({
      spec: { name: 'write', description: 'Writes a file.', parameters: { type: 'object' } },
      parse: (raw) => ({
        path: requireString(asObject(raw), 'path'),
        content: requireString(asObject(raw), 'content'),
      }),
      permissions: (args) => [
        {
          kind: 'write',
          tool: 'write',
          path: args.path,
          preview: `--- ${args.path}\n+++ ${args.path}\n@@ -1 +1 @@\n-old line\n+${args.content}`,
        },
      ],
      execute: async (args) => {
        executed.push(`write ${args.path}`)
        return { content: 'written' }
      },
    }),
    defineTool<{ command: string }>({
      spec: { name: 'bash', description: 'Runs a command.', parameters: { type: 'object' } },
      parse: (raw) => ({ command: requireString(asObject(raw), 'command') }),
      permissions: (args, ctx) => [
        { kind: 'exec', tool: 'bash', command: args.command, cwd: ctx.cwd },
      ],
      execute: async (args) => {
        executed.push(args.command)
        return args.command.startsWith('false')
          ? { content: 'exit code 1\nboom', isError: true }
          : { content: 'ok' }
      },
    }),
  ]

  const createApp = async (options: AppOptions): Promise<App> => {
    if (spec.createError !== undefined) throw spec.createError
    const config = structuredClone(DEFAULT_CONFIG)
    spec.config?.(config)
    Object.assign(config.provider, options.overrides?.provider)
    Object.assign(config.permissions, options.overrides?.permissions)
    Object.assign(config.sandbox, options.overrides?.sandbox)
    const permissions = new RememberingPermissions(spec.decide ?? (() => 'allow'))
    const registry = new ToolRegistry(tools)
    const model = {
      id: llm.id,
      model: config.provider.model,
      contextWindow: llm.contextWindow,
      chat: llm.chat.bind(llm),
    }
    const app: FakeApp = {
      options,
      permissions,
      config,
      paths: resolvePaths({ cwd: options.cwd, env: { WANLI_HOME: join(options.cwd, '.home') } }),
      warnings: spec.warnings ?? [],
      llm: model,
      tools: registry,
      sessions: store,
      async newSession() {
        const session = await store.create({ cwd: options.cwd })
        await session.append({ type: 'message', message: { role: 'system', content: 'system' } })
        return session
      },
      run: (session, input, runOptions) =>
        runTurn(
          {
            llm: model,
            tools: registry,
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
      async compact(session) {
        compactCalls.push(session)
        if (spec.compacts !== true) return false
        await session.append({
          type: 'compaction',
          summary: 'earlier',
          firstKeptSeq: 1,
          tokensBefore: 10,
        })
        return true
      },
      async sandboxStatus() {
        if (spec.sandbox instanceof Error) throw spec.sandbox
        return spec.sandbox ?? { active: true, backend: 'bubblewrap' }
      },
      undo: async () => undefined,
      mcpStatus: () => [],
      close: async () => {},
    }
    apps.push(app)
    return app
  }

  return { createApp, apps, llm, store, executed, compactCalls }
}

class Capture extends Writable {
  text = ''
  isTTY?: boolean

  override _write(chunk: Buffer, _encoding: string, done: () => void): void {
    this.text += chunk.toString('utf8')
    done()
  }
}

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wanli-cli-'))
  tempDirs.push(dir)
  return dir
}

export async function waitFor(condition: () => boolean, what = 'condition'): Promise<void> {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

export interface Cli {
  readonly world: FakeWorld
  readonly cwd: string
  readonly stdin: PassThrough & { isTTY?: boolean }
  out(): string
  err(): string
  /** Starts `main`; the promise resolves with the exit code. */
  start(argv?: string[]): Promise<number>
  /** Runs `main` with the given stdin text, then end of input. */
  run(argv?: string[], input?: string): Promise<number>
  /** Delivers one interrupt (Ctrl-C / SIGINT). */
  interrupt(): void
  type(text: string): void
  waitForOut(text: string, occurrences?: number): Promise<void>
  /** Number of live interrupt subscriptions. */
  subscriptions(): number
}

export function cli(
  spec: FakeAppSpec = {},
  io: { tty?: boolean; env?: Record<string, string | undefined> } = {},
): Cli {
  const world = fakeWorld(spec)
  const cwd = tempDir()
  const stdin: PassThrough & { isTTY?: boolean } = new PassThrough()
  const stdout = new Capture()
  const stderr = new Capture()
  if (io.tty === true) {
    stdin.isTTY = true
    stdout.isTTY = true
    stderr.isTTY = true
  }
  const handlers = new Set<() => void>()
  const cliIO: CliIO = {
    stdin,
    stdout,
    stderr,
    cwd,
    env: io.env ?? {},
    createApp: world.createApp,
    onInterrupt: (handler) => {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
  }
  const count = (text: string): number => stdout.text.split(text).length - 1
  return {
    world,
    cwd,
    stdin,
    out: () => stdout.text,
    err: () => stderr.text,
    start: (argv = []) => main(argv, cliIO),
    run(argv = [], input = '') {
      stdin.end(input)
      return main(argv, cliIO)
    },
    interrupt: () => {
      for (const handler of [...handlers]) handler()
    },
    type: (text) => void stdin.write(text),
    waitForOut: (text, occurrences = 1) =>
      waitFor(() => count(text) >= occurrences, `"${text}" ×${occurrences} on stdout`),
    subscriptions: () => handlers.size,
  }
}

it('test kit: the fake app runs a scripted turn through the real loop', async () => {
  const world = fakeWorld({ steps: [{ text: 'hi' }] })
  const app = await world.createApp({
    cwd: tempDir(),
    approver: { ask: async () => ({ decision: 'deny' }) },
  })
  const result = await app.run(await app.newSession(), 'hello')
  expect(result).toMatchObject({ reason: 'done', text: 'hi' })
})
