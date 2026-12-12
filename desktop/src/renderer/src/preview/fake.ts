import type {
  Connection,
  ConnectionMessage,
  DesktopApi,
  EnvironmentStatus,
  MemoryMethod,
  NativeSandboxState,
  PricingState,
  SandboxEngine,
  Project,
  Settings,
} from '../../../shared/api.ts'
import type { PermissionMode, PricingConfig } from '../../../../../src/core/config.ts'
import type {
  ClientMethods,
  MemoryScopeInfo,
  MemoryScopeName,
  ServerInfo,
  SessionSummary,
  SkillCommand,
} from '../../../../../src/core/protocol.ts'
import type {
  AgentEvent,
  ApprovalAnswer,
  BackgroundCommandStatus,
  PermissionRequest,
  Question,
  PermissionVerdict,
  SessionEvent,
  SessionEventBody,
  ToolCall,
  TurnEndReason,
  TurnResult,
  Usage,
} from '../../../../../src/core/types.ts'

type QuestionReply = { answer: string } | { declined: true }

/** One step of a scripted turn. */
export type Step =
  | { do: 'think'; text: string }
  | { do: 'say'; text: string; usage: Usage; calls?: ToolCall[]; ms?: number }
  | {
      do: 'tool'
      call: ToolCall
      result: string
      isError?: boolean
      ms: number
      /** What the call needs permission for; absent for reads inside the project. */
      needs?: PermissionRequest
      /** An `ask_user` call: the question put to the user; `result` is unused. */
      asks?: Question
      /** Events of a subagent run inside the call, and what each of its steps spent. */
      nested?: AgentEvent[]
      spent?: Usage[]
    }

export interface FakeSession {
  id: string
  projectId: string
  title: string
  createdAt: string
  events: SessionEvent[]
  parentId?: string
}

export interface FakeOptions {
  now(): number
  environment?: EnvironmentStatus
  /** The native Windows sandbox: whether its notice is acknowledged, or why it is unavailable. */
  native?: { acknowledged?: boolean; unavailable?: string }
  /** Why the native sandbox does not start although it is chosen and acknowledged. */
  nativeFailure?: string
  settings?: Partial<Settings>
  projects: Project[]
  sessions: FakeSession[]
  /** The turn a `turn/run` plays. */
  script(input: string, session: FakeSession): Step[]
  /** Told how long a step is meant to take, so a frozen clock can move. */
  elapse?(ms: number): void
  /** Milliseconds between streamed chunks; 0 plays a turn without waiting. */
  pace?: number
  /** The sandbox's network state, on top of the default (no network). */
  sandbox?: Partial<ServerInfo['sandbox']>
  /** Skills that can be run as commands; `body` is what `skill/expand` puts after the header. */
  skills?: (SkillCommand & { body: string; unreadable?: string })[]
  /** Memory files to start with. */
  memory?: FakeMemoryFile[]
  /** The prices of the user configuration to start with. */
  pricing?: PricingConfig
  /** Makes saving prices fail with this message. */
  pricingFails?: string
  /** The WSL distribution the prices are said to belong to; connections of this fake name none. */
  pricingDistro?: string
  /** Makes every memory request fail, as a kernel without them does. */
  memoryFailure?: string
}

export interface FakeMemoryFile {
  scope: MemoryScopeName
  /** Needed for the project scope. */
  projectId?: string
  topic?: string
  content: string
}

export interface FakeControl {
  /** Ends a connection the way a crashed process does. */
  crash(connectionId: string, error?: string): void
  connections(): string[]
  setPace(ms: number): void
  /** Everything the interface asked for, for tests. */
  calls: { method: string; params: unknown }[]
  /** Changes a memory file the way the model or another window does, behind the interface's back. */
  /** A background command the model started in the session of a connection. */
  startBackground(connectionId: string, command: string): string
  writeMemory(file: FakeMemoryFile): void
  memoryFile(file: Omit<FakeMemoryFile, 'content'>): string | undefined
}

interface Conn {
  id: string
  session: FakeSession
  mode: PermissionMode
  abort?: () => void
  running: boolean
  asks: Map<number, (answer: ApprovalAnswer) => void>
  questions: Map<number, (answer: QuestionReply) => void>
  /** Events not yet sent as `session/appended`. */
  unsent: SessionEvent[]
  engine: SandboxEngine
  /** The failed MCP server was reconnected. */
  mcpBack?: boolean
  /** The failed language server was started again. */
  lspBack?: boolean
  background: BackgroundCommandStatus[]
}

