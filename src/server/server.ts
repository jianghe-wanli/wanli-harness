import { resolve } from 'node:path'
import type { App, AppOptions, Skill } from '../app.ts'
import { loadConfig, type ConfigOverrides } from '../core/config.ts'
import { HarnessError, errorMessage } from '../core/errors.ts'
import { pathKey, realpathExisting } from '../core/paths.ts'
import {
  PROTOCOL_VERSION,
  type ClientMethods,
  type ProtocolError,
  type ProtocolErrorCode,
  type SandboxInfo,
  type ServerInfo,
  type ServerNotifications,
  type SessionSummary,
  type SkillCommand,
} from '../core/protocol.ts'
import type {
  ApprovalAnswer,
  ApprovalOrigin,
  Approver,
  PermissionRequest,
  PermissionVerdict,
  Question,
  QuestionAnswer,
  Questioner,
  Session,
  SessionEvent,
  SessionMeta,
} from '../core/types.ts'
import { undoTarget } from '../core/undo.ts'
import { LineSplitter, type InputLine } from './lines.ts'
import { memoryMethods } from './memory.ts'
import { restoreProblem } from './rewind.ts'

/** Longest input line accepted, in bytes; a turn's whole input travels in one line. */
export const MAX_LINE_BYTES = 8 * 1024 * 1024
const MAX_FEEDBACK_CHARS = 4000
const MAX_SESSION_ID_CHARS = 128
const TITLE_CHARS = 80
/** How long shutdown waits for an aborted turn to wind down before closing things under it. */
const SHUTDOWN_GRACE_MS = 10_000

export type ServeSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP'

const SIGNAL_EXIT: Record<ServeSignal, number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }

export interface ProtocolServerOptions {
  /** Absolute working directory this process serves. */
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

class ProtocolFailure extends HarnessError {
  constructor(code: ProtocolErrorCode, message: string) {
    super(code, message)
    this.name = 'ProtocolFailure'
  }
}

type ActivityKind = 'turn' | 'session/open' | 'session/undo' | 'session/fork' | 'session/compact'

interface Activity {
  kind: ActivityKind
  controller: AbortController
}

type Result<M extends keyof ClientMethods> = ClientMethods[M]['result']

const DENY: ApprovalAnswer = { decision: 'deny' }

const DECLINED: QuestionAnswer = { declined: true }
const NO_QUESTIONS = 'the interface driving this session cannot show questions'
const INTERFACE_GONE = 'the interface driving this session is gone'

/** One `wanli serve` run: the protocol of `src/core/protocol.ts` over a pair of streams. */
export class ProtocolServer {
  readonly #options: ProtocolServerOptions
  readonly #approver: Approver
  readonly #pending = new Map<number, (answer: ApprovalAnswer) => void>()
  readonly #questioner: Questioner
  readonly #questions = new Map<number, (answer: QuestionAnswer) => void>()
  /** The interface said at `initialize` that it answers `question/ask`. */
  #answersQuestions = false
  readonly #inflight = new Set<Promise<void>>()
  /** Problems this server found itself, shown next to the App's warnings. */
  readonly #warnings: string[] = []
  #app: App | undefined
  #initializing = false
  #starting: Promise<void> | undefined
  #session: Session | undefined
  /** How many events of the open session the interface has been sent. */
  #sent = 0
  #activity: Activity | undefined
  #nextRequestId = 1
  #closing = false
  #outputDead = false

  constructor(options: ProtocolServerOptions) {
    this.#options = options
    this.#approver = {
      ask: (request, verdict, signal, origin) => this.#ask(request, verdict, signal, origin),
    }
    this.#questioner = { ask: (question, signal) => this.#question(question, signal) }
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
          // The output error handler stays: a write still buffered for a client that left must not crash the exit.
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
        // Nobody reads the protocol any more: the interface is gone.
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
    if (!line.ok) return this.#writeError(null, 'invalid_message', line.reason)
    let value: unknown
    try {
      value = JSON.parse(line.text)
    } catch {
      return this.#writeError(null, 'invalid_message', 'The line is not JSON.')
    }
    if (!isRecord(value)) {
      return this.#writeError(null, 'invalid_message', 'The line is not a JSON object.')
    }
    const { id, method } = value
    if (typeof method === 'string') {
      if (id === undefined) {
        this.#options.log(`ignored notification ${printable(method)}`)
        return
      }
      if (!Number.isSafeInteger(id)) {
        return this.#writeError(null, 'invalid_message', 'A request id must be an integer.')
      }
      const work = this.#handleRequest(id as number, method, value.params)
      this.#inflight.add(work)
      void work.finally(() => this.#inflight.delete(work))
      return
    }
    if (Number.isSafeInteger(id) && ('result' in value || 'error' in value)) {
      return this.#onResponse(id as number, value)
    }
    this.#writeError(
      Number.isSafeInteger(id) ? (id as number) : null,
      'invalid_message',
      'The line is not a request, a response or a notification.',
    )
  }

