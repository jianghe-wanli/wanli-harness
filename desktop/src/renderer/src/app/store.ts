import type {
  Connection,
  ConnectionMessage,
  DesktopApi,
  EnvironmentStatus,
  NativeSandboxState,
  PricingState,
  Project,
  SandboxEngine,
  Settings,
  SettingsPatch,
} from '../../../shared/api.ts'
import type { PermissionMode, PricingConfig } from '../../../../../src/core/config.ts'
import type {
  MemoryScopeInfo,
  MemoryScopeName,
  ServerInfo,
  SessionSummary,
  SkillCommand,
} from '../../../../../src/core/protocol.ts'
import type { ApprovalAnswer } from '../../../../../src/core/types.ts'
import {
  messageAction,
  openSession,
  reduce,
  type Action,
  type SessionState,
} from '../state/reduce.ts'
import { modeAfterPlan, planLogged, planNote, planProposed, withPlanNote } from '../state/plan.ts'
import { parseSkillInput } from '../state/skills.ts'
import { isTopicName } from '../state/memory.ts'
import type { Snapshot } from '../state/view.ts'

export const MODES: PermissionMode[] = ['read-only', 'default', 'accept-edits', 'yolo']

/** Plan mode is not a permission mode of its own: it is `read-only` plus a logged note to the model. */
export type DockMode = PermissionMode | 'plan'
/** What the selector in the dock offers, in the order Shift+Tab walks. */
export const DOCK_MODES: DockMode[] = ['plan', ...MODES]

export type Route = { kind: 'home' } | { kind: 'session'; sessionId: string }
export type PaneTab = 'diff' | 'snapshots' | 'usage'
export type Popover = 'mode' | 'project' | 'session' | 'slash'

export interface Live {
  connectionId: string
  projectId: string
  summary: SessionSummary
  state: SessionState
  /** What the process of this connection runs under; absent on Linux. */
  engine?: SandboxEngine
  /** The WSL distribution it runs in; only on the WSL 2 path. */
  distro?: string
}

export interface UndoConfirm {
  sessionId: string
  steps: number
  turn: number
  ts: string
  label: string
}

/** The turn a rewind or fork goes back to, while the person is asked to confirm. */
export interface RewindConfirm {
  sessionId: string
  turn: number
  /** `uptoSeq` of the `session/fork` request. */
  forkSeq: number
  ts: string
  /** What the person typed in that turn; offered again in the input of the new session. */
  user: string
  /** False when the files cannot be put back: only the conversation can be forked. */
  restorable: boolean
  /** Turns from this one on, whose file changes a rewind undoes. */
  turns: number
}

export interface MemoryTarget {
  scope: MemoryScopeName
  /** Absent for `MEMORY.md`. */
  topic?: string
}

/** The memory panel: the files of the user and of one project, and the one being edited. */
export interface MemoryPanel {
  projectId: string
  /** Absent until the first list arrived. */
  scopes?: MemoryScopeInfo[]
  loading: boolean
  /** Why the list could not be loaded. */
  error?: string
  selected?: MemoryTarget
  /** The selected file as the kernel last returned it; `content` is null for a file that does not exist. */
  file?: { content: string | null; revision: string | null }
  /** What the text box holds, once it differs from `file`. */
  draft?: string
  /** A request about the selected file is under way. */
  busy?: 'read' | 'write' | 'delete'
  /** Why the last read, save or delete failed, as the kernel said it. */
  fileError?: string
  /** The delete button was pressed once; the next press deletes. */
  confirmDelete?: boolean
}

export interface AppState {
  boot: 'loading' | 'ready' | 'failed'
  bootError?: string
  env?: EnvironmentStatus
  settings?: Settings
  projects: Project[]
  sessions: Record<string, SessionSummary[]>
  route: Route
  /** Project of the new-session page. */
  projectId?: string
  homeMode?: PermissionMode
  /** Plan mode picked on the new-session page. */
  homePlan?: boolean
  /** Sessions in plan mode, with the permission mode approving the plan goes back to. */
  plans: Record<string, PermissionMode>
  /** The skills that can be run as commands in a connected session, by session id. */
  skills: Record<string, SkillCommand[]>
  /** Connected sessions by session id. */
  live: Record<string, Live>
  /** Session being connected, and what went wrong when it failed. */
  opening?: { sessionId?: string; projectId: string }
  openError?: { sessionId?: string; projectId: string; message: string }
  unread: Record<string, true>
  lastInfo: Record<string, ServerInfo>
  drafts: Record<string, string>
  busy?: 'undo' | 'compact' | 'mode' | 'rewind'
  sidebar: boolean
  pane: boolean
  paneTab: PaneTab
  paneWide: boolean
  terminal: boolean
  popover?: Popover
  settingsOpen: boolean
  /** The native Windows sandbox as the kernel reports it; loaded when the settings open. */
  native?: NativeSandboxState
  /** The notice is on screen, waiting for the user to accept or decline it. */
  nativeNotice?: boolean
  nativeBusy?: boolean
  /** The price dialog is open. */
  pricingOpen?: boolean
  /** The prices of the user configuration as last read, or why they could not be read. */
  pricing?: PricingState | { error: string }
  searchOpen: boolean
  memory?: MemoryPanel
  undoConfirm?: UndoConfirm
  rewindConfirm?: RewindConfirm
  toast?: string
  now: number
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Holds application state and is the only caller of `window.wanli`. */
export class Store {
  state: AppState
  private readonly api: DesktopApi
  private readonly listeners = new Set<() => void>()
  private readonly byConnection = new Map<string, string>()
  /** Messages of connections `connect` has not returned yet. */
  private early: ConnectionMessage[] = []
  private toastTimer: ReturnType<typeof setTimeout> | undefined
  private readonly clock: () => number