/** The kernel's notice as `wanli native-sandbox notice` prints it. */
export const NATIVE_NOTICE = `Native Windows sandbox (Microsoft MXC process container)

By default wanli confines commands on Windows with bubblewrap inside WSL2. The native
sandbox runs them as PowerShell commands in a Microsoft MXC process container instead, so
Windows toolchains work. It is weaker than the WSL2 sandbox in these ways:

  - A program in the sandbox can capture the screen: it sees whatever is on your display,
    including other windows.
  - A program in the sandbox can clear the clipboard (it cannot read or set it).
  - A program in the sandbox can find out whether a window with a given title is open.
  - Microsoft MXC sends required diagnostic data to Microsoft for every command it runs.
    wanli cannot turn this off.

Files, network and environment are confined as in WSL2: writes stay in the project, the
network is off, credentials in your home directory and the API key are out of reach.`

const MCP_TOOLS =
  'echo add longRunningOperation printEnv sampleLLM getTinyImage annotatedMessage getResourceReference startElicitation getResourceLinks structuredContent zip listRoots'.split(
    ' ',
  )

export function appendEvent(
  session: FakeSession,
  body: SessionEventBody,
  ts: string,
): SessionEvent {
  const event: SessionEvent = { ...body, seq: (session.events.at(-1)?.seq ?? 0) + 1, ts }
  session.events.push(event)
  return event
}