  async #handleRequest(id: number, method: string, params: unknown): Promise<void> {
    let response: { id: number; result: unknown } | { id: number; error: ProtocolError }
    try {
      // Requests written right behind `initialize` wait for it instead of failing.
      if (method !== 'initialize' && this.#starting !== undefined) {
        await this.#starting
        if (this.#closing) throw new HarnessError('aborted', 'The server is shutting down.')
      }
      response = { id, result: await this.#dispatch(method, params) }
    } catch (error) {
      if (!(error instanceof HarnessError)) {
        this.#options.log(`${printable(method)} failed: ${errorMessage(error)}`)
      }
      response = { id, error: protocolError(error) }
    }
    this.#flushAppended()
    this.#write(response)
  }

  #dispatch(method: string, params: unknown): Promise<unknown> {
    if (method !== 'initialize' && this.#app === undefined) {
      throw new ProtocolFailure('not_initialized', 'Send initialize first.')
    }
    switch (method) {
      case 'initialize':
        return this.#initialize(params)
      case 'session/list':
        return this.#listSessions(params)
      case 'session/open':
        return this.#openSession(params)
      case 'turn/run':
        return this.#runTurn(params)
      case 'turn/abort':
        return this.#abortTurn(params)
      case 'session/undo':
        return this.#undo(params)
      case 'session/fork':
        return this.#fork(params)
      case 'session/compact':
        return this.#compact(params)
      case 'status/get':
        return this.#status(params)
      case 'mcp/reconnect':
        return this.#reconnectMcp(params)
      case 'lsp/restart':
        return this.#restartLsp(params)
      case 'background/stop':
        return this.#stopBackground(params)
      case 'memory/list':
      case 'memory/read':
      case 'memory/write':
      case 'memory/delete':
        return this.#memory(method, params)
      case 'skill/list':
        return this.#listSkills(params)
      case 'skill/expand':
        return this.#expandSkill(params)
      default:
        throw new ProtocolFailure('unknown_method', `Unknown method ${printable(method)}.`)
    }
  }

  // ───────────────────────── Methods ─────────────────────────

