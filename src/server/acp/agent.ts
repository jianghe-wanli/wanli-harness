import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { App, AppOptions } from '../../app.ts'
import {
  findProjectRoot,
  loadConfig,
  type ConfigOverrides,
  type PermissionMode,
} from '../../core/config.ts'
import { HarnessError, errorMessage } from '../../core/errors.ts'
import { isNetworkPath, leadsToNetwork, realpathExisting } from '../../core/paths.ts'
import type {
  AgentEvent,
  ApprovalAnswer,
  ApprovalOrigin,
  Approver,
  PermissionRequest,
  PermissionVerdict,
  Session,
  ToolCall,
  TurnEndReason,
} from '../../core/types.ts'
import { LineSplitter, type InputLine } from '../lines.ts'
import { MAX_LINE_BYTES, physical, summarize, type ServeSignal } from '../server.ts'
import { planLogged, planNote, withPlanNote, withoutNotes } from './plan.ts'
import {
  absolute,
  messageChunk,
  permissionContent,
  permissionKind,
  permissionTitle,
  replaceAllEdit,
  replayUpdates,
  toolCallFields,
  toolResultFields,
  type SessionUpdate,
} from './updates.ts'

/** The ACP version this agent speaks. */
export const ACP_VERSION = 1

const PARSE_ERROR = -32700
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601
const INVALID_PARAMS = -32602
const INTERNAL_ERROR = -32603
const RESOURCE_NOT_FOUND = -32002

const MAX_SESSION_ID_CHARS = 128
const SHUTDOWN_GRACE_MS = 10_000
const SIGNAL_EXIT: Record<ServeSignal, number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }
const SKILL_COMMAND = /^\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\s+([\s\S]*))?$/

const DENY: ApprovalAnswer = { decision: 'deny' }

/** The answers a person can give, by the option id sent to the client. */
const OPTIONS: ReadonlyArray<{
  optionId: string
  name: string
  kind: 'allow_once' | 'allow_always' | 'reject_once'
  answer: ApprovalAnswer
}> = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once', answer: { decision: 'allow' } },
  {
    optionId: 'allow_session',
    name: 'Always allow for this session',
    kind: 'allow_always',
    answer: { decision: 'allow', remember: 'session' },
  },
  {
    optionId: 'allow_project',
    name: 'Always allow in this project',
    kind: 'allow_always',
    answer: { decision: 'allow', remember: 'project' },
  },
  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once', answer: DENY },
]

const STOP_REASONS: Record<TurnEndReason, string> = {
  done: 'end_turn',
  empty: 'end_turn',
  length: 'max_tokens',
  token_budget: 'max_tokens',
  max_steps: 'max_turn_requests',
  aborted: 'cancelled',
}

/** Permission modes from the strictest to the loosest: a session never goes right of the one it started in. */
const STRICTNESS: readonly PermissionMode[] = ['read-only', 'default', 'accept-edits', 'yolo']

const PLAN_MODE = 'plan'

/** The session modes, in the order a client lists them. */
const MODES: ReadonlyArray<{
  id: string
  name: string
  description: string
  permissions: PermissionMode
}> = [
  {
    id: 'read-only',
    name: 'Read-only',
    description: 'Reads and read-only commands; writes and other commands are denied.',
    permissions: 'read-only',
  },
  {
    id: PLAN_MODE,
    name: 'Plan',
    description: 'Read-only, and the model is told to investigate and propose a plan.',
    permissions: 'read-only',
  },
  {
    id: 'default',
    name: 'Default',
    description: 'Asks before file writes and commands that are not read-only.',
    permissions: 'default',
  },
  {
    id: 'accept-edits',
    name: 'Accept edits',
    description: 'File writes in the project run unasked; other commands still ask.',
    permissions: 'accept-edits',
  },
  {
    id: 'yolo',
    name: 'Yolo',
    description: 'Runs tools without asking; hard floors and deny rules still apply.',
    permissions: 'yolo',
  },
]

/** The largest file whose `replace_all` edit is shown place by place. */
const MAX_EDITED_BYTES = 2 * 1024 * 1024

type RequestId = string | number

const NO_QUESTIONS = 'the ACP client cannot show questions'

export interface AcpAgentOptions {
  /** Directory of the process; sessions name their own. */
  cwd: string
  version: string
  env: Record<string, string | undefined>
  overrides: ConfigOverrides
  input: NodeJS.ReadableStream
  output: NodeJS.WritableStream
  /** Diagnostics; never the protocol stream. */
  log(message: string): void
  createApp(options: AppOptions): Promise<App>
  /** Subscribes to termination signals; returns the unsubscribe function. */
  onSignal(handler: (signal: ServeSignal) => void): () => void
  /** Overrides the shutdown grace period; for tests. */
  shutdownGraceMs?: number
}

class AcpError extends HarnessError {
  readonly rpcCode: number
  readonly data: Record<string, unknown> | undefined