/** A `DesktopApi` that lives in the page: sessions in memory, turns played from scripts. */
export function createFake(options: FakeOptions): { api: DesktopApi; control: FakeControl } {
  let settings: Settings = {
    theme: 'dark',
    provider: { api: '', baseUrl: 'https://api.example.com/v1', model: 'gemini-3.8-flash' },
    hasApiKey: true,
    savedApiKeys: [''],
    permissionMode: 'default',
    sandboxEngine: 'wsl2',
    ...options.settings,
  }
  let projects = [...options.projects]
  const sessions = options.sessions
  const listeners = new Set<(message: ConnectionMessage) => void>()
  const conns = new Map<string, Conn>()
  const remembered = new Map<string, Set<string>>()
  const calls: FakeControl['calls'] = []
  let pace = options.pace ?? 18
  let counter = 0
  let requestId = 0

  const iso = (): string => new Date(options.now()).toISOString()
  let acknowledgedAt = options.native?.acknowledged ? '2026-11-20T02:14:00.000Z' : undefined
  let pricing: PricingConfig = structuredClone(
    options.pricing ?? {
      inputPerMillion: 0.25,
      cachedInputPerMillion: 0.025,
      outputPerMillion: 2,
      currency: 'USD',
    },
  )
  const pricingState = (): PricingState => {
    const windows = (options.environment?.platform ?? 'win32') === 'win32'
    const native = windows && settings.sandboxEngine === 'native'
    return {
      pricing: structuredClone(pricing),
      file: native ? 'C:\\Users\\me\\.wanli\\config.yaml' : '/home/me/.wanli/config.yaml',
      // Connections of this fake always carry an engine, so the prices do too.
      engine: settings.sandboxEngine,
      ...(options.pricingDistro === undefined ? {} : { distro: options.pricingDistro }),
    }
  }
  const nativeState = (): NativeSandboxState =>
    options.native?.unavailable !== undefined
      ? {
          available: false,
          unavailable: options.native.unavailable,
          acknowledged: false,
          notice: '',
        }
      : {
          available: true,
          acknowledged: acknowledgedAt !== undefined,
          ...(acknowledgedAt !== undefined ? { acknowledgedAt } : {}),
          notice: NATIVE_NOTICE,
        }
  const sandboxOf = (conn: Conn): ServerInfo['sandbox'] => {
    const base = { mode: 'workspace-write' as const, network: false }
    if (conn.engine !== 'native')
      return { ...base, active: true, backend: 'bubblewrap', ...options.sandbox }
    const reason =
      acknowledgedAt === undefined
        ? 'The native Windows sandbox notice has not been acknowledged.'
        : options.nativeFailure
    const native = {
      requested: true,
      acknowledged: acknowledgedAt !== undefined,
      fallback: 'wsl2' as const,
    }
    return reason === undefined
      ? { ...base, active: true, backend: 'mxc', native: { ...native, active: true } }
      : {
          ...base,
          active: false,
          backend: 'none',
          reason,
          native: { ...native, active: false, reason },
        }
  }
  const send = (message: ConnectionMessage): void => {
    for (const listener of listeners) listener(message)
  }
  const sleep = (ms: number): Promise<void> =>
    pace === 0 || ms === 0 ? Promise.resolve() : new Promise((r) => setTimeout(r, ms))
  const summary = (s: FakeSession): SessionSummary => ({
    meta: {
      id: s.id,
      cwd: projects.find((p) => p.id === s.projectId)?.path ?? '',
      createdAt: s.createdAt,
      ...(s.parentId !== undefined ? { parentId: s.parentId } : {}),
    },
    title: s.title,
    updatedAt: s.events.at(-1)?.ts ?? s.createdAt,
  })
  const infoOf = (conn: Conn): ServerInfo => {
    const root = projects.find((p) => p.id === conn.session.projectId)?.path ?? ''
    return {
      protocolVersion: 1,
      version: '0.3.0',
      cwd: root,
      projectRoot: root,
      provider: { id: 'openai', model: settings.provider.model, contextWindow: 128_000 },
      permissionMode: conn.mode,
      sandbox: sandboxOf(conn),
      mcp: [
        { name: 'everything', state: 'connected', tools: MCP_TOOLS },
        conn.mcpBack === true
          ? { name: 'remote', state: 'connected', tools: ['mcp__remote__search'] }
          : {
              name: 'remote',
              state: 'failed',
              tools: [],
              error: 'connect ECONNREFUSED 127.0.0.1:8931',
            },
      ],
      lsp: [
        {
          name: 'typescript',
          state: conn.lspBack === true ? 'ready' : 'failed',
          extensions: ['.ts', '.tsx'],
          sandbox: 'sandboxed',
          ...(conn.lspBack === true
            ? {}
            : { error: 'the server did not start: typescript-language-server: not found' }),
        },
        { name: 'pyright', state: 'idle', extensions: ['.py'], sandbox: 'sandboxed' },
      ],
      background: conn.background,
      pricing: structuredClone(pricing),
      checkpoints: true,
      warnings: [],
    }
  }
  const log = (conn: Conn, body: SessionEventBody): void => {
    conn.unsent.push(appendEvent(conn.session, body, iso()))
  }
  const flush = (conn: Conn): void => {
    if (conn.unsent.length === 0 || !conns.has(conn.id)) return
    send({
      kind: 'notification',
      connectionId: conn.id,
      method: 'session/appended',
      params: { events: conn.unsent },
    })
    conn.unsent = []
  }
  /** One `session/undo`: takes back the latest turn that still has a checkpoint. */
  const undoOnce = (conn: Conn): { files: string[] | null } => {
    const points = conn.session.events.filter((e) => e.type === 'checkpoint' && e.turnStart)
    for (const e of conn.session.events) {
      if (e.type === 'restore') while ((points.at(-1)?.seq ?? -1) >= e.checkpointSeq) points.pop()
    }
    const target = points.at(-1)
    if (!target) return { files: null }
    const files = new Set<string>()
    for (const e of conn.session.events) {
      if (e.seq > target.seq && e.type === 'message' && e.message.role === 'assistant') {
        for (const c of e.message.toolCalls ?? []) {
          const path = /"path":\s*"([^"]+)"/.exec(c.arguments)?.[1]
          if (path && (c.name === 'edit' || c.name === 'write')) files.add(path)
        }
      }
    }
    log(conn, { type: 'restore', checkpointSeq: target.seq, files: [...files] })
    log(conn, {
      type: 'message',
      message: {
        role: 'user',
        content:
          'The user undid the file changes of your last turn: what it changed in the files was taken back. Changes made to the same files since then were kept.',
      },
    })
    flush(conn)
    return { files: [...files] }
  }
  const backgroundChanged = (conn: Conn): void => {
    if (!conns.has(conn.id)) return
    send({
      kind: 'notification',
      connectionId: conn.id,
      method: 'background/changed',
      params: { background: conn.background },
    })
  }
  const emit = (conn: Conn, event: AgentEvent): void => {
    if (conns.has(conn.id)) {
      send({ kind: 'notification', connectionId: conn.id, method: 'turn/event', params: { event } })
    }
  }
  const scopeKey = (request: PermissionRequest): string =>
    request.kind === 'exec'
      ? `exec:${request.command}`
      : request.kind === 'mcp'
        ? `mcp:${request.server}/${request.name}`
        : request.kind === 'fetch'
          ? `fetch:${request.host}`
          : `${request.kind}:${request.tool}`

  // Long-term memory: what the kernel's store does, without files.
  const BUDGET = { user: { lines: 60, tokens: 1000 }, project: { lines: 100, tokens: 1500 } }
  const memory = new Map<string, { content: string; revision: string }>()
  let revisions = 0
  const memoryKey = (scope: MemoryScopeName, projectId: string, topic?: string): string =>
    `${scope === 'user' ? 'user' : `project:${projectId}`}/${topic ?? ''}`
  const putMemory = (file: FakeMemoryFile): string => {
    const content = file.content.endsWith('\n') ? file.content : `${file.content}\n`
    const revision = `r${++revisions}`
    memory.set(memoryKey(file.scope, file.projectId ?? '', file.topic), { content, revision })
    return revision
  }
  for (const file of options.memory ?? []) putMemory(file)
  const linesOf = (text: string): number => text.replace(/\n$/, '').split('\n').length

  const memoryRequest = (
    projectId: string,
    method: MemoryMethod,
    params: ClientMethods[MemoryMethod]['params'],
  ): unknown => {
    if (options.memoryFailure !== undefined) throw new Error(options.memoryFailure)
    if (method === 'memory/list') {
      const scopes = (['user', 'project'] as const).map((scope): MemoryScopeInfo => {
        const prefix = memoryKey(scope, projectId)
        const index = memory.get(prefix)?.content
        const lines = index === undefined ? 0 : linesOf(index)
        return {
          scope,
          dir:
            scope === 'user'
              ? '/home/me/.wanli/memory'
              : `/home/me/.wanli/projects/${projectId}/memory`,
          index: index !== undefined,
          indexLines: lines,
          indexTokens: Math.ceil((index ?? '').length / 4),
          budget: BUDGET[scope],
          topics: [...memory.entries()]
            .filter(([key]) => key.startsWith(prefix) && key !== prefix)
            .map(([key, file]) => ({
              slug: key.slice(prefix.length),
              description: (file.content.split('\n')[0] ?? '').replace(/^#+\s*/, ''),
              bytes: new TextEncoder().encode(file.content).length,
            }))
            .sort((a, b) => a.slug.localeCompare(b.slug)),
          problems:
            lines > BUDGET[scope].lines
              ? [
                  `MEMORY.md has ${lines} lines; the limit is ${BUDGET[scope].lines}. Only the first ${BUDGET[scope].lines} are loaded.`,
                ]
              : [],
        }
      })
      return { scopes }
    }
    const { scope, topic } = params as ClientMethods['memory/read']['params']
    const key = memoryKey(scope, projectId, topic)
    const current = memory.get(key)
    if (method === 'memory/read') {
      return { content: current?.content ?? null, revision: current?.revision ?? null }
    }
    const { ifRevision } = params as ClientMethods['memory/delete']['params']
    if (ifRevision !== undefined && ifRevision !== (current?.revision ?? null)) {
      throw new Error(
        '这个文件在你编辑期间被改动或删除了（可能是模型或另一个窗口）。没有保存，请重新载入后再改。',
      )
    }
    if (method === 'memory/delete') return { deleted: memory.delete(key) }
    const { content } = params as ClientMethods['memory/write']['params']
    if (content.trim() === '')
      throw new Error('Memory content is empty. To remove a file, delete it.')
    if (/sk-[A-Za-z0-9]{16,}/.test(content)) {
      throw new Error(
        'The content looks like it contains a credential (API key); secrets must not be stored in memory. Remove it and try again.',
      )
    }
    if (topic === undefined && linesOf(content) > BUDGET[scope].lines) {
      throw new Error(
        `MEMORY.md would have ${linesOf(content)} lines; the limit is ${BUDGET[scope].lines}. Move details into a topic file and keep one line per topic here.`,
      )
    }
    return { revision: putMemory({ scope, projectId, content, ...(topic ? { topic } : {}) }) }
  }

  const decide = (conn: Conn, request: PermissionRequest): PermissionVerdict => {
    const known =
      remembered.get(conn.session.id)?.has(scopeKey(request)) ||
      remembered.get(`project:${conn.session.projectId}`)?.has(scopeKey(request))
    if (conn.mode === 'read-only') {
      return { decision: 'deny', reason: `"read-only" mode refuses every ${request.kind} request` }
    }
    if (request.tool === 'memory' && request.kind === 'write') {
      // As the kernel does: user memory asks every time, whatever was remembered.
      const place = request.path.includes('/projects/') ? 'project' : 'user'
      if (conn.mode === 'yolo') return { decision: 'allow', reason: '"yolo" mode allows this' }
      if (place === 'user' || !known) {
        return {
          decision: 'ask',
          reason: `Changing long-term memory asks in "${conn.mode}" mode: ${place} memory (${request.path})`,
        }
      }
    }
    if (known)
      return { decision: 'allow', reason: 'allowed by a remembered answer', answered: true }
    if (conn.mode === 'yolo') return { decision: 'allow', reason: '"yolo" mode allows this' }
    if (conn.mode === 'accept-edits' && request.kind === 'write') {
      return {
        decision: 'allow',
        reason: 'writes inside the project are allowed in "accept-edits" mode',
      }
    }
    const what =
      request.kind === 'write'
        ? 'writes inside the project'
        : request.kind === 'exec'
          ? 'commands'
          : 'MCP calls'
    return { decision: 'ask', reason: `${what} ask in "${conn.mode}" mode` }
  }

  async function play(conn: Conn, input: string): Promise<TurnResult> {
    let aborted = false
    let wake: (() => void) | undefined
    conn.abort = () => {
      aborted = true
      wake?.()
    }
    conn.running = true
    const total: Usage = { inputTokens: 0, outputTokens: 0 }
    let steps = 0
    let text = ''
    let reason: TurnEndReason = 'done'
    let thought = ''
    log(conn, { type: 'checkpoint', id: `ck-${++counter}`, turnStart: true })
    log(conn, { type: 'message', message: { role: 'user', content: input } })
    if (!conn.session.title) conn.session.title = (input.split('\n')[0] ?? '').slice(0, 80)
    flush(conn)
    const pause = async (ms: number): Promise<void> => {
      if (aborted || pace === 0) return
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
    for (const step of options.script(input, conn.session)) {
      if (aborted) break
      if (step.do === 'think') {
        thought += step.text
        for (const piece of step.text.match(/[\s\S]{1,6}/g) ?? []) {
          if (aborted) break
          emit(conn, { type: 'reasoning_delta', text: piece })
          await pause(pace)
        }
      } else if (step.do === 'say') {
        let said = ''
        for (const piece of step.text.match(/[\s\S]{1,4}/g) ?? []) {
          if (aborted) break
          said += piece
          emit(conn, { type: 'text_delta', text: piece })
          await pause(pace)
        }
        if (aborted) break
        options.elapse?.(step.ms ?? 0)
        const message = {
          role: 'assistant' as const,
          content: said,
          ...(thought ? { reasoning: thought } : {}),
          ...(step.calls ? { toolCalls: step.calls } : {}),
        }
        thought = ''
        log(conn, { type: 'message', message })
        log(conn, { type: 'usage', usage: step.usage, model: settings.provider.model })
        emit(conn, { type: 'assistant_message', message, usage: step.usage })
        flush(conn)
        total.inputTokens += step.usage.inputTokens
        total.outputTokens += step.usage.outputTokens
        steps++
        text = said
      } else {
        const { call } = step
        emit(conn, { type: 'tool_start', call })
        let result = { content: step.result, isError: step.isError === true }
        let ms = step.ms
        if (step.asks) {
          const id = ++requestId
          const reply = await new Promise<QuestionReply | undefined>((resolve) => {
            conn.questions.set(id, resolve)
            wake = () => resolve(undefined)
            send({
              kind: 'request',
              connectionId: conn.id,
              requestId: id,
              method: 'question/ask',
              params: { ...(step.asks as Question), toolCallId: call.id },
            })
          })
          conn.questions.delete(id)
          if (reply === undefined) {
            send({
              kind: 'notification',
              connectionId: conn.id,
              method: 'question/cancelled',
              params: { id },
            })
            break
          }
          ms = 0
          result =
            'answer' in reply
              ? { content: `The user answered: ${reply.answer}`, isError: false }
              : { content: 'The user declined to answer.', isError: true }
        }
        if (step.needs) {
          const verdict = decide(conn, step.needs)
          let answer: ApprovalAnswer | undefined
          if (verdict.decision === 'ask') {
            const id = ++requestId
            answer = await new Promise<ApprovalAnswer | undefined>((resolve) => {
              conn.asks.set(id, resolve)
              wake = () => resolve(undefined)
              send({
                kind: 'request',
                connectionId: conn.id,
                requestId: id,
                method: 'approval/ask',
                params: { request: step.needs as PermissionRequest, verdict },
              })
            })
            conn.asks.delete(id)
            if (answer === undefined) {
              send({
                kind: 'notification',
                connectionId: conn.id,
                method: 'approval/cancelled',
                params: { id },
              })
              break
            }
            if (answer.decision === 'allow' && answer.remember) {
              const scope =
                answer.remember === 'session'
                  ? conn.session.id
                  : `project:${conn.session.projectId}`
              remembered.set(scope, (remembered.get(scope) ?? new Set()).add(scopeKey(step.needs)))
            }
          }
          const denied = verdict.decision === 'deny' || answer?.decision === 'deny'
          if (answer || verdict.decision === 'deny') {
            log(conn, {
              type: 'permission',
              request: step.needs,
              verdict,
              ...(answer ? { answer } : {}),
            })
          }
          emit(conn, {
            type: 'permission',
            request: step.needs,
            verdict,
            ...(answer ? { answer } : {}),
          })
          if (denied) {
            ms = 0
            result = {
              isError: true,
              content: answer
                ? `The user denied this request.${answer.feedback ? ` They said: ${answer.feedback}` : ''}`
                : `Permission denied: ${verdict.reason}`,
            }
          }
        }
        if (!result.isError || !step.needs) {
          for (const event of step.nested ?? []) {
            if (aborted) break
            emit(conn, { type: 'subagent', call, event })
            await pause(pace * 6)
          }
          await pause(Math.min(ms, 1200))
        }
        if (aborted) break
        options.elapse?.(ms)
        log(conn, {
          type: 'message',
          message: {
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: result.content,
            ...(result.isError ? { isError: true } : {}),
          },
        })
        const spent =
          step.spent && !result.isError
            ? step.spent.map((usage) => ({ usage, model: settings.provider.model }))
            : undefined
        for (const s of spent ?? [])
          log(conn, { type: 'usage', usage: s.usage, model: s.model, source: 'subagent' })
        emit(conn, {
          type: 'tool_end',
          call,
          result: { ...result, ...(spent ? { spent } : {}) },
          durationMs: ms,
        })
        flush(conn)
      }
    }
    if (aborted) reason = 'aborted'
    emit(conn, { type: 'turn_end', reason })
    flush(conn)
    conn.running = false
    delete conn.abort
    return { reason, text, steps, usage: total }
  }

  const need = (connectionId: string): Conn => {
    const conn = conns.get(connectionId)
    if (!conn) throw new Error('这个连接已经关闭')
    return conn
  }

  const close = (conn: Conn, error?: string): void => {
    conns.delete(conn.id)
    conn.abort?.()
    send({ kind: 'closed', connectionId: conn.id, ...(error === undefined ? {} : { error }) })
  }

  const api: DesktopApi = {
    environment: async () =>
      options.environment ?? { ok: true, platform: 'win32', detail: 'WSL 2 · Ubuntu 24.04' },
    getSettings: async () => structuredClone(settings),
    setSettings: async (patch) => {
      calls.push({ method: 'setSettings', params: patch })
      if (patch.sandboxEngine === 'native' && acknowledgedAt === undefined) {
        throw new Error('原生 Windows 沙箱没有开启：需要先阅读并确认它的告知。')
      }
      const provider = { ...settings.provider, ...patch.provider }
      settings = {
        ...settings,
        ...patch,
        provider,
        hasApiKey: settings.savedApiKeys.includes(provider.api),
      }
      return structuredClone(settings)
    },
    setApiKey: async (key, api = settings.provider.api) => {
      // The fake keeps no key at all, only which API one was given for.
      calls.push({ method: 'setApiKey', params: { length: key.length, api } })
      const others = settings.savedApiKeys.filter((saved) => saved !== api)
      const savedApiKeys = key === '' ? others : [...others, api]
      settings = {
        ...settings,
        savedApiKeys,
        hasApiKey: savedApiKeys.includes(settings.provider.api),
      }
    },
    getPricing: async () => pricingState(),
    setPricing: async (next, home) => {
      calls.push({ method: 'setPricing', params: [next, home] })
      if (options.pricingFails !== undefined) throw new Error(options.pricingFails)
      pricing = structuredClone(next)
      return pricingState()
    },
    nativeSandbox: async () => nativeState(),
    acknowledgeNativeSandbox: async () => {
      calls.push({ method: 'acknowledgeNativeSandbox', params: undefined })
      acknowledgedAt = iso()
      return nativeState()
    },
    revokeNativeSandbox: async () => {
      calls.push({ method: 'revokeNativeSandbox', params: undefined })
      acknowledgedAt = undefined
      settings = { ...settings, sandboxEngine: 'wsl2' }
      return nativeState()
    },
    listProjects: async () => [...projects],
    addProject: async () => {
      const n = projects.length + 1
      const project = {
        id: `p-added-${n}`,
        name: `project-${n}`,
        path: `/home/me/code/project-${n}`,
      }
      projects = [...projects, project]
      return project
    },
    removeProject: async (projectId) => {
      projects = projects.filter((p) => p.id !== projectId)
    },
    memory: async (projectId, method, params) => {
      calls.push({ method, params: { projectId, ...params } })
      if (!projects.some((p) => p.id === projectId)) throw new Error('找不到这个项目')
      return memoryRequest(projectId, method, params) as never
    },
    listSessions: async (projectId) =>
      sessions
        .filter((s) => s.projectId === projectId)
        .map(summary)
        .sort((a, b) => b.meta.createdAt.localeCompare(a.meta.createdAt)),
    connect: async (input) => {
      calls.push({ method: 'connect', params: input })
      if (!projects.some((p) => p.id === input.projectId)) throw new Error('找不到这个项目')
      let session = sessions.find((s) => s.id === input.sessionId)
      if (input.sessionId !== undefined && !session)
        throw new Error(`找不到会话 ${input.sessionId}`)
      if (session && [...conns.values()].some((c) => c.session === session)) {
        throw new Error('这个会话正在被另一个进程写入')
      }
      if (!session) {
        session = {
          id: `s-new-${++counter}`,
          projectId: input.projectId,
          title: '',
          createdAt: iso(),
          events: [],
        }
        sessions.push(session)
      }
      const conn: Conn = {
        id: `c-${++counter}`,
        session,
        mode: input.mode ?? settings.permissionMode,
        running: false,
        asks: new Map(),
        questions: new Map(),
        unsent: [],
        engine: settings.sandboxEngine,
        background: [],
      }
      conns.set(conn.id, conn)
      const connection: Connection = {
        id: conn.id,
        projectId: input.projectId,
        engine: conn.engine,
        info: infoOf(conn),
        session: summary(session),
        events: structuredClone(session.events),
      }
      return connection
    },
    request: (async (
      connectionId: string,
      method: string,
      params: {
        input?: string
        uptoSeq?: number
        restoreFiles?: boolean
        name?: string
        arguments?: string
      },
    ) => {
      calls.push({ method, params })
      const conn = need(connectionId)
      switch (method) {
        case 'turn/run':
          if (conn.running) throw new Error('a turn is already running')
          return play(conn, params.input ?? '')
        case 'turn/abort':
          conn.abort?.()
          return {}
        case 'skill/list':
          return {
            skills: (options.skills ?? []).map(
              ({ body: _body, unreadable: _unreadable, ...skill }) => skill,
            ),
          }
        case 'skill/expand': {
          const found = (options.skills ?? []).find((skill) => skill.name === params.name)
          if (!found) throw new Error(`No skill named "${params.name}" can be run.`)
          if (found.unreadable !== undefined) throw new Error(found.unreadable)
          const { body, unreadable: _unreadable, ...skill } = found
          const args = params.arguments ?? ''
          const typed = args === '' ? `/${skill.name}` : `/${skill.name} ${args}`
          return {
            skill,
            input: `${typed}\n\n[Skill "${skill.name}" run by the user as a command. Its instructions, from ${skill.path} (${skill.scope} skill), follow.]\n\n${body.split('$ARGUMENTS').join(args)}`,
          }
        }
        case 'session/undo':
          return undoOnce(conn)
        case 'session/fork': {
          const source = conn.session
          const cut = params.uptoSeq ?? Number.POSITIVE_INFINITY
          let files: string[] | null = null
          if (params.restoreFiles === true) {
            if (
              source.events.some(
                (e) =>
                  e.type === 'restore' &&
                  e.files.length > 0 &&
                  e.seq > cut &&
                  e.checkpointSeq <= cut,
              )
            ) {
              throw new Error(
                'The files cannot be put back: the file changes of a turn before that point were undone later. Nothing was changed; the conversation alone can still be forked.',
              )
            }
            let checkpoint: SessionEvent | undefined
            for (const e of source.events) {
              if (e.type === 'checkpoint' && e.turnStart) checkpoint = e
              else if (e.type === 'message' && e.message.role === 'user') {
                const typed = source.events[source.events.indexOf(e) - 1]?.type !== 'restore'
                if (typed && e.seq > cut && checkpoint?.seq !== e.seq - 1) {
                  throw new Error(
                    'The files cannot be put back: a later turn has no checkpoint. Nothing was changed; the conversation alone can still be forked.',
                  )
                }
              }
            }
            const restored = new Set<string>()
            for (;;) {
              const points = source.events.filter((e) => e.type === 'checkpoint' && e.turnStart)
              for (const e of source.events) {
                if (e.type === 'restore')
                  while ((points.at(-1)?.seq ?? -1) >= e.checkpointSeq) points.pop()
              }
              if ((points.at(-1)?.seq ?? -1) <= cut) break
              for (const file of undoOnce(conn).files ?? []) restored.add(file)
            }
            files = [...restored].sort()
          }
          const fork: FakeSession = {
            id: `s-fork-${++counter}`,
            projectId: source.projectId,
            title: source.title,
            createdAt: iso(),
            events: structuredClone(source.events.filter((e) => e.seq <= cut)),
            parentId: source.id,
          }
          sessions.push(fork)
          return { session: summary(fork), files }
        }
        case 'session/compact':
          return { compacted: false }
        case 'status/get': {
          const info = infoOf(conn)
          return {
            sandbox: info.sandbox,
            mcp: info.mcp,
            lsp: info.lsp,
            background: info.background,
            warnings: info.warnings,
          }
        }
        case 'background/stop': {
          const id = (params as { id: string }).id
          const found = conn.background.find((job) => job.id === id && job.state === 'running')
          if (found === undefined) return { stopped: false, background: conn.background }
          conn.background = conn.background.map((job) =>
            job === found
              ? { ...job, state: 'stopped' as const, stoppedBy: 'user' as const, endedAt: iso() }
              : job,
          )
          backgroundChanged(conn)
          return { stopped: true, background: conn.background }
        }
        case 'mcp/reconnect': {
          await sleep(600)
          conn.mcpBack = true
          const info = infoOf(conn)
          return { mcp: info.mcp, warnings: info.warnings }
        }
        case 'lsp/restart': {
          await sleep(600)
          conn.lspBack = true
          const info = infoOf(conn)
          return { lsp: info.lsp, warnings: info.warnings }
        }
        default:
          throw new Error(`unknown method ${method}`)
      }
    }) as DesktopApi['request'],
    answer: async (connectionId, id, result) => {
      calls.push({ method: 'answer', params: result })
      const resolve = need(connectionId).asks.get(id)
      if (!resolve) throw new Error('这个请求已经不在等待')
      resolve(result)
    },
    answerQuestion: async (connectionId, id, result) => {
      calls.push({ method: 'answerQuestion', params: result })
      const resolve = need(connectionId).questions.get(id)
      if (!resolve) throw new Error('这个问题已经不在等待')
      resolve(result)
    },
    disconnect: async (connectionId) => {
      calls.push({ method: 'disconnect', params: connectionId })
      const conn = conns.get(connectionId)
      if (conn) close(conn)
    },
    onMessage: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    windowControl: async (action) => {
      calls.push({ method: 'windowControl', params: action })
    },
  }

  return {
    api,
    control: {
      crash: (connectionId, error = '进程意外退出（退出码 1）') => {
        const conn = conns.get(connectionId)
        if (conn) close(conn, error)
      },
      connections: () => [...conns.keys()],
      setPace: (ms) => (pace = ms),
      startBackground: (connectionId, command) => {
        const conn = conns.get(connectionId)
        if (!conn) throw new Error(`no connection ${connectionId}`)
        const id = `bg-${conn.background.length + 1}`
        conn.background = [
          ...conn.background,
          { id, sessionId: conn.session.id, command, state: 'running', startedAt: iso() },
        ]
        backgroundChanged(conn)
        return id
      },
      calls,
      writeMemory: (file) => void putMemory(file),
      memoryFile: (file) =>
        memory.get(memoryKey(file.scope, file.projectId ?? '', file.topic))?.content,
    },
  }
}