  async #initialize(params: unknown): Promise<Result<'initialize'>> {
    const input = objectParams(params)
    const { protocolVersion, client } = input
    if (
      typeof protocolVersion !== 'number' ||
      !isRecord(client) ||
      typeof client.name !== 'string' ||
      typeof client.version !== 'string'
    ) {
      throw new ProtocolFailure(
        'invalid_params',
        'initialize needs a numeric protocolVersion and client { name, version }.',
      )
    }
    if (protocolVersion !== PROTOCOL_VERSION) {
      throw new ProtocolFailure(
        'not_initialized',
        `This harness speaks protocol version ${PROTOCOL_VERSION}, the interface asked for ${protocolVersion}.`,
      )
    }
    const { capabilities } = input
    if (capabilities !== undefined && !isRecord(capabilities)) {
      throw new ProtocolFailure('invalid_params', 'initialize: capabilities must be an object.')
    }
    this.#answersQuestions = capabilities?.questions === true
    if (this.#app === undefined) {
      if (this.#initializing) throw new ProtocolFailure('busy', 'initialize is already running.')
      const { cwd, env } = this.#options
      let overrides = this.#options.overrides
      // In read-only permission mode the bash sandbox is read-only too, unless the user turned
      // the sandbox off.
      const { permissions, sandbox } = loadConfig({ cwd, env, overrides }).config
      if (permissions.mode === 'read-only' && sandbox.mode === 'workspace-write') {
        overrides = { ...overrides, sandbox: { ...overrides.sandbox, mode: 'read-only' } }
      }
      this.#initializing = true
      const creating = this.#options.createApp({
        cwd,
        approver: this.#approver,
        questioner: this.#questioner,
        env,
        overrides,
        version: this.#options.version,
      })
      this.#starting = creating.then(
        () => undefined,
        () => undefined,
      )
      try {
        const app = await creating
        this.#app = app
        app.onBackgroundChange(() =>
          this.#notify('background/changed', { background: app.background() }),
        )
        app.onLspChange(() => this.#notify('lsp/changed', { lsp: app.lspStatus() }))
      } finally {
        this.#initializing = false
        this.#starting = undefined
      }
    }
    return this.#serverInfo(this.#app)
  }

  async #listSessions(params: unknown): Promise<Result<'session/list'>> {
    const app = this.#requireApp()
    const { all } = objectParams(params)
    if (all !== undefined && typeof all !== 'boolean') {
      throw new ProtocolFailure('invalid_params', '"all" must be a boolean.')
    }
    // The store compares directories as text; a session saved under a symlinked spelling of this one belongs here too.
    const here = physical(this.#options.cwd)
    const known = new Map<string, boolean>()
    const isHere = (cwd: string): boolean => {
      let same = known.get(cwd)
      if (same === undefined) {
        same = physical(cwd) === here
        known.set(cwd, same)
      }
      return same
    }
    const sessions: SessionSummary[] = []
    for (const meta of await app.sessions.list()) {
      if (meta.kind === 'subagent') continue
      if (all !== true && !isHere(meta.cwd)) continue
      if (this.#session !== undefined && this.#session.meta.id === meta.id) {
        sessions.push(summarize(this.#session.meta, this.#session.events()))
        continue
      }
      try {
        // Opening only reads the log: the writer lock is taken by the first append or by claim().
        const session = await app.sessions.open(meta.id)
        sessions.push(summarize(session.meta, session.events()))
        await session.close()
      } catch (error) {
        const warning = `Session ${printable(meta.id)} is not listed: ${errorMessage(error)}`
        if (!this.#warnings.includes(warning)) this.#warnings.push(warning)
      }
    }
    return { sessions }
  }

  async #openSession(params: unknown): Promise<Result<'session/open'>> {
    const app = this.#requireApp()
    const { id } = objectParams(params)
    if (
      id !== undefined &&
      (typeof id !== 'string' || id === '' || id.length > MAX_SESSION_ID_CHARS)
    ) {
      throw new ProtocolFailure('invalid_params', '"id" must be a session id.')
    }
    if (this.#session !== undefined) {
      throw new ProtocolFailure('busy', 'This process already has an open session.')
    }
    return this.#exclusive('session/open', async () => {
      let session: Session
      if (id === undefined) {
        session = await app.newSession()
      } else {
        session = await app.sessions.open(id)
        try {
          // Tools run in the session's directory, and this App was built for one directory only.
          if (physical(session.meta.cwd) !== physical(this.#options.cwd)) {
            throw new ProtocolFailure(
              'invalid_params',
              'That session belongs to another working directory; start the harness there to open it.',
            )
          }
          // Fail now, not at the first turn, when another process writes this session.
          await session.claim()
        } catch (error) {
          await session.close().catch(() => undefined)
          throw error
        }
      }
      const events = [...session.events()]
      this.#session = this.#announcing(session)
      this.#sent = events.length
      return { session: summarize(session.meta, events), events }
    })
  }

  async #runTurn(params: unknown): Promise<Result<'turn/run'>> {
    const app = this.#requireApp()
    const { input } = objectParams(params)
    if (typeof input !== 'string' || input.trim() === '') {
      throw new ProtocolFailure('invalid_params', '"input" must be a non-empty string.')
    }
    const session = this.#requireSession()
    return this.#exclusive('turn', (signal) =>
      app.run(session, input, {
        signal,
        onEvent: (event) => {
          this.#notify('turn/event', { event })
          this.#flushAppended()
        },
      }),
    )
  }

  async #abortTurn(params: unknown): Promise<Result<'turn/abort'>> {
    objectParams(params)
    if (this.#activity?.kind === 'turn') this.#activity.controller.abort()
    return {}
  }

  async #undo(params: unknown): Promise<Result<'session/undo'>> {
    const app = this.#requireApp()
    objectParams(params)
    const session = this.#requireSession()
    return this.#exclusive('session/undo', async () => {
      const result = await app.undo(session)
      return { files: result === undefined ? null : result.files }
    })
  }

  async #fork(params: unknown): Promise<Result<'session/fork'>> {
    const app = this.#requireApp()
    const { uptoSeq, restoreFiles } = objectParams(params)
    if (uptoSeq !== undefined && (!Number.isSafeInteger(uptoSeq) || (uptoSeq as number) < 0)) {
      throw new ProtocolFailure('invalid_params', '"uptoSeq" must be a non-negative integer.')
    }
    if (restoreFiles !== undefined && typeof restoreFiles !== 'boolean') {
      throw new ProtocolFailure('invalid_params', '"restoreFiles" must be a boolean.')
    }
    if (restoreFiles === true && uptoSeq === undefined) {
      throw new ProtocolFailure('invalid_params', '"restoreFiles" needs "uptoSeq".')
    }
    const session = this.#requireSession()
    return this.#exclusive('session/fork', async () => {
      const cut = uptoSeq as number | undefined
      const files =
        restoreFiles === true && cut !== undefined
          ? await this.#restoreFiles(app, session, cut)
          : null
      const fork = await app.sessions.fork(session.meta.id, cut)
      try {
        return { session: summarize(fork.meta, fork.events()), files }
      } finally {
        // The interface opens the fork in a process of its own.
        await fork.close()
      }
    })
  }

  /**
   * Undoes every turn started after `uptoSeq`, newest first. Refuses before
   * touching a file when one of them cannot be undone: a rewind that leaves
   * part of the later changes in place would look like it worked.
   */
  async #restoreFiles(app: App, session: Session, uptoSeq: number): Promise<string[]> {
    const problem = !app.config.checkpoints.enabled
      ? 'checkpoints are turned off for this project'
      : restoreProblem(session.events(), uptoSeq)
    if (problem !== undefined) {
      throw new HarnessError(
        'rewind_unavailable',
        `The files cannot be put back: ${problem}. Nothing was changed; the conversation alone can still be forked.`,
      )
    }
    const files = new Set<string>()
    for (;;) {
      const target = undoTarget(session.events())
      if (target === undefined || target.seq <= uptoSeq) break
      const result = await app.undo(session)
      const next = undoTarget(session.events())
      if (result === undefined || (next !== undefined && next.seq >= target.seq)) {
        throw new HarnessError(
          'rewind_unavailable',
          'The files could not be put back all the way; no session was created. What was restored so far is in the session log.',
        )
      }
      for (const file of result.files) files.add(file)
    }
    return [...files].sort()
  }

  async #compact(params: unknown): Promise<Result<'session/compact'>> {
    const app = this.#requireApp()
    objectParams(params)
    const session = this.#requireSession()
    return this.#exclusive('session/compact', async (signal) => ({
      compacted: await app.compact(session, signal),
    }))
  }

  async #status(params: unknown): Promise<Result<'status/get'>> {
    const app = this.#requireApp()
    objectParams(params)
    return {
      sandbox: await sandboxInfo(app),
      mcp: app.mcpStatus(),
      lsp: app.lspStatus(),
      background: app.background(),
      warnings: this.#allWarnings(app),
    }
  }

  async #stopBackground(params: unknown): Promise<Result<'background/stop'>> {
    const app = this.#requireApp()
    const { id } = objectParams(params)
    if (typeof id !== 'string' || id === '') {
      throw new ProtocolFailure('invalid_params', '"id" must be the id of a background command.')
    }
    const stopped = await app.stopBackground(id)
    return { stopped, background: app.background() }
  }

  async #reconnectMcp(params: unknown): Promise<Result<'mcp/reconnect'>> {
    const app = this.#requireApp()
    const { server } = objectParams(params)
    if (server !== undefined && typeof server !== 'string') {
      throw new ProtocolFailure('invalid_params', '"server" must be the name of an MCP server.')
    }
    if (server !== undefined && !app.mcpStatus().some((entry) => entry.name === server)) {
      throw new ProtocolFailure('invalid_params', 'No MCP server with that name is configured.')
    }
    const mcp = await app.reconnectMcp(server)
    return { mcp, warnings: this.#allWarnings(app) }
  }

  async #restartLsp(params: unknown): Promise<Result<'lsp/restart'>> {
    const app = this.#requireApp()
    const { server } = objectParams(params)
    if (server !== undefined && typeof server !== 'string') {
      throw new ProtocolFailure('invalid_params', '"server" must be the name of a language server.')
    }
    if (server !== undefined && !app.lspStatus().some((entry) => entry.name === server)) {
      throw new ProtocolFailure(
        'invalid_params',
        'No language server with that name is configured.',
      )
    }
    const lsp = await app.restartLsp(server)
    return { lsp, warnings: this.#allWarnings(app) }
  }

  /** The user's own memory requests: no session, no approval, nothing appended to a log. */
  async #memory(
    method: 'memory/list' | 'memory/read' | 'memory/write' | 'memory/delete',
    params: unknown,
  ): Promise<unknown> {
    const app = this.#requireApp()
    return memoryMethods(app.memory)[method](objectParams(params))
  }

  async #listSkills(params: unknown): Promise<Result<'skill/list'>> {
    const app = this.#requireApp()
    if (Object.keys(objectParams(params)).length > 0) {
      throw new ProtocolFailure('invalid_params', 'skill/list takes no parameters.')
    }
    return { skills: (await app.skills()).map(skillCommand) }
  }

  /** Only builds the text of a turn: nothing runs and nothing is logged until `turn/run` sends it. */
  async #expandSkill(params: unknown): Promise<Result<'skill/expand'>> {
    const app = this.#requireApp()
    const input = objectParams(params)
    for (const key of Object.keys(input)) {
      if (key !== 'name' && key !== 'arguments') {
        throw new ProtocolFailure('invalid_params', `Unknown field ${printable(key)}.`)
      }
    }
    const { name } = input
    const args = input.arguments ?? ''
    if (typeof name !== 'string' || !SKILL_NAME.test(name)) {
      throw new ProtocolFailure('invalid_params', '"name" must be the name of a skill.')
    }
    if (typeof args !== 'string' || args.length > MAX_SKILL_ARGUMENT_CHARS) {
      throw new ProtocolFailure(
        'invalid_params',
        `"arguments" must be a string of at most ${MAX_SKILL_ARGUMENT_CHARS} characters.`,
      )
    }
    const expanded = await app.expandSkill(name, args)
    return { input: expanded.input, skill: skillCommand(expanded.skill) }
  }

  // ───────────────────────── State ─────────────────────────

  #requireApp(): App {
    if (this.#app === undefined) {
      throw new ProtocolFailure('not_initialized', 'Send initialize first.')
    }
    return this.#app
  }

  #requireSession(): Session {
    if (this.#session === undefined) {
      throw new ProtocolFailure('no_session', 'Open a session with session/open first.')
    }
    return this.#session
  }

  /** Runs `work` as the one thing this process does to its session right now. */
  async #exclusive<T>(kind: ActivityKind, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#activity !== undefined) {
      const what = this.#activity.kind === 'turn' ? 'A turn' : this.#activity.kind
      throw new ProtocolFailure('busy', `${what} is running.`)
    }
    if (this.#closing) throw new ProtocolFailure('busy', 'The harness is shutting down.')
    const activity: Activity = { kind, controller: new AbortController() }
    this.#activity = activity
    try {
      return await work(activity.controller.signal)
    } finally {
      this.#activity = undefined
    }
  }

  async #serverInfo(app: App): Promise<ServerInfo> {
    return {
      protocolVersion: PROTOCOL_VERSION,
      version: this.#options.version,
      cwd: this.#options.cwd,
      projectRoot: app.paths.projectRoot,
      provider: { id: app.llm.id, model: app.llm.model, contextWindow: app.llm.contextWindow },
      permissionMode: app.config.permissions.mode,
      sandbox: await sandboxInfo(app),
      mcp: app.mcpStatus(),
      lsp: app.lspStatus(),
      background: app.background(),
      pricing: { ...app.config.pricing },
      checkpoints: app.config.checkpoints.enabled,
      warnings: this.#allWarnings(app),
    }
  }

  #allWarnings(app: App): string[] {
    return [...new Set([...app.warnings, ...this.#warnings])]
  }

  // ───────────────────────── Approvals ─────────────────────────

  #ask(
    request: PermissionRequest,
    verdict: PermissionVerdict,
    signal: AbortSignal,
    origin?: ApprovalOrigin,
  ): Promise<ApprovalAnswer> {
    return new Promise<ApprovalAnswer>((resolveAsk) => {
      // Nobody is there to answer: that is a denial, never an approval.
      if (this.#closing || this.#outputDead || signal.aborted) return resolveAsk(DENY)
      const id = this.#nextRequestId
      this.#nextRequestId += 1
      const settle = (answer: ApprovalAnswer): void => {
        if (!this.#pending.delete(id)) return
        signal.removeEventListener('abort', onAbort)
        resolveAsk(answer)
      }
      const onAbort = (): void => {
        this.#notify('approval/cancelled', { id })
        settle(DENY)
      }
      this.#pending.set(id, settle)
      signal.addEventListener('abort', onAbort, { once: true })
      this.#flushAppended()
      this.#write({
        id,
        method: 'approval/ask',
        params: { request, verdict, ...(origin !== undefined ? { origin } : {}) },
      })
    })
  }

  // ───────────────────────── Questions ─────────────────────────

  /** Puts an `ask_user` question to the interface. An answer here is only text for the model: it approves nothing. */
  #question(question: Question, signal: AbortSignal): Promise<QuestionAnswer> {
    return new Promise<QuestionAnswer>((resolveAsk) => {
      if (!this.#answersQuestions) return resolveAsk({ unavailable: NO_QUESTIONS })
      if (this.#closing || this.#outputDead) return resolveAsk({ unavailable: INTERFACE_GONE })
      if (signal.aborted) return resolveAsk(DECLINED)
      const id = this.#nextRequestId
      this.#nextRequestId += 1
      const settle = (answer: QuestionAnswer): void => {
        if (!this.#questions.delete(id)) return
        signal.removeEventListener('abort', onAbort)
        resolveAsk(answer)
      }
      const onAbort = (): void => {
        this.#notify('question/cancelled', { id })
        settle(DECLINED)
      }
      this.#questions.set(id, settle)
      signal.addEventListener('abort', onAbort, { once: true })
      this.#flushAppended()
      this.#write({ id, method: 'question/ask', params: question })
    })
  }

  #onQuestionAnswered(
    id: number,
    settle: (answer: QuestionAnswer) => void,
    line: Record<string, unknown>,
  ): void {
    if (line.error !== undefined && line.error !== null) return settle(DECLINED)
    const { result } = line
    if (isRecord(result) && result.declined === true) return settle(DECLINED)
    if (isRecord(result) && typeof result.answer === 'string') {
      return settle({ answer: result.answer })
    }
    this.#options.log(`the answer to question ${id} is malformed; treated as declined`)
    settle(DECLINED)
  }

  #onResponse(id: number, line: Record<string, unknown>): void {
    const answered = this.#questions.get(id)
    if (answered !== undefined) return this.#onQuestionAnswered(id, answered, line)
    const settle = this.#pending.get(id)
    if (settle === undefined) {
      this.#options.log(`ignored a response to request ${id}, which is not waiting for one`)
      return
    }
    if (line.error !== undefined && line.error !== null) return settle(DENY)
    const answer = parseAnswer(line.result)
    if (answer === undefined) {
      this.#options.log(`the answer to approval ${id} is malformed; treated as a denial`)
      return settle(DENY)
    }
    settle(answer)
  }

  // ───────────────────────── Output ─────────────────────────

  /**
   * The session as the App gets it: every append is announced at once, so the
   * interface sees an event such as the user message of a turn before the
   * model's first answer, not only at the next loop event.
   */
  #announcing(session: Session): Session {
    return {
      meta: session.meta,
      append: async (body) => {
        const event = await session.append(body)
        this.#flushAppended()
        return event
      },
      events: () => session.events(),
      messages: () => session.messages(),
      claim: () => session.claim(),
      close: () => session.close(),
    }
  }

  /** Sends the events appended to the open session since the last time, in `seq` order. */
  #flushAppended(): void {
    if (this.#session === undefined) return
    const events = this.#session.events()
    if (events.length <= this.#sent) return
    const fresh: SessionEvent[] = events.slice(this.#sent)
    this.#sent = events.length
    this.#notify('session/appended', { events: fresh })
  }

  #notify<N extends keyof ServerNotifications>(method: N, params: ServerNotifications[N]): void {
    this.#write({ method, params })
  }

  #writeError(id: number | null, code: ProtocolErrorCode, message: string): void {
    this.#flushAppended()
    this.#write({ id, error: { code, message } })
  }

  #write(line: object): void {
    if (this.#outputDead) return
    try {
      this.#options.output.write(`${JSON.stringify(line)}\n`)
    } catch (error) {
      this.#outputDead = true
      this.#options.log(`output failed: ${errorMessage(error)}`)
    }
  }

  // ───────────────────────── Shutdown ─────────────────────────

  async #shutdown(): Promise<void> {
    this.#closing = true
    this.#activity?.controller.abort()
    for (const settle of [...this.#pending.values()]) settle(DENY)
    // Not after the wait below: whoever asked for the shutdown may kill this process before it is over.
    const app = this.#app
    const stopping = Promise.allSettled(
      (app?.background() ?? [])
        .filter((each) => each.state === 'running')
        .map((each) => app?.stopBackground(each.id)),
    )
    for (const settle of [...this.#questions.values()]) settle({ unavailable: INTERFACE_GONE })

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
      this.#options.log(
        'a request did not stop in time; closing the session and MCP servers anyway',
      )
    }
    clearTimeout(timer)

    if (this.#session !== undefined) {
      try {
        await this.#session.close()
      } catch (error) {
        this.#options.log(`could not close the session: ${errorMessage(error)}`)
      }
    }
    await stopping
    if (this.#app !== undefined) {
      try {
        await this.#app.close()
      } catch (error) {
        this.#options.log(`could not stop MCP servers: ${errorMessage(error)}`)
      }
    }
  }
}