  constructor(rpcCode: number, message: string, data?: Record<string, unknown>) {
    super('acp', message)
    this.name = 'AcpError'
    this.rpcCode = rpcCode
    this.data = data
  }
}

interface Turn {
  controller: AbortController
  requestId: RequestId
  done: Promise<void>
}

/** One session active on the connection, with the App built for its directory. */
interface ActiveSession {
  id: string
  cwd: string
  app: App
  session: Session
  turn: Turn | undefined
  /** Tool calls reported as started and not yet ended, by ACP tool call id. */
  running: Map<string, ToolCall>
  /** The text a file had when a `replace_all` edit of it started, by ACP tool call id. */
  editing: Map<string, { path: string; before: string }>
  /** The loosest permission mode the session may be in: the one it started in. */
  ceiling: PermissionMode
  /** True in plan mode: the App is read-only and the log says, or will say, so to the model. */
  plan: boolean
  /** True while `session/set_mode` replaces the App. */
  switching: boolean
  /** Hands the App its session once there is one; approvals are denied before. */
  holder: { active?: ActiveSession }
}

/** One `wanli acp` run: an ACP v1 agent over a pair of streams. */
export class AcpAgent {
  readonly #options: AcpAgentOptions
  readonly #sessions = new Map<string, ActiveSession>()
  /** Session ids being loaded, so that two loads of one session cannot both win. */
  readonly #opening = new Set<string>()
  readonly #pending = new Map<number, (result: unknown) => void>()
  readonly #inflight = new Set<Promise<void>>()
  /** Apps not owned by a session yet or any more. */
  readonly #looseApps = new Set<App>()
  #listApp: Promise<App> | undefined
  #initialized = false
  #nextRequestId = 1
  #nextPermissionId = 1
  #closing = false
  #outputDead = false

  constructor(options: AcpAgentOptions) {
    this.#options = options
  }

