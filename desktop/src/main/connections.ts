import { randomUUID } from 'node:crypto'
import type { PermissionMode } from '../../../src/core/config.ts'
import type {
  ClientMethods,
  PROTOCOL_VERSION,
  ServerInfo,
  ServerMethods,
  SessionSummary,
} from '../../../src/core/protocol.ts'
import type { SessionEvent } from '../../../src/core/types.ts'
import type {
  Connection,
  ConnectionMessage,
  Project,
  SandboxEngine,
  Settings,
} from '../shared/api.ts'
import { DesktopError } from './errors.ts'
import { EnvironmentProblem } from './launcher.ts'
import type { StartInput, StartedHarness } from './launcher.ts'
import { ProtocolClient, ProtocolRequestError } from './protocol-client.ts'
import {
  checkApprovalAnswer,
  checkBackground,
  checkLsp,
  checkQuestionAnswer,
  checkConnectInput,
  checkMemoryRequest,
  checkId,
  checkRequest,
  checkRequestId,
} from './validate.ts'
import type { RendererMethod } from './validate.ts'

// The protocol module is imported for its types only; this fails to compile when the version moves.
const VERSION: typeof PROTOCOL_VERSION = 1

export interface ConnectionManagerOptions {
  launcher: { start(input: StartInput): Promise<StartedHarness> }
  store: {
    settings(): Settings
    apiKey(): string | undefined
    project(id: string): Project
  }
  /** Receives everything a connection sends unasked, in order. */
  emit(message: ConnectionMessage): void
  clientVersion: string
  timeouts?: Partial<Timeouts>
}

interface Timeouts {
  /** `initialize` and `session/open`: the harness loads config, starts MCP servers, reads the log. */
  startMs: number
  /** Requests that do not wait for a model. */
  controlMs: number
  closeGraceMs: number
}

const DEFAULT_TIMEOUTS: Timeouts = { startMs: 90_000, controlMs: 60_000, closeGraceMs: 3000 }

/** These wait for the model, so only the end of the process bounds them. */
const UNBOUNDED: readonly RendererMethod[] = ['turn/run', 'session/compact']

interface Entry {
  id: string
  projectId: string
  client: ProtocolClient
  /** Ids of `approval/ask` requests that have no answer yet. */
  asks: Set<number>
  /** Ids of `question/ask` requests that have no answer yet. Never mixed with `asks`: an answer to a question approves nothing. */
  questions: Set<number>
  /** Messages kept back until the renderer knows the connection id. */
  held: ConnectionMessage[] | undefined
}

/**
 * The harness processes of the application: one per connection, each behind
 * a protocol client. Everything a renderer passes in is checked here.
 */
export class ConnectionManager {
  readonly #options: ConnectionManagerOptions
  readonly #timeouts: Timeouts
  readonly #entries = new Map<string, Entry>()
  /** Clients of processes that are starting or only listing sessions. */
  readonly #transient = new Set<ProtocolClient>()

  constructor(options: ConnectionManagerOptions) {
    this.#options = options
    this.#timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts }
  }