/** The directory behind `path`, so that a symlinked spelling of the same directory compares equal. */
export function physical(path: string): string {
  try {
    return pathKey(realpathExisting(path))
  } catch {
    return pathKey(resolve(path))
  }
}

const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_SKILL_ARGUMENT_CHARS = 100_000

function skillCommand(skill: Skill): SkillCommand {
  return {
    name: skill.name,
    description: skill.description,
    scope: skill.scope,
    path: skill.path,
    ...(skill.argumentHint !== undefined ? { argumentHint: skill.argumentHint } : {}),
  }
}

function protocolError(error: unknown): ProtocolError {
  if (error instanceof HarnessError) return { code: error.code, message: error.message }
  return { code: 'internal', message: errorMessage(error) }
}

/** `params` as an object; absent params count as empty. */
function objectParams(params: unknown): Record<string, unknown> {
  if (params === undefined || params === null) return {}
  if (!isRecord(params)) throw new ProtocolFailure('invalid_params', 'params must be an object.')
  return params
}

/** An answer of the interface, rebuilt field by field; `undefined` when it is not one. */
export function parseAnswer(raw: unknown): ApprovalAnswer | undefined {
  if (!isRecord(raw)) return undefined
  const { decision, remember, feedback } = raw
  if (decision !== 'allow' && decision !== 'deny') return undefined
  if (remember !== undefined && remember !== 'session' && remember !== 'project') return undefined
  if (feedback !== undefined && typeof feedback !== 'string') return undefined
  return {
    decision,
    ...(remember !== undefined ? { remember } : {}),
    ...(feedback !== undefined ? { feedback: feedback.slice(0, MAX_FEEDBACK_CHARS) } : {}),
  }
}