  constructor(api: DesktopApi, clock: () => number = Date.now) {
    this.api = api
    this.clock = clock
    this.state = {
      boot: 'loading',
      projects: [],
      sessions: {},
      route: { kind: 'home' },
      live: {},
      plans: {},
      skills: {},
      unread: {},
      lastInfo: {},
      drafts: {},
      sidebar: true,
      pane: true,
      paneTab: 'diff',
      paneWide: false,
      terminal: false,
      settingsOpen: false,
      searchOpen: false,
      now: clock(),
    }
    api.onMessage((message) => this.onMessage(message))
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getState = (): AppState => this.state

  set(patch: Partial<AppState>): void {
    const next = { ...this.state, ...patch }
    for (const key of Object.keys(patch) as (keyof AppState)[]) {
      if (patch[key] === undefined) delete next[key]
    }
    this.state = next
    for (const listener of this.listeners) listener()
  }

  private at(): string {
    return new Date(this.clock()).toISOString()
  }

  tick(): void {
    this.set({ now: this.clock() })
  }

  toast(text: string): void {
    clearTimeout(this.toastTimer)
    this.set({ toast: text })
    this.toastTimer = setTimeout(() => this.set({ toast: undefined }), 2600)
  }

  // ───────── start-up ─────────

  async init(): Promise<void> {
    try {
      const [env, settings] = await Promise.all([this.api.environment(), this.api.getSettings()])
      this.set({ env, settings })
      if (env.ok) await this.loadProjects()
      this.set({ boot: 'ready', bootError: undefined })
    } catch (error) {
      this.set({ boot: 'failed', bootError: messageOf(error) })
    }
  }

  async loadProjects(): Promise<void> {
    const projects = await this.api.listProjects()
    const lists = await Promise.all(
      projects.map((p) => this.api.listSessions(p.id).catch((): SessionSummary[] => [])),
    )
    const sessions: Record<string, SessionSummary[]> = {}
    projects.forEach((p, i) => (sessions[p.id] = lists[i] ?? []))
    const keep = projects.some((p) => p.id === this.state.projectId)
    this.set({ projects, sessions, projectId: keep ? this.state.projectId : projects[0]?.id })
  }

  async refreshSessions(projectId: string): Promise<void> {
    try {
      const list = await this.api.listSessions(projectId)
      this.set({ sessions: { ...this.state.sessions, [projectId]: list } })
    } catch {
      // The sidebar keeps its last list; the next refresh tries again.
    }
  }

  // ───────── connections ─────────

  current(): Live | undefined {
    const route = this.state.route
    return route.kind === 'session' ? this.state.live[route.sessionId] : undefined
  }

  private dispatch(sessionId: string, action: Action): void {
    const live = this.state.live[sessionId]
    if (!live) return
    const state = reduce(live.state, action)
    if (state === live.state) return
    this.set({ live: { ...this.state.live, [sessionId]: { ...live, state } } })
  }

  private onMessage(message: ConnectionMessage): void {
    const sessionId = this.byConnection.get(message.connectionId)
    if (sessionId === undefined) {
      if (this.state.opening) this.early = [...this.early.slice(-500), message]
      return
    }
    this.dispatch(sessionId, messageAction(message, this.at()))
    if (message.kind === 'request') this.showPendingWrite(sessionId)
    if (message.kind === 'closed') this.byConnection.delete(message.connectionId)
  }

  /** The approval card of a write points at the diff on the right: it has to be there. */
  private showPendingWrite(sessionId: string): void {
    const route = this.state.route
    if (route.kind !== 'session' || route.sessionId !== sessionId) return
    if (this.state.live[sessionId]?.state.approvals[0]?.request.kind !== 'write') return
    this.set({ pane: true, paneTab: 'diff', terminal: false })
  }

  private adopt(connection: Connection): Live {
    const live: Live = {
      connectionId: connection.id,
      projectId: connection.projectId,
      summary: connection.session,
      state: openSession(connection),
      ...(connection.engine !== undefined ? { engine: connection.engine } : {}),
      ...(connection.distro !== undefined ? { distro: connection.distro } : {}),
    }
    const id = connection.session.meta.id
    this.byConnection.set(connection.id, id)
    this.set({
      live: { ...this.state.live, [id]: live },
      lastInfo: { ...this.state.lastInfo, [connection.projectId]: connection.info },
    })
    const early = this.early.filter((m) => m.connectionId === connection.id)
    this.early = []
    for (const message of early) this.onMessage(message)
    return this.state.live[id] ?? live
  }

  /** Reads the skills of a session's project again; the composer asks when a command is typed. */
  async loadSkills(sessionId: string): Promise<SkillCommand[]> {
    const live = this.state.live[sessionId]
    if (!live || live.state.closed) return []
    try {
      const { skills } = await this.api.request(live.connectionId, 'skill/list', {})
      this.set({ skills: { ...this.state.skills, [sessionId]: skills } })
      return skills
    } catch {
      // A kernel without skill commands: nothing is offered, and `/name` is sent as typed.
      return []
    }
  }

  /**
   * The input of a turn for what was typed: the skill's message when it names a skill, the text
   * itself otherwise. Throws when the skill cannot be run, so that no turn starts.
   */
  private async skillInput(live: Live, text: string): Promise<string> {
    const typed = parseSkillInput(text)
    if (typed === undefined) return text
    const skills = await this.loadSkills(live.summary.meta.id)
    if (!skills.some((skill) => skill.name === typed.name)) return text
    const { input } = await this.api.request(live.connectionId, 'skill/expand', {
      name: typed.name,
      arguments: typed.args,
    })
    return input
  }

  private async drop(sessionId: string): Promise<void> {
    const live = this.state.live[sessionId]
    if (!live) return
    const rest = { ...this.state.live }
    delete rest[sessionId]
    this.byConnection.delete(live.connectionId)
    this.set({ live: rest })
    if (!live.state.closed) await this.api.disconnect(live.connectionId).catch(() => undefined)
  }

  /** Ends processes nobody looks at and nothing runs in. */
  private sweep(): void {
    const route = this.state.route
    for (const [id, live] of Object.entries(this.state.live)) {
      const selected = route.kind === 'session' && route.sessionId === id
      if (!selected && !live.state.running) void this.drop(id)
    }
  }

  private projectOf(sessionId: string): string | undefined {
    const live = this.state.live[sessionId]
    if (live) return live.projectId
    for (const [projectId, list] of Object.entries(this.state.sessions)) {
      if (list.some((s) => s.meta.id === sessionId)) return projectId
    }
    return undefined
  }

  /** `plan: false` is for leaving plan mode: the session then opens in `mode` whatever its log says. */
  async openSession(
    sessionId: string,
    mode?: PermissionMode,
    project?: string,
    plan = true,
  ): Promise<void> {
    const projectId = this.projectOf(sessionId) ?? project
    if (!projectId) return
    const unread = { ...this.state.unread }
    delete unread[sessionId]
    this.set({
      route: { kind: 'session', sessionId },
      unread,
      popover: undefined,
      searchOpen: false,
      undoConfirm: undefined,
      rewindConfirm: undefined,
      openError: undefined,
    })
    const existing = this.state.live[sessionId]
    if (existing && !existing.state.closed) {
      this.showPendingWrite(sessionId)
      this.sweep()
      return
    }
    if (existing) await this.drop(sessionId)
    this.set({ opening: { sessionId, projectId } })
    try {
      const planning = plan && this.state.plans[sessionId] !== undefined
      const first = planning ? 'read-only' : mode
      let connection = await this.api.connect({
        projectId,
        sessionId,
        ...(first ? { mode: first } : {}),
      })
      // A session whose log says it is in plan mode stays read-only until its plan is approved.
      if (plan && !planning && planLogged(connection.events)) {
        const back = connection.info.permissionMode
        if (back !== 'read-only') {
          await this.api.disconnect(connection.id)
          connection = await this.api.connect({ projectId, sessionId, mode: 'read-only' })
        }
        this.set({ plans: { ...this.state.plans, [sessionId]: back } })
      }
      this.adopt(connection)
      this.set({ opening: undefined })
      this.sweep()
    } catch (error) {
      this.set({
        opening: undefined,
        openError: { sessionId, projectId, message: messageOf(error) },
      })
    }
  }

  goHome(projectId?: string): void {
    this.set({
      route: { kind: 'home' },
      projectId: projectId ?? this.current()?.projectId ?? this.state.projectId,
      popover: undefined,
      searchOpen: false,
      undoConfirm: undefined,
      rewindConfirm: undefined,
      openError: undefined,
    })
    this.sweep()
  }

  /** The permission mode a new session starts in. */
  private startMode(): PermissionMode {
    return this.state.homeMode ?? this.state.settings?.permissionMode ?? 'default'
  }

  mode(): PermissionMode {
    return (
      this.current()?.state.info.permissionMode ??
      this.state.homeMode ??
      this.state.settings?.permissionMode ??
      'default'
    )
  }

  /** What the dock shows as the mode: `plan` while the session is in plan mode. */
  dockMode(): DockMode {
    const live = this.current()
    if (live ? this.state.plans[live.summary.meta.id] !== undefined : this.state.homePlan) {
      return 'plan'
    }
    return this.mode()
  }

  /** The mode approving the plan of the open session switches to; `undefined` outside plan mode. */
  planBack(): PermissionMode | undefined {
    const live = this.current()
    const back = live ? this.state.plans[live.summary.meta.id] : undefined
    return back === undefined ? undefined : modeAfterPlan(back)
  }

  /** Leaves plan mode without approving: back to the very mode it was entered from, read-only included. */
  async leavePlan(): Promise<void> {
    const live = this.current()
    const back = live ? this.state.plans[live.summary.meta.id] : undefined
    if (back !== undefined) await this.setMode(back)
  }

  /** True when the open session is in plan mode and the model has answered: there is a plan to approve. */
  planReady(): boolean {
    const live = this.current()
    if (!live || this.state.plans[live.summary.meta.id] === undefined) return false
    return !live.state.running && !live.state.closed && planProposed(live.state.log)
  }

  private setPlan(sessionId: string, back: PermissionMode | undefined): void {
    const plans = { ...this.state.plans }
    if (back === undefined) delete plans[sessionId]
    else plans[sessionId] = back
    this.set({ plans })
  }

  /** Reconnects the session in `mode`; false when the session did not come back in that mode. */
  /** WSL 2 and native Windows keep separate sessions: one cannot be reopened in the other. */
  private elsewhere(live: Live | undefined): boolean {
    const engine = this.state.settings?.sandboxEngine
    if (live?.engine === undefined || engine === undefined || live.engine === engine) return false
    const name = (e: SandboxEngine): string => (e === 'native' ? '原生 MXC' : 'WSL 2')
    this.toast(
      `这个会话属于 ${name(live.engine)}，现在的沙箱引擎是 ${name(engine)}。请新建会话，或在设置里改回 ${name(live.engine)}。`,
    )
    return true
  }

  private async switchMode(live: Live, mode: PermissionMode): Promise<boolean> {
    const id = live.summary.meta.id
    if ((mode !== live.state.info.permissionMode || live.state.closed) && this.elsewhere(live)) {
      return false
    }
    if (mode !== live.state.info.permissionMode || live.state.closed) {
      this.set({ busy: 'mode' })
      await this.drop(id)
      await this.openSession(id, mode, live.projectId, false)
      this.set({ busy: undefined })
    }
    const next = this.state.live[id]
    return next !== undefined && !next.state.closed && next.state.info.permissionMode === mode
  }

  /**
   * With a session open: reconnects it in `mode`, which only works between turns.
   * `plan` reconnects it read-only and remembers the mode it had.
   */
  async setMode(mode: DockMode): Promise<void> {
    this.set({ popover: undefined })
    const live = this.current()
    if (!live) {
      if (mode === 'plan') this.set({ homePlan: true })
      else this.set({ homeMode: mode, homePlan: false })
      return
    }
    const id = live.summary.meta.id
    const back = this.state.plans[id]
    const now = live.state.closed ? undefined : live.state.info.permissionMode
    if (mode === 'plan' ? back !== undefined && now === 'read-only' : !back && now === mode) return
    if (live.state.running) {
      this.toast('回合进行中，结束或停止后才能切换权限模式')
      return
    }
    if (mode === 'plan') {
      // Refused before it is marked: a session that cannot be reconnected must not be left planning.
      if (now !== 'read-only' && this.elsewhere(live)) return
      // Marked first: a session that fails to come back read-only is then still treated as planning.
      this.setPlan(id, back ?? live.state.info.permissionMode)
      await this.switchMode(live, 'read-only')
      return
    }
    if (await this.switchMode(live, mode)) this.setPlan(id, undefined)
  }

  cycleMode(): void {
    const next =
      DOCK_MODES[(DOCK_MODES.indexOf(this.dockMode()) + 1) % DOCK_MODES.length] ?? 'default'
    void this.setMode(next)
  }

  /** Approves the plan: back to the mode plan mode was entered from, and the model is told to carry it out. */
  async approvePlan(): Promise<void> {
    const live = this.current()
    const mode = this.planBack()
    if (!live || mode === undefined || this.state.busy) return
    if (!this.planReady()) {
      this.toast('还没有可以批准的计划')
      return
    }
    if (!(await this.switchMode(live, mode))) return
    this.setPlan(live.summary.meta.id, undefined)
    await this.run('', true)
  }

  async reconnect(): Promise<void> {
    const route = this.state.route
    if (route.kind !== 'session') return
    const live = this.state.live[route.sessionId]
    // A session started a moment ago is not in the listed sessions yet; its connection knows the project.
    const projectId = live?.projectId
    if (this.elsewhere(live)) return
    await this.drop(route.sessionId)
    await this.openSession(route.sessionId, live?.state.info.permissionMode, projectId)
  }

  // ───────── turns ─────────

  async send(text: string): Promise<void> {
    const input = text.trim()
    if (!input) return
    if (input === '/undo') {
      this.askUndo(1)
      return
    }
    if (input === '/compact') return this.compact()
    if (input === '/plan') return this.setMode('plan')
    if (input === '/go') return this.approvePlan()
    await this.run(input, false)
  }

  /** Runs a turn. The plan note the log is missing, if any, goes out at the end of the message. */
  private async run(text: string, approved: boolean): Promise<void> {
    let live = this.current()
    if (!live) {
      const projectId = this.state.projectId
      if (this.state.route.kind !== 'home' || !projectId || this.state.opening) return
      this.set({ opening: { projectId }, openError: undefined })
      try {
        const plan = this.state.homePlan === true
        const mode = plan ? 'read-only' : this.state.homeMode
        live = this.adopt(await this.api.connect({ projectId, ...(mode ? { mode } : {}) }))
        if (plan) this.setPlan(live.summary.meta.id, this.startMode())
        this.set({
          opening: undefined,
          homeMode: undefined,
          homePlan: undefined,
          route: { kind: 'session', sessionId: live.summary.meta.id },
        })
      } catch (error) {
        this.set({ opening: undefined, openError: { projectId, message: messageOf(error) } })
        throw error
      }
    }
    if (live.state.running || live.state.closed) return
    const id = live.summary.meta.id
    const { connectionId, projectId } = live
    const plan = this.state.plans[id] !== undefined
    // Safety does not rest on the note: a session marked as planning must actually be read-only.
    if (plan && live.state.info.permissionMode !== 'read-only') {
      this.toast('计划模式需要只读连接，请重新选择计划模式')
      return
    }
    let body = text
    // Anything else starts its turn at once, without a round trip to the kernel.
    if (!approved && parseSkillInput(text) !== undefined) {
      try {
        body = await this.skillInput(live, text)
      } catch (error) {
        this.toast(`没有运行技能：${messageOf(error)}`)
        throw error
      }
      // The session may have changed while the skill was read.
      live = this.state.live[id] ?? live
      if (live.state.running || live.state.closed) return
    }
    const input = withPlanNote(
      body,
      planNote(live.state.log, { plan, mode: live.state.info.permissionMode, approved }),
    )
    if (input === '') return
    this.dispatch(id, { type: 'turn_started', input, at: this.at() })
    try {
      const result = await this.api.request(connectionId, 'turn/run', { input })
      this.dispatch(id, { type: 'turn_finished', reason: result.reason })
    } catch (error) {
      this.dispatch(id, { type: 'turn_finished', error: messageOf(error) })
    }
    const route = this.state.route
    if (!(route.kind === 'session' && route.sessionId === id)) {
      this.set({ unread: { ...this.state.unread, [id]: true } })
      this.sweep()
    }
    this.set({ now: this.clock() })
    await this.refreshSessions(projectId)
  }

  async abort(): Promise<void> {
    const live = this.current()
    if (!live?.state.running) return
    try {
      await this.api.request(live.connectionId, 'turn/abort', {})
    } catch (error) {
      this.dispatch(live.summary.meta.id, { type: 'error', message: messageOf(error) })
    }
  }

  async answer(requestId: number, answer: ApprovalAnswer): Promise<void> {
    const live = this.current()
    if (!live) return
    const id = live.summary.meta.id
    try {
      await this.api.answer(live.connectionId, requestId, answer)
      this.dispatch(id, { type: 'approval_answered', requestId })
      this.showPendingWrite(id)
    } catch (error) {
      this.dispatch(id, { type: 'error', message: `批准结果没有送达：${messageOf(error)}` })
    }
  }

  /** Answers an `ask_user` question; `undefined` declines it. */
  async answerQuestion(requestId: number, answer: string | undefined): Promise<void> {
    const live = this.current()
    if (!live) return
    const id = live.summary.meta.id
    try {
      await this.api.answerQuestion(
        live.connectionId,
        requestId,
        answer === undefined ? { declined: true } : { answer },
      )
      this.dispatch(id, { type: 'question_closed', requestId })
    } catch (error) {
      this.dispatch(id, { type: 'error', message: `回答没有送达：${messageOf(error)}` })
    }
  }

  /** Opens confirmation before reverting workspace files via `session/undo`. */
  askUndo(steps = 1, snapshot?: Snapshot): void {
    this.set({ popover: undefined })
    const live = this.current()
    if (!live || live.state.running || live.state.closed || this.state.busy) return
    if (!live.state.view.canUndo) {
      this.toast(
        live.state.info.checkpoints ? '没有可以撤销的回合' : '这个项目没有开启快照，无法撤销',
      )
      return
    }
    const count = Math.max(1, Math.floor(steps))
    const target =
      snapshot ??
      live.state.view.snapshots.find((s) => !s.undone && s.steps === count) ??
      live.state.view.snapshots.find((s) => !s.undone)
    if (!target || target.undone) return
    this.set({
      undoConfirm: {
        sessionId: live.summary.meta.id,
        steps: target.steps,
        turn: target.turn,
        ts: target.ts,
        label: target.label,
      },
    })
  }

  cancelUndo(): void {
    if (this.state.undoConfirm) this.set({ undoConfirm: undefined })
  }

  async confirmUndo(): Promise<void> {
    const target = this.state.undoConfirm
    if (!target) return
    this.set({ undoConfirm: undefined })
    const live = this.current()
    if (!live || live.summary.meta.id !== target.sessionId) return
    await this.undo(target.steps)
  }

  /** `session/undo` goes back one turn; `steps` repeats it. */
  async undo(steps: number): Promise<void> {
    const live = this.current()
    if (!live || live.state.running || live.state.closed || this.state.busy) return
    if (!live.state.view.canUndo) {
      this.toast(
        live.state.info.checkpoints ? '没有可以撤销的回合' : '这个项目没有开启快照，无法撤销',
      )
      return
    }
    this.set({ busy: 'undo' })
    let files = 0
    let done = 0
    try {
      for (let i = 0; i < steps; i++) {
        const result = await this.api.request(live.connectionId, 'session/undo', {})
        if (result.files === null) break
        files += result.files.length
        done++
      }
      this.toast(done === 0 ? '没有可以恢复的快照' : `已恢复 ${files} 个文件`)
    } catch (error) {
      this.dispatch(live.summary.meta.id, {
        type: 'error',
        message: `恢复失败：${messageOf(error)}`,
      })
    }
    this.set({ busy: undefined })
  }

  /** Opens confirmation before going back to before turn `index` in a fork of this session. */
  askRewind(index: number): void {
    this.set({ popover: undefined })
    const live = this.current()
    if (!live || live.state.running || live.state.closed || this.state.busy) return
    const turns = live.state.view.turns
    const turn = turns.find((t) => t.index === index)
    if (!turn || turn.forkSeq === undefined) return
    this.set({
      undoConfirm: undefined,
      rewindConfirm: {
        sessionId: live.summary.meta.id,
        turn: turn.index,
        forkSeq: turn.forkSeq,
        ts: turn.startedAt,
        user: turn.user,
        restorable: turn.restorable,
        turns: turns.filter((t) => t.index >= turn.index && !t.undone).length,
      },
    })
  }

  cancelRewind(): void {
    if (this.state.rewindConfirm) this.set({ rewindConfirm: undefined })
  }

  /**
   * `session/fork`, then opens the new session. With `restoreFiles` the harness
   * first undoes the later turns; it refuses, changing nothing, when it cannot.
   * The session the fork was taken from stays as it is, in the sidebar.
   */
  async confirmRewind(restoreFiles: boolean): Promise<void> {
    const target = this.state.rewindConfirm
    if (!target) return
    this.set({ rewindConfirm: undefined })
    const live = this.current()
    if (!live || live.summary.meta.id !== target.sessionId) return
    if (live.state.running || live.state.closed || this.state.busy) return
    if (restoreFiles && !target.restorable) return
    this.set({ busy: 'rewind' })
    try {
      const result = await this.api.request(live.connectionId, 'session/fork', {
        uptoSeq: target.forkSeq,
        ...(restoreFiles ? { restoreFiles: true } : {}),
      })
      const id = result.session.meta.id
      if (this.state.drafts[id] === undefined && target.user !== '') this.setDraft(id, target.user)
      await this.refreshSessions(live.projectId)
      this.set({ busy: undefined })
      // The fork of a planning session keeps planning, wherever it was cut, with the same mode to go back to.
      const back = this.state.plans[live.summary.meta.id]
      if (back !== undefined) this.setPlan(id, back)
      await this.openSession(id, live.state.info.permissionMode, live.projectId)
      this.toast(
        result.files === null
          ? '已分叉到新会话，文件保持现状'
          : `已回退到回合 ${target.turn} 之前，恢复了 ${result.files.length} 个文件`,
      )
    } catch (error) {
      this.set({ busy: undefined })
      this.dispatch(live.summary.meta.id, {
        type: 'error',
        message: `${restoreFiles ? '回退' : '分叉'}失败：${messageOf(error)}`,
      })
    }
  }

  async compact(): Promise<void> {
    const live = this.current()
    if (!live || live.state.running || live.state.closed || this.state.busy) return
    this.set({ busy: 'compact' })
    try {
      const result = await this.api.request(live.connectionId, 'session/compact', {})
      this.toast(result.compacted ? '已压缩较早的对话' : '对话还不长，不需要压缩')
    } catch (error) {
      this.dispatch(live.summary.meta.id, {
        type: 'error',
        message: `压缩失败：${messageOf(error)}`,
      })
    }
    this.set({ busy: undefined })
  }

  async refreshStatus(): Promise<void> {
    const live = this.current()
    if (!live || live.state.closed) return
    try {
      const status = await this.api.request(live.connectionId, 'status/get', {})
      this.dispatch(live.summary.meta.id, { type: 'status', status })
      const info = this.state.live[live.summary.meta.id]?.state.info
      if (info) this.set({ lastInfo: { ...this.state.lastInfo, [live.projectId]: info } })
    } catch (error) {
      this.toast(`读取状态失败：${messageOf(error)}`)
    }
  }

  /** Has the harness reconnect one MCP server; the session and a running turn are left alone. */
  async reconnectMcp(server: string): Promise<void> {
    const live = this.current()
    if (!live || live.state.closed) return
    const sessionId = live.summary.meta.id
    try {
      const status = await this.api.request(live.connectionId, 'mcp/reconnect', { server })
      this.dispatch(sessionId, { type: 'status', status })
      const info = this.state.live[sessionId]?.state.info
      if (info) this.set({ lastInfo: { ...this.state.lastInfo, [live.projectId]: info } })
      const now = status.mcp.find((entry) => entry.name === server)
      if (now?.state === 'failed') {
        this.toast(`MCP 服务器 ${server} 仍然连接失败：${now.error ?? '未知原因'}`)
      }
    } catch (error) {
      this.toast(`重新连接 MCP 服务器失败：${messageOf(error)}`)
    }
  }

  /** Has the harness stop one language server and start it again; the session and a running turn are left alone. */
  async restartLsp(server: string): Promise<void> {
    const live = this.current()
    if (!live || live.state.closed) return
    const sessionId = live.summary.meta.id
    try {
      const status = await this.api.request(live.connectionId, 'lsp/restart', { server })
      this.dispatch(sessionId, { type: 'status', status })
      const info = this.state.live[sessionId]?.state.info
      if (info) this.set({ lastInfo: { ...this.state.lastInfo, [live.projectId]: info } })
      const now = status.lsp.find((entry) => entry.name === server)
      if (now?.state === 'failed') {
        this.toast(`语言服务器 ${server} 仍然启动失败：${now.error ?? '未知原因'}`)
      }
    } catch (error) {
      this.toast(`重启语言服务器失败：${messageOf(error)}`)
    }
  }

  /** Stops one background command of the open session, on the user's click. */
  async stopBackground(id: string): Promise<void> {
    const live = this.current()
    if (!live || live.state.closed) return
    try {
      const result = await this.api.request(live.connectionId, 'background/stop', { id })
      this.dispatch(live.summary.meta.id, {
        type: 'status',
        status: { background: result.background },
      })
      if (!result.stopped) this.toast('这个后台命令已经结束。')
    } catch (error) {
      this.toast(`停止后台命令失败：${messageOf(error)}`)
    }
  }

  dismissError(): void {
    const live = this.current()
    if (live) this.dispatch(live.summary.meta.id, { type: 'error', message: undefined })
    this.set({ openError: undefined })
  }

  // ───────── settings, projects ─────────

  async saveSettings(patch: SettingsPatch, apiKey?: string): Promise<boolean> {
    const before = this.state.settings
    try {
      // The settings go first: they are checked as a whole and, unlike a replaced key, can be put back.
      await this.api.setSettings(patch)
      if (apiKey !== undefined) {
        try {
          await this.api.setApiKey(apiKey, patch.provider?.api)
        } catch (error) {
          if (before) {
            const { hasApiKey: _, savedApiKeys: _saved, ...previous } = before
            // The key failure below is the one reported; a failed put-back leaves what the dialog shows.
            await this.api.setSettings({ wslDistro: undefined, ...previous }).catch(() => {})
          }
          throw error
        }
      }
      this.set({ settings: await this.api.getSettings() })
      return true
    } catch (error) {
      this.toast(`保存失败：${messageOf(error)}`)
      return false
    }
  }

  // ───────── long-term memory ─────────

  /** Opens the memory panel for a project and shows its `MEMORY.md` of the user scope first. */
  async openMemory(projectId = this.memoryProject()): Promise<void> {
    if (projectId === undefined) {
      this.toast('先添加一个项目')
      return
    }
    if (this.memoryDirty()) {
      this.toast('有未保存的改动：先保存或放弃')
      return
    }
    this.set({ memory: { projectId, loading: true }, popover: undefined })
    await this.refreshMemory()
    const panel = this.state.memory
    if (panel?.projectId === projectId && panel.scopes && !panel.selected) {
      await this.selectMemory({ scope: 'user' })
    }
  }

  private memoryProject(): string | undefined {
    return this.current()?.projectId ?? this.state.projectId ?? this.state.projects[0]?.id
  }

  /** False while there are unsaved edits; the panel then stays as it is. */
  closeMemory(): boolean {
    if (this.memoryDirty()) {
      this.toast('有未保存的改动：先保存或放弃')
      return false
    }
    this.set({ memory: undefined })
    return true
  }

  memoryDirty(): boolean {
    const panel = this.state.memory
    return panel?.draft !== undefined && panel.draft !== (panel.file?.content ?? '')
  }

  /**
   * Applies the answer of a request to the panel as it is now. An answer about
   * a file is dropped when another file was selected or the panel was closed
   * meanwhile; one about the list only needs the same project.
   */
  private patchMemory(panel: MemoryPanel, patch: Partial<MemoryPanel>, list = false): boolean {
    const now = this.state.memory
    if (!now || now.projectId !== panel.projectId) return false
    if (!list && now.selected !== panel.selected) return false
    const next = { ...now, ...patch }
    for (const key of Object.keys(patch) as (keyof MemoryPanel)[]) {
      if (patch[key] === undefined) delete next[key]
    }
    this.set({ memory: next })
    return true
  }

  async refreshMemory(): Promise<void> {
    const panel = this.state.memory
    if (!panel) return
    this.patchMemory(panel, { loading: true }, true)
    try {
      const { scopes } = await this.api.memory(panel.projectId, 'memory/list', {})
      this.patchMemory(panel, { scopes, loading: false, error: undefined }, true)
    } catch (error) {
      this.patchMemory(panel, { loading: false, error: messageOf(error) }, true)
    }
  }

  async selectMemory(target: MemoryTarget): Promise<void> {
    let panel = this.state.memory
    if (!panel || panel.busy === 'write' || panel.busy === 'delete') return
    if (this.memoryDirty()) {
      this.toast('有未保存的改动：先保存或放弃')
      return
    }
    panel = { projectId: panel.projectId, loading: panel.loading, selected: target, busy: 'read' }
    if (this.state.memory?.scopes) panel.scopes = this.state.memory.scopes
    this.set({ memory: panel })
    try {
      const file = await this.api.memory(panel.projectId, 'memory/read', target)
      this.patchMemory(panel, { file, busy: undefined })
    } catch (error) {
      this.patchMemory(panel, { busy: undefined, fileError: messageOf(error) })
    }
  }

  /** Starts a topic file that exists only once it is saved. */
  newMemoryTopic(scope: MemoryScopeName, name: string): boolean {
    const panel = this.state.memory
    const topic = name.trim()
    if (!panel || panel.busy) return false
    if (!isTopicName(topic)) {
      this.toast('主题名只能用小写字母、数字和连字符，以字母或数字开头')
      return false
    }
    if (this.memoryDirty()) {
      this.toast('有未保存的改动：先保存或放弃')
      return false
    }
    if (panel.scopes?.find((s) => s.scope === scope)?.topics.some((t) => t.slug === topic)) {
      void this.selectMemory({ scope, topic })
      return true
    }
    const next: MemoryPanel = {
      projectId: panel.projectId,
      loading: panel.loading,
      selected: { scope, topic },
      file: { content: null, revision: null },
      draft: `# ${topic}\n\n`,
    }
    if (panel.scopes) next.scopes = panel.scopes
    this.set({ memory: next })
    return true
  }

  setMemoryDraft(text: string): void {
    const panel = this.state.memory
    if (!panel?.file || panel.busy) return
    this.patchMemory(panel, { draft: text, confirmDelete: undefined })
  }

  discardMemoryDraft(): void {
    const panel = this.state.memory
    if (!panel || panel.busy) return
    this.patchMemory(panel, { draft: undefined, fileError: undefined, confirmDelete: undefined })
  }

  discardDeleteConfirm(): void {
    const panel = this.state.memory
    if (panel?.confirmDelete) this.patchMemory(panel, { confirmDelete: undefined })
  }

  /** Saves the text box as the whole file, unless the file changed since it was loaded. */
  async saveMemory(): Promise<void> {
    let panel = this.state.memory
    if (!panel?.selected || !panel.file || panel.busy || !this.memoryDirty()) return
    const content = panel.draft ?? ''
    const { selected, file } = panel
    panel = { ...panel, busy: 'write' }
    delete panel.fileError
    delete panel.confirmDelete
    this.set({ memory: panel })
    try {
      await this.api.memory(panel.projectId, 'memory/write', {
        ...selected,
        content,
        ifRevision: file.revision,
      })
      // Read back: the kernel may have normalised the text, and the list has new numbers.
      const saved = await this.api.memory(panel.projectId, 'memory/read', selected)
      if (!this.patchMemory(panel, { file: saved, draft: undefined, busy: undefined })) return
      this.toast('已保存，新会话开始使用')
      await this.refreshMemory()
    } catch (error) {
      this.patchMemory(panel, { busy: undefined, fileError: messageOf(error) })
    }
  }

  /** The first call arms the button, the second deletes the selected file. */
  async deleteMemory(): Promise<void> {
    let panel = this.state.memory
    if (!panel?.selected || !panel.file || panel.file.revision === null || panel.busy) return
    if (!panel.confirmDelete) {
      this.patchMemory(panel, { confirmDelete: true })
      return
    }
    const { selected, file } = panel
    panel = { ...panel, busy: 'delete' }
    delete panel.fileError
    delete panel.confirmDelete
    this.set({ memory: panel })
    try {
      await this.api.memory(panel.projectId, 'memory/delete', {
        ...selected,
        ifRevision: file.revision,
      })
      const cleared: Partial<MemoryPanel> = { draft: undefined, busy: undefined }
      if (selected.topic === undefined) cleared.file = { content: null, revision: null }
      else Object.assign(cleared, { selected: undefined, file: undefined })
      if (!this.patchMemory(panel, cleared)) return
      this.toast('已删除，新会话不再包含它')
      await this.refreshMemory()
      if (selected.topic !== undefined) await this.selectMemory({ scope: selected.scope })
    } catch (error) {
      this.patchMemory(panel, { busy: undefined, fileError: messageOf(error) })
    }
  }

  // ───────── prices ─────────

  /** Opens the price dialog and reads the prices the kernel has now. */
  async openPricing(): Promise<void> {
    this.set({ pricingOpen: true, pricing: undefined })
    try {
      const pricing = await this.api.getPricing()
      if (this.state.pricingOpen) this.set({ pricing })
    } catch (error) {
      if (this.state.pricingOpen) this.set({ pricing: { error: messageOf(error) } })
    }
  }

  /** Saves the prices to the user configuration and prices what open sessions used with them. */
  async savePricing(pricing: PricingConfig): Promise<boolean> {
    const loaded = this.state.pricing
    if (loaded === undefined || 'error' in loaded) return false
    let saved: PricingState
    try {
      saved = await this.api.setPricing(pricing, {
        ...(loaded.engine === undefined ? {} : { engine: loaded.engine }),
        ...(loaded.distro === undefined ? {} : { distro: loaded.distro }),
      })
    } catch (error) {
      this.toast(`保存失败：${messageOf(error)}`)
      return false
    }
    if (this.state.pricingOpen) this.set({ pricing: saved })
    // Native Windows and every WSL distribution have a user configuration each: only the sessions of this one change.
    const mine = (live: Live): boolean =>
      live.engine === saved.engine && live.distro === saved.distro
    for (const live of Object.values(this.state.live)) {
      if (!mine(live)) continue
      this.dispatch(live.summary.meta.id, { type: 'pricing', pricing: saved.pricing })
    }
    const lastInfo = { ...this.state.lastInfo }
    for (const live of Object.values(this.state.live)) {
      if (mine(live)) lastInfo[live.projectId] = live.state.info
    }
    this.set({ lastInfo })
    return true
  }

  // ───────── native Windows sandbox ─────────

  async loadNative(): Promise<void> {
    try {
      this.set({ native: await this.api.nativeSandbox() })
    } catch (error) {
      this.set({
        native: {
          available: false,
          unavailable: messageOf(error),
          acknowledged: false,
          notice: '',
        },
      })
    }
  }

  /**
   * Chooses what confines commands on Windows. Native is never chosen without the notice: an
   * unacknowledged one is shown first and `acceptNativeNotice` finishes the choice.
   */
  async chooseEngine(engine: SandboxEngine): Promise<void> {
    if (this.state.nativeBusy || this.state.settings?.sandboxEngine === engine) return
    if (engine === 'native') {
      if (this.state.native === undefined) await this.loadNative()
      const native = this.state.native
      if (!native?.available) {
        this.toast(native?.unavailable ?? '原生沙箱在这台电脑上不可用')
        return
      }
      if (!native.acknowledged) {
        this.set({ nativeNotice: true })
        return
      }
    }
    await this.applyEngine(engine)
  }

  async acceptNativeNotice(): Promise<void> {
    if (this.state.nativeBusy) return
    this.set({ nativeBusy: true })
    try {
      const native = await this.api.acknowledgeNativeSandbox()
      this.set({ native })
      if (!native.acknowledged) {
        this.set({ nativeBusy: undefined })
        this.toast('没有开启原生模式：告知没有被确认')
        return
      }
      this.set({ nativeBusy: undefined, nativeNotice: undefined })
      await this.applyEngine('native')
    } catch (error) {
      this.set({ nativeBusy: undefined })
      this.toast(`没有开启原生模式：${messageOf(error)}`)
    }
  }

  /** Withdraws the acknowledgement; the main process puts the engine back to WSL 2 with it. */
  async revokeNative(): Promise<void> {
    if (this.state.nativeBusy) return
    this.set({ nativeBusy: true })
    try {
      const native = await this.api.revokeNativeSandbox()
      this.set({ native, settings: await this.api.getSettings() })
      await this.refreshEnvironment()
      this.toast('已撤回确认，沙箱引擎是 WSL 2')
    } catch (error) {
      this.toast(`撤回失败：${messageOf(error)}`)
    } finally {
      this.set({ nativeBusy: undefined })
    }
  }

  private async applyEngine(engine: SandboxEngine): Promise<void> {
    this.set({ nativeBusy: true })
    try {
      await this.api.setSettings({ sandboxEngine: engine })
      this.set({ settings: await this.api.getSettings() })
      await this.refreshEnvironment()
      // Each engine lists its own sessions.
      if (this.state.env?.ok) await this.loadProjects()
      const open = Object.values(this.state.live).some((live) => !live.state.closed)
      this.toast(
        `${engine === 'native' ? '已开启原生 MXC 沙箱' : '已改回 WSL 2，原生模式的确认仍然保留'}${open ? '；已打开的会话留在原来的引擎里，新会话用新的引擎' : ''}`,
      )
    } catch (error) {
      this.toast(`没有切换沙箱引擎：${messageOf(error)}`)
    } finally {
      this.set({ nativeBusy: undefined })
    }
  }

  private async refreshEnvironment(): Promise<void> {
    const had = this.state.env?.ok === true
    const env = await this.api.environment()
    this.set({ env })
    if (env.ok && !had) await this.loadProjects()
  }

  async addProject(): Promise<void> {
    try {
      const project = await this.api.addProject()
      if (!project) return
      await this.loadProjects()
      this.goHome(project.id)
    } catch (error) {
      this.toast(`添加项目失败：${messageOf(error)}`)
    }
  }

  async removeProject(projectId: string): Promise<void> {
    const running = Object.values(this.state.live).some(
      (l) => l.projectId === projectId && l.state.running,
    )
    if (running) {
      this.toast('这个项目里还有回合在运行')
      return
    }
    try {
      for (const [id, live] of Object.entries(this.state.live)) {
        if (live.projectId === projectId) await this.drop(id)
      }
      await this.api.removeProject(projectId)
      const current = this.current()
      await this.loadProjects()
      if (!current) this.goHome()
    } catch (error) {
      this.toast(`移除项目失败：${messageOf(error)}`)
    }
  }

  async recheckEnvironment(): Promise<void> {
    this.set({ boot: 'loading' })
    await this.init()
  }

  windowControl(action: 'minimize' | 'toggle-maximize' | 'close'): void {
    void this.api.windowControl(action).catch(() => undefined)
  }

  async copy(text: string, done = '已复制'): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      this.toast(done)
    } catch {
      this.toast('复制失败')
    }
  }

  setDraft(key: string, text: string): void {
    this.set({ drafts: { ...this.state.drafts, [key]: text } })
  }
}