  async connect(input: unknown): Promise<Connection> {
    const { projectId, sessionId, mode } = checkConnectInput(input)
    const id = randomUUID()
    const entry: Entry = {
      id,
      projectId,
      client: undefined as never,
      asks: new Set(),
      questions: new Set(),
      held: [],
    }
    const { client, info, engine, distro } = await this.#start(projectId, mode, entry)
    entry.client = client
    try {
      const opened = await client.request(
        'session/open',
        sessionId === undefined ? {} : { id: sessionId },
        this.#timeouts.startMs,
      )
      const { session, events } = checkOpened(opened)
      if (client.ended) throw new DesktopError('closed', 'Wanli 进程在打开会话时退出了。')
      this.#entries.set(id, entry)
      this.#transient.delete(client)
      // After the reply carrying the id has been queued for the renderer.
      setImmediate(() => this.#release(entry))
      return {
        id,
        projectId,
        ...(engine === undefined ? {} : { engine }),
        ...(distro === undefined ? {} : { distro }),
        info,
        session,
        events,
      }
    } catch (error) {
      await this.#discard(client)
      throw displayable(error)
    }
  }

  async request(connectionId: unknown, method: unknown, params: unknown): Promise<unknown> {
    const entry = this.#entry(connectionId)
    const checked = checkRequest(method, params)
    const timeout = UNBOUNDED.includes(checked.method) ? 0 : this.#timeouts.controlMs
    try {
      return await entry.client.request(checked.method, checked.params, timeout)
    } catch (error) {
      throw displayable(error)
    }
  }

  answer(connectionId: unknown, requestId: unknown, result: unknown): void {
    const entry = this.#entry(connectionId)
    const id = checkRequestId(requestId)
    const answer = checkApprovalAnswer(result)
    // Also refuses a second answer and one for a request the server cancelled.
    if (!entry.asks.delete(id)) {
      throw new DesktopError('unknown_request', '这个批准请求已经处理过或已被取消。')
    }
    entry.client.respond(id, answer)
  }

  answerQuestion(connectionId: unknown, requestId: unknown, result: unknown): void {
    const entry = this.#entry(connectionId)
    const id = checkRequestId(requestId)
    const answer = checkQuestionAnswer(result)
    if (!entry.questions.delete(id)) {
      throw new DesktopError('unknown_request', '这个问题已经回答过或已被取消。')
    }
    entry.client.respond(id, answer)
  }

  async disconnect(connectionId: unknown): Promise<void> {
    const id = checkId(connectionId, 'connection id')
    const entry = this.#entries.get(id)
    if (entry === undefined) return
    await this.#close(entry)
  }

  /** Ends the connections of a project that is being removed. */
  async disconnectProject(projectId: string): Promise<void> {
    const entries = [...this.#entries.values()].filter((entry) => entry.projectId === projectId)
    await Promise.all(entries.map((entry) => this.#close(entry)))
  }

  async listSessions(projectId: unknown): Promise<SessionSummary[]> {
    const { client } = await this.#start(checkId(projectId, 'project id'), undefined, undefined)
    try {
      const result = await client.request('session/list', {}, this.#timeouts.controlMs)
      const sessions = (result as { sessions?: unknown } | null)?.sessions
      if (!Array.isArray(sessions)) {
        throw new DesktopError('invalid_message', 'Wanli 进程返回的会话列表格式不对。')
      }
      return sessions as SessionSummary[]
    } catch (error) {
      throw displayable(error)
    } finally {
      await this.#discard(client)
    }
  }

  /**
   * One memory request of the user, answered by a process started for it in
   * the project: it opens no session, so it neither needs nor disturbs a
   * connection, and the files are only ever touched by the kernel.
   */
  async memory(projectId: unknown, method: unknown, params: unknown): Promise<unknown> {
    const id = checkId(projectId, 'project id')
    const checked = checkMemoryRequest(method, params)
    const { client } = await this.#start(id, undefined, undefined)
    try {
      const result = await client.request(checked.method, checked.params, this.#timeouts.controlMs)
      if (!isRecord(result)) {
        throw new DesktopError('invalid_message', 'Wanli 进程返回的记忆内容格式不对。')
      }
      return result
    } catch (error) {
      throw displayable(error)
    } finally {
      await this.#discard(client)
    }
  }

  /** Ends every process cleanly; resolves when all are gone. */
  async closeAll(): Promise<void> {
    await Promise.all([
      ...[...this.#entries.values()].map((entry) => this.#close(entry)),
      ...[...this.#transient].map((client) => client.close()),
    ])
  }

  /** Kills what is left, synchronously. */
  killAll(): void {
    for (const entry of this.#entries.values()) entry.client.killNow()
    for (const client of this.#transient) client.killNow()
  }

  get size(): number {
    return this.#entries.size
  }

  async #close(entry: Entry): Promise<void> {
    if (!entry.client.ended) {
      // The server also aborts on end of input; this lets it finish the turn's bookkeeping first.
      entry.client.request('turn/abort', {}, this.#timeouts.closeGraceMs).catch(() => {})
    }
    await entry.client.close()
  }

  async #discard(client: ProtocolClient): Promise<void> {
    await client.close()
    this.#transient.delete(client)
  }

  /** Starts a process for the project and initializes it. `entry` receives what it sends unasked. */
  async #start(
    projectId: string,
    mode: PermissionMode | undefined,
    entry: Entry | undefined,
  ): Promise<{
    client: ProtocolClient
    info: ServerInfo
    engine: SandboxEngine | undefined
    distro: string | undefined
  }> {
    const { store, launcher } = this.#options
    const project = store.project(projectId)
    const settings = store.settings()
    const apiKey = store.apiKey()
    let started: StartedHarness
    try {
      started = await launcher.start({
        projectPath: project.path,
        mode: mode ?? settings.permissionMode,
        model: settings.provider.model,
        ...(settings.provider.api === '' ? {} : { api: settings.provider.api }),
        baseUrl: settings.provider.baseUrl,
        apiKey,
        wslDistro: settings.wslDistro,
        engine: settings.sandboxEngine,
      })
    } catch (error) {
      if (error instanceof EnvironmentProblem && error.fix !== undefined) {
        throw new DesktopError(error.code, `${error.message}\n${error.fix}`)
      }
      throw displayable(error)
    }

    const client = new ProtocolClient(
      started.process,
      {
        onNotification: (method, params) => {
          if (entry !== undefined) this.#onNotification(entry, method, params)
        },
        onRequest: (id, method, params) => {
          if (entry !== undefined && method === 'question/ask' && isQuestion(params)) {
            entry.questions.add(id)
            this.#emit(entry, {
              kind: 'request',
              connectionId: entry.id,
              requestId: id,
              method: 'question/ask',
              params,
            })
            return
          }
          if (entry === undefined || method !== 'approval/ask' || !isAsk(params)) {
            client.respondError(id, 'unknown_method', `The interface does not handle "${method}".`)
            return
          }
          entry.asks.add(id)
          this.#emit(entry, {
            kind: 'request',
            connectionId: entry.id,
            requestId: id,
            method: 'approval/ask',
            params,
          })
        },
        onClose: (error) => {
          this.#transient.delete(client)
          if (entry === undefined || !this.#entries.delete(entry.id)) return
          entry.asks.clear()
          entry.questions.clear()
          this.#emit(entry, {
            kind: 'closed',
            connectionId: entry.id,
            ...(error === undefined ? {} : { error }),
          })
        },
      },
      {
        closeGraceMs: this.#timeouts.closeGraceMs,
        decode: started.decode,
        redact: (text) =>
          apiKey === undefined || apiKey === '' ? text : text.replaceAll(apiKey, '***'),
      },
    )
    this.#transient.add(client)

    try {
      const info = await client.request(
        'initialize',
        {
          protocolVersion: VERSION,
          client: { name: 'wanli-desktop', version: this.#options.clientVersion },
          capabilities: { questions: true },
        } satisfies ClientMethods['initialize']['params'],
        this.#timeouts.startMs,
      )
      if (!isRecord(info) || info.protocolVersion !== VERSION) {
        throw new DesktopError('not_initialized', '内核的协议版本和桌面端不一致，请更新 Wanli。')
      }
      // A list this interface cannot show is shown as none; the commands themselves are unaffected.
      const background = checkBackground(info.background) ?? []
      return {
        client,
        info: { ...(info as unknown as ServerInfo), background, lsp: checkLsp(info.lsp) ?? [] },
        engine: started.engine,
        distro: started.distro,
      }
    } catch (error) {
      await this.#discard(client)
      throw displayable(error)
    }
  }

  #onNotification(entry: Entry, method: string, params: unknown): void {
    if (!isRecord(params)) return
    const connectionId = entry.id
    switch (method) {
      case 'turn/event':
        if (!isRecord(params.event)) return
        return this.#emit(entry, {
          kind: 'notification',
          connectionId,
          method,
          params: params as never,
        })
      case 'session/appended':
        if (!Array.isArray(params.events)) return
        return this.#emit(entry, {
          kind: 'notification',
          connectionId,
          method,
          params: params as never,
        })
      case 'approval/cancelled':
        if (typeof params.id !== 'number') return
        entry.asks.delete(params.id)
        return this.#emit(entry, {
          kind: 'notification',
          connectionId,
          method,
          params: { id: params.id },
        })
      case 'background/changed': {
        const background = checkBackground(params.background)
        if (background === undefined) return
        return this.#emit(entry, {
          kind: 'notification',
          connectionId,
          method,
          params: { background },
        })
      }
      case 'lsp/changed': {
        const lsp = checkLsp(params.lsp)
        if (lsp === undefined) return
        return this.#emit(entry, { kind: 'notification', connectionId, method, params: { lsp } })
      }
      case 'question/cancelled':
        if (typeof params.id !== 'number') return
        entry.questions.delete(params.id)
        return this.#emit(entry, {
          kind: 'notification',
          connectionId,
          method,
          params: { id: params.id },
        })
      default:
      // A notification of a newer protocol: nothing the renderer could do with it.
    }
  }

  #emit(entry: Entry, message: ConnectionMessage): void {
    if (entry.held !== undefined) entry.held.push(message)
    else this.#options.emit(message)
  }

  #release(entry: Entry): void {
    const held = entry.held ?? []
    entry.held = undefined
    for (const message of held) this.#options.emit(message)
  }

  #entry(connectionId: unknown): Entry {
    const entry = this.#entries.get(checkId(connectionId, 'connection id'))
    if (entry === undefined) throw new DesktopError('closed', '连接不存在或已经关闭。')
    return entry
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isQuestion(params: unknown): params is ServerMethods['question/ask']['params'] {
  return (
    isRecord(params) &&
    typeof params.question === 'string' &&
    (params.options === undefined ||
      (Array.isArray(params.options) &&
        params.options.every((each) => typeof each === 'string'))) &&
    (params.toolCallId === undefined || typeof params.toolCallId === 'string')
  )
}