export function summarize(meta: SessionMeta, events: readonly SessionEvent[]): SessionSummary {
  let title = ''
  for (const event of events) {
    if (event.type === 'message' && event.message.role === 'user') {
      title = firstLine(event.message.content)
      break
    }
  }
  return { meta, title, updatedAt: events.at(-1)?.ts ?? meta.createdAt }
}

function firstLine(text: string): string {
  for (const line of text.split('\n')) {
    const clean = line.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
    if (clean !== '') return Array.from(clean).slice(0, TITLE_CHARS).join('')
  }
  return ''
}

/** The sandbox as it is now; a probe that fails is reported as inactive, never as fine. */
async function sandboxInfo(app: App): Promise<SandboxInfo> {
  const { mode, network, allowedDomains } = app.config.sandbox
  let status: Awaited<ReturnType<App['sandboxStatus']>>
  try {
    status = await app.sandboxStatus()
  } catch (error) {
    status = {
      active: false,
      backend: 'none',
      reason: `status check failed: ${errorMessage(error)}`,
    }
  }
  return {
    active: status.active === true,
    backend: status.backend,
    ...(status.reason !== undefined ? { reason: status.reason } : {}),
    mode,
    network,
    ...(status.active === true && mode !== 'off' && !network
      ? status.networkUnavailable !== undefined
        ? { networkUnavailable: status.networkUnavailable }
        : allowedDomains.length > 0
          ? { allowedDomains: allowedDomains.length }
          : {}
      : {}),
    ...(status.native !== undefined ? { native: status.native } : {}),
  }
}

function printable(text: string): string {
  return JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}…` : text)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