  /** Serves until the input ends or a signal arrives; resolves with the exit code after cleaning up. */
  run(): Promise<number> {
    const { input, output } = this.#options
    return new Promise<number>((resolveRun) => {
      const splitter = new LineSplitter(MAX_LINE_BYTES, (line) => this.#onLine(line))
      let finished = false
      const finish = (code: number): void => {
        if (finished) return
        finished = true
        input.off('data', onData)
        input.off('end', onEnd)
        input.off('close', onEnd)
        input.off('error', onInputError)
        input.pause()
        void this.#shutdown().then(() => {
          offSignal()
          resolveRun(code)
        })
      }
      const onData = (chunk: Buffer | string): void => splitter.push(chunk)
      const onEnd = (): void => {
        splitter.end()
        finish(0)
      }
      const onInputError = (error: unknown): void => {
        this.#options.log(`input failed: ${errorMessage(error)}`)
        finish(1)
      }
      const onOutputError = (): void => {
        this.#outputDead = true
        finish(0)
      }
      const offSignal = this.#options.onSignal((signal) => finish(SIGNAL_EXIT[signal]))
      output.on('error', onOutputError)
      input.on('data', onData)
      input.on('end', onEnd)
      input.on('close', onEnd)
      input.on('error', onInputError)
    })
  }

  // ───────────────────────── Input ─────────────────────────

  #onLine(line: InputLine): void {
    if (this.#closing) return
    if (!line.ok) return this.#writeError(null, PARSE_ERROR, line.reason)
    let value: unknown
    try {
      value = JSON.parse(line.text)
    } catch {
      return this.#writeError(null, PARSE_ERROR, 'The line is not JSON.')
    }
    if (!isRecord(value)) {
      return this.#writeError(null, INVALID_REQUEST, 'The line is not a JSON object.')
    }
    const { id, method } = value
    if (value.jsonrpc !== '2.0') {
      // An answer that is not a JSON-RPC message does not approve anything.
      if (typeof method !== 'string' && typeof id === 'number') this.#pending.get(id)?.(undefined)
      return this.#writeError(null, INVALID_REQUEST, 'The line is not a JSON-RPC 2.0 message.')
    }
    const hasId = isRequestId(id)
    if (typeof method === 'string') {
      if (id === undefined) return this.#onNotification(method, value.params)
      if (!hasId) {
        return this.#writeError(null, INVALID_REQUEST, 'A request id must be a string or a number.')
      }
      const work = this.#handleRequest(id, method, value.params)
      this.#inflight.add(work)
      void work.finally(() => this.#inflight.delete(work))
      return
    }
    if (hasId && ('result' in value || 'error' in value)) return this.#onResponse(id, value)
    this.#writeError(
      hasId ? id : null,
      INVALID_REQUEST,
      'The line is not a request, a response or a notification.',
    )
  }

  #onNotification(method: string, params: unknown): void {
    const input = isRecord(params) ? params : {}
    if (method === 'session/cancel') {
      const active =
        typeof input.sessionId === 'string' ? this.#sessions.get(input.sessionId) : undefined
      active?.turn?.controller.abort()
      return
    }
    if (method === '$/cancel_request') {
      for (const active of this.#sessions.values()) {
        if (active.turn?.requestId === input.requestId) active.turn?.controller.abort()
      }
      return
    }
    this.#options.log(`ignored notification ${printable(method)}`)
  }

  async #handleRequest(id: RequestId, method: string, params: unknown): Promise<void> {
    const after: Array<() => void> = []
    let response: Record<string, unknown>
    try {
      response = { jsonrpc: '2.0', id, result: await this.#dispatch(id, method, params, after) }
    } catch (error) {
      if (!(error instanceof HarnessError)) {
        this.#options.log(`${printable(method)} failed: ${errorMessage(error)}`)
      }
      response = { jsonrpc: '2.0', id, error: rpcError(error) }
    }
    this.#write(response)
    for (const run of after) run()
  }

  #dispatch(
    id: RequestId,
    method: string,
    params: unknown,
    after: Array<() => void>,
  ): Promise<unknown> {
    if (method === 'initialize') return this.#initialize(params)
    if (!this.#initialized) throw new AcpError(INVALID_REQUEST, 'Send initialize first.')
    switch (method) {
      case 'session/new':
        return this.#newSession(params, after)
      case 'session/load':
        return this.#openSession(params, true, after)
      case 'session/resume':
        return this.#openSession(params, false, after)
      case 'session/list':
        return this.#listSessions(params)
      case 'session/close':
        return this.#closeSession(params)
      case 'session/prompt':
        return this.#prompt(id, params)
      case 'session/set_mode':
        return this.#setMode(params, after)
      default:
        throw new AcpError(METHOD_NOT_FOUND, `Method ${printable(method)} is not supported.`)
    }
  }

  // ───────────────────────── Methods ─────────────────────────

  async #initialize(params: unknown): Promise<unknown> {
    const { protocolVersion } = objectParams(params)
    if (!Number.isSafeInteger(protocolVersion)) {
      throw new AcpError(INVALID_PARAMS, 'initialize needs an integer protocolVersion.')
    }
    this.#initialized = true
    return {
      protocolVersion: ACP_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { list: {}, resume: {}, close: {} },
      },
      agentInfo: { name: 'wanli', title: 'wanli-harness', version: this.#options.version },
      authMethods: [],
    }
  }

  async #newSession(params: unknown, after: Array<() => void>): Promise<unknown> {
    const cwd = this.#sessionParams(objectParams(params))
    const holder: { active?: ActiveSession } = {}
    const app = await this.#createApp(cwd, this.#approverFor(holder))
    let session: Session
    try {
      session = await app.newSession()
    } catch (error) {
      await this.#closeApp(app)
      throw error
    }
    const active = await this.#activate(app, session, cwd, holder, after)
    return { sessionId: active.id, modes: modesOf(active) }
  }

  async #openSession(params: unknown, replay: boolean, after: Array<() => void>): Promise<unknown> {
    const input = objectParams(params)
    const id = sessionIdParam(input)
    const cwd = this.#sessionParams(input)
    if (this.#sessions.has(id) || this.#opening.has(id)) {
      throw new AcpError(INVALID_PARAMS, 'That session is already active on this connection.')
    }
    this.#opening.add(id)
    try {
      const holder: { active?: ActiveSession } = {}
      let app = await this.#createApp(cwd, this.#approverFor(holder))
      const ceiling = app.config.permissions.mode
      let session: Session | undefined
      let plan = false
      try {
        session = await app.sessions.open(id)
        if (session.meta.kind === 'subagent') {
          throw new AcpError(INVALID_PARAMS, 'That session belongs to a subagent.')
        }
        // Tools run in the session's directory, and its App was built for the directory asked for.
        if (physical(session.meta.cwd) !== physical(cwd)) {
          throw new AcpError(
            INVALID_PARAMS,
            'That session belongs to another working directory; load it with the cwd it was created in.',
          )
        }
        // Fail now, not at the first turn, when another process writes this session.
        await session.claim()
        // A session left in plan mode stays read-only until the client switches modes.
        plan = planLogged(session.events())
        if (plan && ceiling !== 'read-only') {
          const strict = await this.#createApp(cwd, this.#approverFor(holder), 'read-only')
          await this.#closeApp(app)
          app = strict
        }
      } catch (error) {
        await session?.close().catch(() => undefined)
        await this.#closeApp(app)
        if (error instanceof HarnessError && error.code === 'session_not_found') {
          throw new AcpError(RESOURCE_NOT_FOUND, error.message, { sessionId: id })
        }
        throw error
      }
      if (replay) {
        for (const update of replayUpdates(session.events(), cwd)) this.#update(id, update)
      }
      const active = await this.#activate(app, session, cwd, holder, after, { ceiling, plan })
      return { modes: modesOf(active) }
    } finally {
      this.#opening.delete(id)
    }
  }

  async #listSessions(params: unknown): Promise<unknown> {
    const { cwd, cursor } = objectParams(params)
    if (cursor !== undefined && cursor !== null) {
      throw new AcpError(INVALID_PARAMS, 'Unknown cursor: the list is not paginated.')
    }
    if (cwd !== undefined && cwd !== null && (typeof cwd !== 'string' || !isAbsolute(cwd))) {
      throw new AcpError(INVALID_PARAMS, '"cwd" must be an absolute path.')
    }
    const first = this.#sessions.values().next().value
    let app: App
    if (first !== undefined) {
      app = first.app
    } else {
      // Any App reads the one session store; this one never runs a turn.
      this.#listApp ??= this.#createApp(typeof cwd === 'string' ? cwd : this.#options.cwd, () =>
        Promise.resolve(DENY),
      )
      try {
        app = await this.#listApp
      } catch (error) {
        this.#listApp = undefined
        throw error
      }
    }
    const here = typeof cwd === 'string' ? physical(cwd) : undefined
    const sessions: Array<Record<string, unknown>> = []
    for (const meta of await app.sessions.list()) {
      if (meta.kind === 'subagent') continue
      if (here !== undefined && physical(meta.cwd) !== here) continue
      let summary
      const active = this.#sessions.get(meta.id)
      if (active !== undefined) {
        summary = summarize(active.session.meta, active.session.events())
      } else {
        try {
          // Opening only reads the log: the writer lock is taken by the first append or by claim().
          const session = await app.sessions.open(meta.id)
          summary = summarize(session.meta, session.events())
          await session.close()
        } catch (error) {
          this.#options.log(`session ${printable(meta.id)} is not listed: ${errorMessage(error)}`)
          continue
        }
      }
      sessions.push({
        sessionId: meta.id,
        cwd: meta.cwd,
        ...(summary.title !== '' ? { title: summary.title } : {}),
        updatedAt: summary.updatedAt,
      })
    }
    return { sessions }
  }

  async #closeSession(params: unknown): Promise<unknown> {
    const active = this.#sessions.get(sessionIdParam(objectParams(params)))
    if (active !== undefined) await this.#release(active)
    return {}
  }

  async #prompt(requestId: RequestId, params: unknown): Promise<unknown> {
    const input = objectParams(params)
    const active = this.#requireSession(input)
    const typed = promptText(input.prompt)
    if (active.turn !== undefined) {
      throw new AcpError(INVALID_REQUEST, 'A turn is already running in this session.')
    }
    if (active.switching) {
      throw new AcpError(INVALID_REQUEST, 'The mode of this session is being switched.')
    }
    if (this.#closing) throw new AcpError(INVALID_REQUEST, 'The agent is shutting down.')
    const controller = new AbortController()
    let finished = (): void => undefined
    const turn: Turn = {
      controller,
      requestId,
      done: new Promise<void>((resolveDone) => (finished = resolveDone)),
    }
    active.turn = turn
    try {
      const untitled = summarize(active.session.meta, active.session.events()).title === ''
      const expanded = await this.#expandSkill(active.app, typed)
      if (controller.signal.aborted) return { stopReason: 'cancelled' }
      // The mode change reaches the model in the logged user message, never beside the log.
      const text = withPlanNote(
        expanded,
        planNote(active.session.events(), {
          plan: active.plan,
          mode: active.app.config.permissions.mode,
        }),
      )
      const result = await active.app.run(active.session, text, {
        signal: controller.signal,
        onEvent: (event) => this.#onEvent(active, event),
      })
      // A cancel that arrives after the model finished (during a Stop hook) is still answered.
      if (controller.signal.aborted) return { stopReason: 'cancelled' }
      if (untitled) {
        const { title, updatedAt } = summarize(active.session.meta, active.session.events())
        if (title !== '') {
          this.#update(active.id, { sessionUpdate: 'session_info_update', title, updatedAt })
        }
      }
      return { stopReason: STOP_REASONS[result.reason] }
    } catch (error) {
      // A cancelled turn is an answer, not a failure.
      if (controller.signal.aborted) return { stopReason: 'cancelled' }
      throw error
    } finally {
      active.running.clear()
      active.editing.clear()
      active.turn = undefined
      finished()
    }
  }

  /**
   * Switches the permission mode of a session, never to one looser than it started in.
   * The App is replaced, as `/plan` does in the CLI: "this session" answers are forgotten.
   */
  async #setMode(params: unknown, after: Array<() => void>): Promise<unknown> {
    const input = objectParams(params)
    const active = this.#requireSession(input)
    const { modeId } = input
    const mode = MODES.find((candidate) => candidate.id === modeId)
    // Unknown and looser are refused alike: the client was only offered what it may pick.
    if (mode === undefined || !allowed(mode.permissions, active.ceiling)) {
      throw new AcpError(
        INVALID_PARAMS,
        `"modeId" must be one of: ${modesOf(active)
          .availableModes.map(({ id }) => id)
          .join(', ')}. This session cannot be looser than "${active.ceiling}".`,
      )
    }
    if (active.turn !== undefined) {
      throw new AcpError(
        INVALID_REQUEST,
        'A turn is running in this session. Cancel it or wait for it to end, then switch the mode.',
      )
    }
    if (active.switching) {
      throw new AcpError(INVALID_REQUEST, 'The mode of this session is already being switched.')
    }
    if (this.#closing) throw new AcpError(INVALID_REQUEST, 'The agent is shutting down.')
    const plan = mode.id === PLAN_MODE
    if (active.app.config.permissions.mode !== mode.permissions) {
      active.switching = true
      try {
        const next = await this.#createApp(
          active.cwd,
          this.#approverFor(active.holder),
          mode.permissions,
        )
        if (this.#closing || this.#sessions.get(active.id) !== active) {
          await this.#closeApp(next)
          throw new AcpError(INVALID_REQUEST, 'The session was closed.')
        }
        const previous = active.app
        this.#looseApps.delete(next)
        active.app = next
        active.plan = plan
        // Closing the old App also stops the background commands it started.
        await this.#closeApp(previous)
      } finally {
        active.switching = false
      }
    } else {
      active.plan = plan
    }
    after.push(() =>
      this.#update(active.id, {
        sessionUpdate: 'current_mode_update',
        currentModeId: modesOf(active).currentModeId,
      }),
    )
    return {}
  }

  /** The turn input for a prompt that is a skill command; the prompt itself otherwise. */
  async #expandSkill(app: App, typed: string): Promise<string> {
    const match = SKILL_COMMAND.exec(typed)
    if (match === null) return typed
    const name = match[1] as string
    if (!(await app.skills()).some((skill) => skill.name === name)) return typed
    return (await app.expandSkill(name, (match[2] ?? '').trim())).input
  }

  // ───────────────────────── Sessions ─────────────────────────

  /** Checks `cwd` and the optional lists of session/new, session/load and session/resume. */
  #sessionParams(input: Record<string, unknown>): string {
    const { cwd, mcpServers, additionalDirectories } = input
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
      throw new AcpError(INVALID_PARAMS, '"cwd" must be an absolute path.')
    }
    // Refused before the directory is looked at: probing a share contacts its host.
    if (isNetworkPath(cwd)) {
      throw new AcpError(INVALID_PARAMS, '"cwd" is a network path, which wanli does not work in.')
    }
    let isDirectory = false
    try {
      isDirectory = statSync(cwd).isDirectory()
    } catch {
      // Reported below.
    }
    if (!isDirectory) throw new AcpError(INVALID_PARAMS, '"cwd" is not an existing directory.')
    // Project config is found from the parents of cwd: a linked spelling could step around the
    // project the directory really is in, and with it the project's restrictions.
    let real: string | undefined
    try {
      real = realpathExisting(cwd)
    } catch {
      // Reported below.
    }
    if (real === undefined || physical(findProjectRoot(cwd)) !== physical(findProjectRoot(real))) {
      throw new AcpError(
        INVALID_PARAMS,
        '"cwd" reaches its project through a link; use the real path of the directory.',
      )
    }
    for (const [name, value] of [
      ['mcpServers', mcpServers],
      ['additionalDirectories', additionalDirectories],
    ] as const) {
      if (value === undefined || value === null) continue
      if (!Array.isArray(value)) throw new AcpError(INVALID_PARAMS, `"${name}" must be an array.`)
      if (value.length === 0) continue
      this.#options.log(
        name === 'mcpServers'
          ? 'ignored the MCP servers the client sent: MCP servers are only taken from the user config'
          : 'ignored additionalDirectories: a session works in its cwd',
      )
    }
    return resolve(cwd)
  }

  /** Asks the client on behalf of the session the App ends up serving; denies while there is none. */
  #approverFor(holder: { active?: ActiveSession }): Approver['ask'] {
    return (request, verdict, signal, origin) =>
      holder.active === undefined
        ? Promise.resolve(DENY)
        : this.#ask(holder.active, request, verdict, signal, origin)
  }

  /** Builds an App for `cwd`; with `mode`, one in that permission mode or none at all. */
  async #createApp(cwd: string, ask: Approver['ask'], mode?: PermissionMode): Promise<App> {
    const { env } = this.#options
    let overrides = this.#options.overrides
    if (mode !== undefined) {
      overrides = { ...overrides, permissions: { ...overrides.permissions, mode } }
    }
    // In read-only permission mode the bash sandbox is read-only too, unless the user turned
    // the sandbox off.
    const { permissions, sandbox } = loadConfig({ cwd, env, overrides }).config
    if (permissions.mode === 'read-only' && sandbox.mode === 'workspace-write') {
      overrides = { ...overrides, sandbox: { ...overrides.sandbox, mode: 'read-only' } }
    }
    const app = await this.#options.createApp({
      cwd,
      approver: { ask },
      // ACP has no request for a free-form question: `ask_user` fails at once, as in `-p`.
      noQuestionerReason: NO_QUESTIONS,
      env,
      overrides,
      version: this.#options.version,
    })
    this.#looseApps.add(app)
    if (mode !== undefined && app.config.permissions.mode !== mode) {
      const got = app.config.permissions.mode
      await this.#closeApp(app)
      throw new AcpError(
        INTERNAL_ERROR,
        `The permission mode could not be switched to "${mode}": the configuration gives "${got}".`,
      )
    }
    for (const warning of app.warnings) this.#options.log(warning)
    return app
  }

  async #closeApp(app: App): Promise<void> {
    this.#looseApps.delete(app)
    try {
      await app.close()
    } catch (error) {
      this.#options.log(`could not stop MCP servers: ${errorMessage(error)}`)
    }
  }

  async #activate(
    app: App,
    session: Session,
    cwd: string,
    holder: { active?: ActiveSession },
    after: Array<() => void>,
    mode: { ceiling: PermissionMode; plan: boolean } = {
      ceiling: app.config.permissions.mode,
      plan: false,
    },
  ): Promise<ActiveSession> {
    const active: ActiveSession = {
      id: session.meta.id,
      cwd,
      app,
      session,
      turn: undefined,
      running: new Map(),
      editing: new Map(),
      ceiling: mode.ceiling,
      plan: mode.plan,
      switching: false,
      holder,
    }
    if (this.#closing) {
      await session.close().catch(() => undefined)
      await this.#closeApp(app)
      throw new AcpError(INVALID_REQUEST, 'The agent is shutting down.')
    }
    this.#looseApps.delete(app)
    this.#sessions.set(active.id, active)
    holder.active = active
    let commands: Array<Record<string, unknown>> = []
    try {
      commands = (await app.skills()).map((skill) => ({
        name: skill.name,
        description: skill.description,
        ...(skill.argumentHint !== undefined ? { input: { hint: skill.argumentHint } } : {}),
      }))
    } catch (error) {
      this.#options.log(`could not list skills: ${errorMessage(error)}`)
    }
    if (commands.length > 0) {
      after.push(() =>
        this.#update(active.id, {
          sessionUpdate: 'available_commands_update',
          availableCommands: commands,
        }),
      )
    }
    return active
  }

  #requireSession(input: Record<string, unknown>): ActiveSession {
    const id = sessionIdParam(input)
    const active = this.#sessions.get(id)
    if (active === undefined) {
      throw new AcpError(RESOURCE_NOT_FOUND, 'That session is not active on this connection.', {
        sessionId: id,
      })
    }
    return active
  }

  /** Stops the session's turn, then gives up its writer lock and its App. */
  async #release(active: ActiveSession, waitForTurn = true): Promise<void> {
    if (this.#sessions.get(active.id) !== active) return
    this.#sessions.delete(active.id)
    active.turn?.controller.abort()
    if (waitForTurn) await active.turn?.done
    try {
      await active.session.close()
    } catch (error) {
      this.#options.log(`could not close session ${active.id}: ${errorMessage(error)}`)
    }
    await this.#closeApp(active.app)
  }

  // ───────────────────────── Turn events ─────────────────────────

  #onEvent(active: ActiveSession, event: AgentEvent, parent?: ToolCall): void {
    const scoped = (call: ToolCall): string =>
      parent === undefined ? call.id : `${parent.id}/${call.id}`
    switch (event.type) {
      case 'text_delta':
      case 'reasoning_delta': {
        // A subagent's words belong to its tool call, whose result carries the answer.
        if (parent !== undefined || event.text === '') return
        const kind = event.type === 'text_delta' ? 'agent_message_chunk' : 'agent_thought_chunk'
        return this.#update(active.id, messageChunk(kind, event.text))
      }
      case 'tool_start': {
        const id = scoped(event.call)
        active.running.set(id, event.call)
        const every = replaceAllEdit(event.call)
        if (every !== undefined) {
          // Kept here, not sent: it is shown once the edit was allowed and made.
          const path = absolute(every.path, active.cwd)
          const before = readText(path)
          if (before !== undefined) active.editing.set(id, { path, before })
        }
        return this.#update(active.id, {
          sessionUpdate: 'tool_call',
          ...toolCallFields(event.call, active.cwd, id),
          status: 'in_progress',
        })
      }
      case 'tool_end': {
        const id = scoped(event.call)
        active.running.delete(id)
        const editing = active.editing.get(id)
        active.editing.delete(id)
        const after =
          editing === undefined || event.result.isError === true
            ? undefined
            : readText(editing.path)
        return this.#update(active.id, {
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          ...toolResultFields(
            event.call,
            event.result,
            active.cwd,
            editing !== undefined && after !== undefined
              ? { before: editing.before, after }
              : undefined,
          ),
        })
      }
      case 'assistant_message': {
        if (parent !== undefined) return
        const { inputTokens, outputTokens } = event.usage
        return this.#update(active.id, {
          sessionUpdate: 'usage_update',
          used: inputTokens + outputTokens,
          size: active.app.llm.contextWindow,
        })
      }
      case 'subagent':
        // Nested deeper than one level, calls keep the id of the outermost call as their prefix.
        return this.#onEvent(active, event.event, parent ?? event.call)
      default:
        return
    }
  }

  // ───────────────────────── Approvals ─────────────────────────

  /** The reported tool call a permission request is for, when one can be told. */
  #callFor(
    active: ActiveSession,
    request: PermissionRequest,
    origin: ApprovalOrigin | undefined,
  ): string | undefined {
    const needle =
      request.kind === 'exec'
        ? request.command
        : request.kind === 'fetch'
          ? request.url
          : request.kind === 'mcp'
            ? undefined
            : request.path
    let fallback: string | undefined
    for (const [id, call] of active.running) {
      const nested = id !== call.id
      if (origin === undefined ? nested : !id.startsWith(`${origin.toolCallId}/`)) continue
      if (call.name !== request.tool) continue
      fallback ??= id
      if (needle !== undefined && call.arguments.includes(JSON.stringify(needle).slice(1, -1))) {
        return id
      }
    }
    if (fallback !== undefined) return fallback
    return origin !== undefined && active.running.has(origin.toolCallId)
      ? origin.toolCallId
      : undefined
  }

  #ask(
    active: ActiveSession,
    request: PermissionRequest,
    verdict: PermissionVerdict,
    signal: AbortSignal,
    origin?: ApprovalOrigin,
  ): Promise<ApprovalAnswer> {
    return new Promise<ApprovalAnswer>((resolveAsk) => {
      // Nobody is there to answer: that is a denial, never an approval.
      if (this.#closing || this.#outputDead || signal.aborted) return resolveAsk(DENY)
      if (this.#sessions.get(active.id) !== active) return resolveAsk(DENY)
      const id = this.#nextRequestId
      this.#nextRequestId += 1
      const known = this.#callFor(active, request, origin)
      const toolCallId = known ?? `permission-${this.#nextPermissionId++}`
      const settle = (answer: ApprovalAnswer): void => {
        if (!this.#pending.delete(id)) return
        signal.removeEventListener('abort', onAbort)
        if (known !== undefined && answer.decision === 'allow' && active.running.has(known)) {
          this.#update(active.id, {
            sessionUpdate: 'tool_call_update',
            toolCallId: known,
            status: 'in_progress',
          })
        }
        resolveAsk(answer)
      }
      const onAbort = (): void => {
        this.#write({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: id } })
        settle(DENY)
      }
      this.#pending.set(id, (result) => settle(parseOutcome(result) ?? DENY))
      signal.addEventListener('abort', onAbort, { once: true })
      this.#write({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: {
          sessionId: active.id,
          toolCall: {
            toolCallId,
            status: 'pending',
            // A call the client was not told about is described in full here.
            ...(known === undefined
              ? { title: permissionTitle(request), kind: permissionKind(request) }
              : {}),
            content: permissionContent(request, verdict),
          },
          options: OPTIONS.map(({ optionId, name, kind }) => ({ optionId, name, kind })),
        },
      })
    })
  }

  #onResponse(id: RequestId, line: Record<string, unknown>): void {
    const settle = typeof id === 'number' ? this.#pending.get(id) : undefined
    if (settle === undefined) {
      this.#options.log(`ignored a response to request ${printable(String(id))}`)
      return
    }
    // An error, like anything that is not a selected option, is a denial; so is a reply that
    // carries both members.
    settle('error' in line ? undefined : line.result)
  }

  // ───────────────────────── Output ─────────────────────────

  #update(sessionId: string, update: SessionUpdate): void {
    this.#write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
  }

  #writeError(id: RequestId | null, code: number, message: string): void {
    this.#write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  #write(line: object): void {
    if (this.#outputDead) return
    try {
      // JSON.stringify escapes newlines, so a message is always one line.
      this.#options.output.write(`${JSON.stringify(line)}\n`)
    } catch (error) {
      this.#outputDead = true
      this.#options.log(`output failed: ${errorMessage(error)}`)
    }
  }

  // ───────────────────────── Shutdown ─────────────────────────

  async #shutdown(): Promise<void> {
    this.#closing = true
    for (const active of this.#sessions.values()) active.turn?.controller.abort()
    for (const settle of [...this.#pending.values()]) settle(undefined)
    // Not after the wait below: whoever asked for the shutdown may kill this process before it is over.
    const stopping = Promise.allSettled(
      [...this.#sessions.values()].flatMap(({ app }) =>
        app
          .background()
          .filter((each) => each.state === 'running')
          .map((each) => app.stopBackground(each.id)),
      ),
    )

    // Requests in flight end on their own once aborted; start-up cannot be aborted and is waited for.
    let timer: NodeJS.Timeout | undefined
    const grace = new Promise<'timeout'>((resolveGrace) => {
      timer = setTimeout(
        () => resolveGrace('timeout'),
        this.#options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS,
      )
    })
    const settled = Promise.allSettled([...this.#inflight])
    if ((await Promise.race([settled, grace])) === 'timeout') {
      this.#options.log('a request did not stop in time; closing sessions and MCP servers anyway')
    }
    clearTimeout(timer)

    await stopping
    for (const active of [...this.#sessions.values()]) await this.#release(active, false)
    if (this.#listApp !== undefined) await this.#listApp.catch(() => undefined)
    for (const app of [...this.#looseApps]) await this.#closeApp(app)
  }
}

/** The answer behind a `session/request_permission` result; `undefined` when no offered option was selected. */
export function parseOutcome(result: unknown): ApprovalAnswer | undefined {
  if (!isRecord(result) || !isRecord(result.outcome)) return undefined
  const { outcome, optionId } = result.outcome
  if (outcome !== 'selected' || typeof optionId !== 'string') return undefined
  return OPTIONS.find((option) => option.optionId === optionId)?.answer
}

/** The user message a prompt's content blocks make. */
export function promptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) throw new AcpError(INVALID_PARAMS, '"prompt" must be an array.')
  const parts: string[] = []
  for (const block of prompt) {
    if (!isRecord(block)) throw new AcpError(INVALID_PARAMS, 'A prompt block must be an object.')
    if (block.type === 'text' && typeof block.text === 'string') {
      // Typed text that quotes a note must not read as one when the log is read back.
      parts.push(withoutNotes(block.text))
    } else if (block.type === 'resource_link' && typeof block.uri === 'string') {
      const name = typeof block.name === 'string' && block.name !== '' ? block.name : block.uri
      parts.push(`[${name}](${block.uri})`)
    } else if (
      block.type === 'resource' &&
      isRecord(block.resource) &&
      typeof block.resource.uri === 'string' &&
      typeof block.resource.text === 'string'
    ) {
      const { uri, text } = block.resource
      parts.push(`<resource uri=${JSON.stringify(uri)}>\n${withoutNotes(text)}\n</resource>`)
    } else {
      throw new AcpError(
        INVALID_PARAMS,
        'Only text, resource_link and text resource blocks are supported in a prompt.',
      )
    }
  }
  const text = parts.join('\n\n')
  if (text.trim() === '') throw new AcpError(INVALID_PARAMS, 'The prompt has no text.')
  return text
}

function allowed(mode: PermissionMode, ceiling: PermissionMode): boolean {
  const rank = STRICTNESS.indexOf(mode)
  // A mode this table does not know is not ranked, so it is never allowed.
  return rank !== -1 && rank <= STRICTNESS.indexOf(ceiling)
}

/** The `modes` member of a session's setup response. */
function modesOf(active: Pick<ActiveSession, 'app' | 'ceiling' | 'plan'>): {
  currentModeId: string
  availableModes: Array<{ id: string; name: string; description: string }>
} {
  return {
    currentModeId: active.plan ? PLAN_MODE : active.app.config.permissions.mode,
    availableModes: MODES.filter(({ permissions }) => allowed(permissions, active.ceiling)).map(
      ({ id, name, description }) => ({ id, name, description }),
    ),
  }
}

/** The text of a regular file of modest size; `undefined` when it cannot be shown as text. */
function readText(path: string): string | undefined {
  try {
    // Never a network path: looking at one already contacts the host.
    // That holds for a link that leads to one too, and nobody was asked about this path yet.
    if (isNetworkPath(path) || leadsToNetwork(path)) return undefined
    const stats = statSync(path)
    if (!stats.isFile() || stats.size > MAX_EDITED_BYTES) return undefined
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
  } catch {
    return undefined
  }
}

function sessionIdParam(input: Record<string, unknown>): string {
  const { sessionId } = input
  if (
    typeof sessionId !== 'string' ||
    sessionId === '' ||
    sessionId.length > MAX_SESSION_ID_CHARS
  ) {
    throw new AcpError(INVALID_PARAMS, '"sessionId" must be a session id.')
  }
  return sessionId
}

function rpcError(error: unknown): Record<string, unknown> {
  if (error instanceof AcpError) {
    return {
      code: error.rpcCode,
      message: error.message,
      ...(error.data !== undefined ? { data: error.data } : {}),
    }
  }
  if (error instanceof HarnessError) {
    return { code: INTERNAL_ERROR, message: error.message, data: { code: error.code } }
  }
  return { code: INTERNAL_ERROR, message: errorMessage(error) }
}

function objectParams(params: unknown): Record<string, unknown> {
  if (params === undefined || params === null) return {}
  if (!isRecord(params)) throw new AcpError(INVALID_PARAMS, 'params must be an object.')
  return params
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

function printable(text: string): string {
  return JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}…` : text)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