function isAsk(params: unknown): params is ServerMethods['approval/ask']['params'] {
  return (
    isRecord(params) &&
    isRecord(params.request) &&
    isRecord(params.verdict) &&
    (params.origin === undefined ||
      (isRecord(params.origin) && typeof params.origin.toolCallId === 'string'))
  )
}

function checkOpened(value: unknown): { session: SessionSummary; events: SessionEvent[] } {
  if (
    isRecord(value) &&
    isRecord(value.session) &&
    isRecord(value.session.meta) &&
    typeof value.session.meta.id === 'string' &&
    Array.isArray(value.events)
  ) {
    return value as unknown as { session: SessionSummary; events: SessionEvent[] }
  }
  throw new DesktopError('invalid_message', 'Wanli 进程打开会话时返回的内容格式不对。')
}

/** Errors leave the main process as messages; make each one say something a person can act on. */
function displayable(error: unknown): Error {
  if (error instanceof ProtocolRequestError) {
    if (error.code === 'unknown_method') {
      return new DesktopError(error.code, '内核的版本太旧，不支持这个功能，请更新 Wanli。')
    }
    if (error.code === 'memory_conflict') {
      return new DesktopError(
        error.code,
        '这个文件在你编辑期间被改动或删除了（可能是模型或另一个窗口）。没有保存，请重新载入后再改。',
      )
    }
    if (error.code === 'session_locked') {
      return new DesktopError(
        error.code,
        `这个会话正由另一个进程写入（可能是另一个窗口或命令行里的 wanli），等它结束后再打开。\n${error.message}`,
      )
    }
    return error
  }
  if (error instanceof DesktopError) return error
  return new DesktopError('internal', error instanceof Error ? error.message : String(error))
}
