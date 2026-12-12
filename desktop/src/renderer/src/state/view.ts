import type { ServerInfo } from '../../../../../src/core/protocol.ts'
import type {
  AgentEvent,
  ApprovalAnswer,
  ApprovalOrigin,
  DiagnosticsRun,
  PermissionRequest,
  PermissionVerdict,
  SessionEvent,
  ToolCall,
  TurnEndReason,
  Usage,
} from '../../../../../src/core/types.ts'
import { parseDiff, type ParsedDiff } from './diff.ts'
import { relativePath } from './format.ts'
import { splitPlanNote, type PlanMark } from './plan.ts'
import { splitSkillCommand } from './skills.ts'
import { parseTodoArgs, TODO_NOTE_HEAD, TODO_TOOL_NAME, todosDone, type TodoItem } from './todos.ts'

export type ToolKind =
  'bash' | 'read' | 'glob' | 'grep' | 'edit' | 'write' | 'task' | 'mcp' | 'other'

export interface SubView {
  agent: string
  readOnly: boolean
  steps: number
  tokens: number
  rows: ToolRow[]
  /** Text the subagent is producing right now. */
  stream: string
}

export interface ToolRow {
  id: string
  kind: ToolKind
  /** Verb before the code part: 读取, 编辑… Empty for commands. */
  label: string
  /** The command, path or pattern. */
  code: string
  state: 'queued' | 'running' | 'waiting' | 'done' | 'error' | 'interrupted'
  summary?: string
  tone?: 'ok' | 'bad'
  added?: number
  removed?: number
  approval?: 'approved' | 'denied' | 'blocked'
  durationMs?: number
  /** Arguments as the model wrote them, pretty-printed when they are JSON. */
  args: string
  output?: string
  /** What language servers said about the file after this write or edit, as the log records it. */
  diagnostics?: DiagnosticsRun[]
  sub?: SubView
}

export type Item =
  | { kind: 'think'; key: string; text: string; live: boolean }
  | { kind: 'text'; key: string; text: string; live: boolean }
  | { kind: 'tools'; key: string; rows: ToolRow[]; header?: string }
  | { kind: 'notice'; key: string; tone: 'info' | 'bad'; text: string }

export interface FileChange {
  path: string
  added: number
  removed: number
  diffs: ParsedDiff[]
  /** Shown by a pending approval; nothing is on disk yet. */
  pending: boolean
  /** Why there is no diff to show, when there is none. */
  note?: string
}

export interface CommandRun {
  id: string
  command: string
  output: string
  failed: boolean
  durationMs?: number
}

export interface TurnView {
  key: string
  /** 1-based. */
  index: number
  /** What the person typed, without the plan note the interface added after it. */
  user: string
  /** Set when this message turned plan mode on or off. */
  plan?: PlanMark
  /** Set when this message ran a skill as a command: `user` is the typed line, not the skill's text. */
  skill?: string
  startedAt: string
  items: Item[]
  running: boolean
  end?: TurnEndReason
  durationMs: number
  inputTokens: number
  outputTokens: number
  cost?: number
  /** Final answer text, for copying. */
  answer: string
  files: FileChange[]
  commands: CommandRun[]
  /** `seq` of the checkpoint taken before the turn, when there is one. */
  checkpointSeq?: number
  undone: boolean
  /** True for the turn `session/undo` would undo next, when it may have changed a file. */
  undoable: boolean
  /** `uptoSeq` of a `session/fork` that keeps everything before this turn; absent for a turn the log does not start. */
  forkSeq?: number
  /** True when `session/fork` can also put the files back as they were before this turn. */
  restorable: boolean
}

export interface Snapshot {
  turn: number
  ts: string
  label: string
  undone: boolean
  /** How many `session/undo` requests bring the files back to this point. */
  steps: number
}

export interface UsageView {
  input: number
  cached: number
  /** Input tokens written to the provider's cache, where the provider bills them apart. */
  cacheWrite: number
  output: number
  subagent: number
  cost?: number
  /** True when cache writes had no price and were counted at the input price: `cost` is a lower bound. */
  costApproximate: boolean
  currency: string
  contextUsed: number
  contextWindow: number
  /** 0..1 */
  contextRatio: number
}

export interface Approval {
  requestId: number
  request: PermissionRequest
  verdict: PermissionVerdict
  /** The `task` call whose subagent asks. */
  origin?: ApprovalOrigin
  /** What that call is about, when it is on screen. */
  from?: string
}

/** An `ask_user` question waiting for the user. */
export interface PendingQuestion {
  requestId: number
  question: string
  options: string[]
}

export interface View {
  turns: TurnView[]
  running: boolean
  approval?: Approval
  /** Shown once no approval is waiting. */
  question?: PendingQuestion
  approvalsWaiting: number
  /** The todo list as the model last set it; empty when it keeps none. */
  todos: TodoItem[]
  /** Changes of the latest turn plus what a pending approval would write. */
  files: FileChange[]
  commands: CommandRun[]
  added: number
  removed: number
  snapshots: Snapshot[]
  canUndo: boolean
  usage: UsageView
}

/** What the reducer keeps besides the log; see `SessionState`. */
export interface Overlay {
  pending: SessionEvent[]
  stream: { text: string; reasoning: string }
  started: Record<string, true>
  durations: Record<string, number>
  subs: Record<string, AgentEvent[]>
  approvals: Approval[]
  questions: PendingQuestion[]
  running: boolean
  end?: { reason: TurnEndReason; turns: number }
}

const EMPTY_REMINDER_HEAD = 'Your last reply had no text and no tool call.'
const UNANSWERED_NOTE_HEAD = 'The turn above was stopped before you replied.'
const UNDO_NOTE_HEAD = 'The user undid the file changes of your last turn'

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>
    }
  } catch {
    // Arguments are model output and may be anything; the row then shows them raw.
  }
  return {}
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function prettyArgs(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

export function toolKind(name: string): ToolKind {
  if (name.startsWith('mcp__')) return 'mcp'
  if (
    name === 'bash' ||
    name === 'read' ||
    name === 'glob' ||
    name === 'grep' ||
    name === 'edit' ||
    name === 'write' ||
    name === 'task'
  ) {
    return name
  }
  return 'other'
}

function makeRow(call: ToolCall, root: string): ToolRow {
  const kind = toolKind(call.name)
  const args = parseArgs(call.arguments)
  const path = relativePath(str(args.path), root)
  let label = ''
  let code = ''
  switch (kind) {
    case 'bash':
      code = str(args.command)
      break
    case 'read':
      label = '读取'
      code = path
      break
    case 'glob':
      label = '查找'
      code = str(args.pattern)
      break
    case 'grep':
      label = '搜索'
      code = str(args.pattern)
      break
    case 'edit':
      label = '编辑'
      code = path
      break
    case 'write':
      label = '写入'
      code = path
      break
    case 'task':
      label = str(args.description) || '子 agent'
      break
    case 'mcp': {
      const [, server = '', ...rest] = call.name.split('__')
      label = 'MCP'
      code = `${server}/${rest.join('__')}`
      break
    }
    default:
      if (call.name === 'ask_user') {
        label = '提问'
        code = str(args.question)
        break
      }
      if (call.name === 'fetch') {
        label = '访问'
        code = str(args.url)
        break
      }
      if (call.name === TODO_TOOL_NAME) {
        label = '更新待办'
        break
      }
      label = '工具'
      code = call.name
  }
  const row: ToolRow = {
    id: call.id,
    kind,
    label,
    code,
    state: 'queued',
    args: prettyArgs(call.arguments),
  }
  if (kind === 'task') {
    const agent = str(args.agent) || 'general'
    row.sub = { agent, readOnly: agent === 'explore', steps: 0, tokens: 0, rows: [], stream: '' }
  }
  return row
}

function countLines(text: string, test: (line: string) => boolean): number {
  let n = 0
  for (const line of text.split('\n')) if (test(line)) n++
  return n
}

function testCounts(output: string): { pass?: number; fail?: number } {
  const pass = /^(?:#|ℹ)\s*pass\s+(\d+)\s*$/m.exec(output)
  const fail = /^(?:#|ℹ)\s*fail\s+(\d+)\s*$/m.exec(output)
  return {
    ...(pass ? { pass: Number(pass[1]) } : {}),
    ...(fail ? { fail: Number(fail[1]) } : {}),
  }
}

/** The result without what language servers added after it, which is not part of the diff. */
function withoutFeedback(content: string, row: ToolRow): string {
  const first = row.diagnostics?.find((run) => run.feedback !== undefined && run.feedback !== '')
  const at = first?.feedback === undefined ? -1 : content.indexOf(`\n\n${first.feedback}`)
  return at < 0 ? content : content.slice(0, at)
}

/** Errors and warnings of the runs of one call, and whether a server could not say. */
export function diagnosticsTotals(runs: readonly DiagnosticsRun[]): {
  errors: number
  warnings: number
  unavailable: boolean
} {
  return {
    errors: runs.reduce((sum, run) => sum + run.errors, 0),
    warnings: runs.reduce(
      (sum, run) => sum + run.shown.filter((d) => d.severity === 'warning').length,
      0,
    ),
    unavailable: runs.some((run) => run.outcome !== 'ok'),
  }
}

function applyResult(row: ToolRow, content: string, isError: boolean): void {
  row.output = content
  row.state = isError ? 'error' : 'done'
  switch (row.kind) {
    case 'bash': {
      const exit = /\[Exit code: (-?\d+)\]\s*$/.exec(content)
      const tests = testCounts(content)
      const parts: string[] = []
      if (/\[Timed out after/.test(content)) parts.push('超时')
      else if (/\[Interrupted by the user/.test(content)) parts.push('已中断')
      else if (exit && exit[1] !== '0') parts.push(`退出码 ${exit[1]}`)
      else if (isError && tests.fail === undefined) parts.push('失败')
      if (tests.fail) parts.push(`${tests.fail} 个测试失败`)
      else if (tests.pass !== undefined && !isError) parts.push(`${tests.pass} 个测试通过`)
      if (parts.length > 0) {
        row.summary = parts.join(' · ')
        row.tone = isError ? 'bad' : 'ok'
      }
      return
    }
    case 'read':
      if (!isError) row.summary = `${countLines(content, (l) => /^\s*\d+\t/.test(l))} 行`
      break
    case 'glob':
      if (!isError) {
        const none = content.startsWith('No files match')
        row.summary = `${none ? 0 : countLines(content, (l) => l.trim() !== '' && !l.startsWith('['))} 个文件`
      }
      break
    case 'grep':
      if (!isError) {
        const none = content.startsWith('No matches found')
        row.summary = `${none ? 0 : countLines(content, (l) => l.trim() !== '' && !l.startsWith('['))} 处匹配`
      }
      break
    case 'edit':
      if (!isError) {
        const at = content.indexOf('\n')
        const diff = parseDiff(at < 0 ? '' : content.slice(at + 1))
        row.added = diff.added
        row.removed = diff.removed
      }
      break
    case 'write':
      if (!isError) {
        const created = /^Created .* \((\d+) lines?\)/.exec(content)
        const updated = /\(\d+ lines?; \+(\d+) -(\d+)\)/.exec(content)
        if (created) row.added = Number(created[1])
        if (updated) {
          row.added = Number(updated[1])
          row.removed = Number(updated[2])
        }
      }
      break
    default:
  }
  if (isError && row.kind !== 'task') {
    row.summary = '失败'
    row.tone = 'bad'
  }
}

function groupHeader(rows: ToolRow[]): string | undefined {
  if (rows.length < 2) return undefined
  let commands = 0
  let files = 0
  for (const row of rows) {
    if (row.kind === 'bash') commands++
    else if (row.kind === 'read' || row.kind === 'glob' || row.kind === 'grep') files++
    else return undefined
  }
  const parts: string[] = []
  if (commands > 0) parts.push(`运行了 ${commands} 条命令`)
  if (files > 0) parts.push(`读取了 ${files} 个文件`)
  return parts.join('，')
}

type Pricing = ServerInfo['pricing']

/** The prices of `model`: its own entry, else the default list. As `priceOf` of the kernel. */
function priceOf(
  pricing: Pricing,
  model: string | undefined,
): Omit<Pricing, 'currency' | 'models'> {
  const models = pricing.models
  if (model !== undefined && models !== undefined && Object.hasOwn(models, model)) {
    return models[model] ?? pricing
  }
  return pricing
}

function isPriced(price: Omit<Pricing, 'currency' | 'models'>): boolean {
  return (
    price.inputPerMillion > 0 ||
    price.cachedInputPerMillion > 0 ||
    price.outputPerMillion > 0 ||
    (price.cacheWriteInputPerMillion ?? 0) > 0
  )
}

/** What a request of `model` cost; 0 when that model has no price. */
export function usageCost(usage: Usage, pricing: Pricing, model?: string): number {
  const price = priceOf(pricing, model)
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens)
  const written = Math.min(usage.cacheWriteInputTokens ?? 0, usage.inputTokens - cached)
  return (
    ((usage.inputTokens - cached - written) * price.inputPerMillion +
      cached * price.cachedInputPerMillion +
      // Without a price of their own cache writes count as input: a lower bound, never free.
      written * (price.cacheWriteInputPerMillion ?? price.inputPerMillion) +
      usage.outputTokens * price.outputPerMillion) /
    1_000_000
  )
}

function hasPricing(pricing: Pricing): boolean {
  return [pricing, ...Object.values(pricing.models ?? {})].some(isPriced)
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim() !== '') ?? ''
  return line.length > 60 ? `${line.slice(0, 60)}…` : line
}

/** Folds nested events of one `task` call into the card of that call. */
function foldSub(sub: SubView, events: AgentEvent[], root: string, done: boolean): void {
  const rows = new Map<string, ToolRow>()
  for (const event of events) {
    switch (event.type) {
      case 'text_delta':
        sub.stream += event.text
        break
      case 'assistant_message':
        sub.stream = ''
        sub.steps++
        sub.tokens += event.usage.inputTokens + event.usage.outputTokens
        break
      case 'tool_start': {
        const row = makeRow(event.call, root)
        row.state = 'running'
        delete row.sub
        rows.set(event.call.id, row)
        break
      }
      case 'tool_end': {
        const row = rows.get(event.call.id) ?? makeRow(event.call, root)
        delete row.sub
        rows.set(event.call.id, row)
        applyResult(row, event.result.content, event.result.isError === true)
        row.durationMs = event.durationMs
        break
      }
      default:
    }
  }
  sub.rows = [...rows.values()]
  if (done) {
    sub.stream = ''
    for (const row of sub.rows) if (row.state === 'running') row.state = 'interrupted'
  }
}

function mergeFile(files: FileChange[], next: FileChange): void {
  const found = files.find((f) => f.path === next.path && f.pending === next.pending)
  if (!found) {
    files.push(next)
    return
  }
  found.added += next.added
  found.removed += next.removed
  found.diffs.push(...next.diffs)
  if (next.diffs.length > 0) delete found.note
}

function pendingFile(request: PermissionRequest, root: string): FileChange | undefined {
  if (request.kind !== 'write') return undefined
  const diff = parseDiff(request.preview ?? '')
  return {
    path: relativePath(request.path, root),
    added: diff.added,
    removed: diff.removed,
    diffs: diff.lines.length > 0 ? [diff] : [],
    pending: true,
    ...(diff.lines.length > 0 ? {} : { note: '这次写入没有可预览的内容。' }),
  }
}

const CHANGING: ReadonlySet<ToolKind> = new Set(['bash', 'edit', 'write', 'task', 'mcp'])

/** What the bash tool and the loop say about a command that was refused before it started. */
const NEVER_RAN =
  /^(?:The command was not run:|Permission denied(?: by the user\.|: ))|The command was not run\.$/
/** What the bash tool ends the result of a command it did start with. */
const RAN = /\[(?:Exit code: -?\d+|Timed out after|Interrupted by the user)/

function neverRan(row: ToolRow): boolean {
  if (row.kind !== 'bash' || row.state !== 'error') return false
  const output = row.output ?? ''
  return NEVER_RAN.test(output) && !RAN.test(output)
}

function mayHaveChanged(turn: Draft): boolean {
  return (
    turn.files.length > 0 ||
    [...turn.rows.values()].some((row) => CHANGING.has(row.kind) && !neverRan(row))
  )
}

interface Draft extends TurnView {
  rows: Map<string, ToolRow>
  lastTs: string
  taskId?: string
  permissions: { request: PermissionRequest; verdict: PermissionVerdict; answer?: ApprovalAnswer }[]
}

/** The whole view, from the log and what is only known live. Pure. */
export function buildView(info: ServerInfo, log: readonly SessionEvent[], live: Overlay): View {
  const root = info.projectRoot
  const priced = hasPricing(info.pricing)
  const turns: Draft[] = []
  const usage: UsageView = {
    input: 0,
    cached: 0,
    cacheWrite: 0,
    output: 0,
    subagent: 0,
    costApproximate: false,
    currency: info.pricing.currency,
    contextUsed: 0,
    contextWindow: info.provider.contextWindow,
    contextRatio: 0,
    ...(priced ? { cost: 0 } : {}),
  }
  let checkpoint: { seq: number; ts: string } | undefined
  let previous: SessionEvent | undefined
  let lastAssistantEmpty = false
  let reminded = false
  let restored: { key: string; files: Set<string>; turns: number; first?: number } | undefined
  let n = 0
  let todos: TodoItem[] = []
  const todoCalls = new Map<string, TodoItem[]>()
  let requests = 0
  let pricedRequests = 0

  const startTurn = (user: string, ts: string, seq?: number): Draft => {
    const turn: Draft = {
      key: `t${turns.length + 1}`,
      index: turns.length + 1,
      user,
      startedAt: checkpoint?.ts ?? ts,
      items: [],
      running: false,
      durationMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      answer: '',
      files: [],
      commands: [],
      undone: false,
      undoable: false,
      restorable: false,
      rows: new Map(),
      lastTs: ts,
      permissions: [],
      ...(checkpoint ? { checkpointSeq: checkpoint.seq } : {}),
      ...(seq !== undefined ? { forkSeq: (checkpoint?.seq ?? seq) - 1 } : {}),
      ...(priced ? { cost: 0 } : {}),
    }
    checkpoint = undefined
    turns.push(turn)
    return turn
  }
  const current = (ts: string): Draft => turns.at(-1) ?? startTurn('', ts)
  const key = (turn: Draft): string => `${turn.key}.${n++}`
  const pushRow = (turn: Draft, row: ToolRow): void => {
    const last = turn.items.at(-1)
    if (last?.kind === 'tools') last.rows.push(row)
    else turn.items.push({ kind: 'tools', key: key(turn), rows: [row] })
    turn.rows.set(row.id, row)
  }

  for (const event of [...log, ...live.pending]) {
    const turn = turns.at(-1)
    // Undoing a turn later is not time the turn took.
    const undoing =
      event.type === 'restore' ||
      (previous?.type === 'restore' &&
        event.type === 'message' &&
        event.message.role === 'user' &&
        event.message.content.startsWith(UNDO_NOTE_HEAD))
    if (turn && !undoing && event.ts > turn.lastTs) turn.lastTs = event.ts
    if (!undoing) restored = undefined
    switch (event.type) {
      case 'diagnostics': {
        // Logged just before the result of the call it belongs to.
        const row = turn?.rows.get(event.toolCallId)
        if (row) row.diagnostics = [...(row.diagnostics ?? []), event.run]
        break
      }
      case 'checkpoint':
        if (event.turnStart) checkpoint = { seq: event.seq, ts: event.ts }
        break
      case 'message': {
        const message = event.message
        if (message.role === 'user') {
          // Four user messages are written by the harness, not typed by the person.
          const undoNote =
            previous?.type === 'restore' && message.content.startsWith(UNDO_NOTE_HEAD)
          const reminder =
            lastAssistantEmpty &&
            !reminded &&
            !checkpoint &&
            message.content.startsWith(EMPTY_REMINDER_HEAD)
          // A person's turn follows its checkpoint; the note is logged in the middle of one.
          const stopNote = !checkpoint && message.content.startsWith(UNANSWERED_NOTE_HEAD)
          const todoNote =
            previous?.type === 'compaction' && message.content.startsWith(TODO_NOTE_HEAD)
          if (undoNote || stopNote || todoNote) break
          if (reminder) {
            reminded = true
            break
          }
          reminded = false
          const { text: typed, mark } = splitPlanNote(message.content)
          const { text, skill } = splitSkillCommand(typed)
          const started = startTurn(text, event.ts, event.seq)
          if (mark !== undefined) started.plan = mark
          if (skill !== undefined) started.skill = skill
        } else if (message.role === 'assistant') {
          const t = current(event.ts)
          lastAssistantEmpty = message.content.trim() === '' && !message.toolCalls?.length
          if (message.reasoning?.trim()) {
            t.items.push({ kind: 'think', key: key(t), text: message.reasoning, live: false })
          }
          if (message.content.trim()) {
            t.items.push({ kind: 'text', key: key(t), text: message.content, live: false })
            t.answer = message.content
          }
          for (const call of message.toolCalls ?? []) {
            pushRow(t, makeRow(call, root))
            if (call.name === TODO_TOOL_NAME) {
              const list = parseTodoArgs(call.arguments)
              if (list !== undefined) todoCalls.set(call.id, list)
            }
          }
        } else if (message.role === 'tool') {
          const t = current(event.ts)
          let row = t.rows.get(message.toolCallId)
          if (!row) {
            row = makeRow({ id: message.toolCallId, name: message.name, arguments: '' }, root)
            pushRow(t, row)
          }
          applyResult(row, message.content, message.isError === true)
          const list = todoCalls.get(message.toolCallId)
          todoCalls.delete(message.toolCallId)
          if (list !== undefined && message.name === TODO_TOOL_NAME && message.isError !== true) {
            todos = list
            row.summary = list.length === 0 ? '已清空' : `${todosDone(list)}/${list.length} 完成`
          }
          if (previous && row.durationMs === undefined) {
            const ms = Date.parse(event.ts) - Date.parse(previous.ts)
            if (Number.isFinite(ms) && ms >= 0 && event.seq > 0) row.durationMs = ms
          }
          const asked = t.permissions.findLast((p) => p.request.tool === message.name)
          if (asked) {
            row.approval =
              asked.answer?.decision === 'allow'
                ? 'approved'
                : asked.answer
                  ? 'denied'
                  : asked.verdict.decision === 'deny'
                    ? 'blocked'
                    : undefined
            if (row.approval === undefined) delete row.approval
            else if (row.approval !== 'approved') {
              row.state = 'error'
              delete row.summary
            }
            t.permissions = t.permissions.filter((p) => p !== asked)
          }
          if (row.kind === 'task') t.taskId = row.id
          if (row.state === 'done' && (row.kind === 'edit' || row.kind === 'write')) {
            const at = message.content.indexOf('\n')
            const diff =
              row.kind === 'edit'
                ? parseDiff(at < 0 ? '' : withoutFeedback(message.content.slice(at + 1), row))
                : parseDiff(asked?.request.kind === 'write' ? (asked.request.preview ?? '') : '')
            mergeFile(t.files, {
              path: row.code,
              added: row.added ?? diff.added,
              removed: row.removed ?? diff.removed,
              diffs: diff.lines.length > 0 ? [diff] : [],
              pending: false,
              ...(diff.lines.length > 0 ? {} : { note: '这次写入没有留下可显示的 diff。' }),
            })
          }
          if (row.kind === 'bash') {
            t.commands.push({
              id: row.id,
              command: row.code,
              output: message.content,
              failed: message.isError === true,
              ...(row.durationMs === undefined ? {} : { durationMs: row.durationMs }),
            })
          }
        }
        break
      }
      case 'usage': {
        const u = event.usage
        const t = turns.at(-1)
        const cost = priced ? usageCost(u, info.pricing, event.model) : 0
        requests++
        const price = priceOf(info.pricing, event.model)
        if (isPriced(price)) {
          pricedRequests++
          if ((u.cacheWriteInputTokens ?? 0) > 0 && price.cacheWriteInputPerMillion === undefined) {
            usage.costApproximate = true
          }
        }
        if (usage.cost !== undefined) usage.cost += cost
        if (t?.cost !== undefined) t.cost += cost
        if (event.source === 'subagent') {
          usage.subagent += u.inputTokens + u.outputTokens
          const sub = t?.taskId ? t.rows.get(t.taskId)?.sub : undefined
          if (sub) {
            sub.steps++
            sub.tokens += u.inputTokens + u.outputTokens
          }
        } else {
          usage.input += u.inputTokens
          usage.cached += u.cachedInputTokens ?? 0
          usage.cacheWrite += u.cacheWriteInputTokens ?? 0
          usage.output += u.outputTokens
          if (t) {
            t.inputTokens += u.inputTokens
            t.outputTokens += u.outputTokens
          }
          if (!event.source) usage.contextUsed = u.inputTokens + u.outputTokens
        }
        break
      }
      case 'permission':
        current(event.ts).permissions.push(event)
        break
      case 'compaction': {
        const t = current(event.ts)
        t.items.push({
          kind: 'notice',
          key: key(t),
          tone: 'info',
          text: '较早的对话已压缩成摘要，以腾出上下文。',
        })
        usage.contextUsed = 0
        break
      }
      case 'restore': {
        let undone: Draft | undefined
        for (const t of turns) {
          if (
            !t.undone &&
            t.checkpointSeq !== undefined &&
            t.checkpointSeq >= event.checkpointSeq
          ) {
            t.undone = true
            undone ??= t
          }
        }
        const t = current(event.ts)
        // Going back several turns is logged as one restore per turn, each with its note; it is told once.
        if (restored === undefined) {
          restored = { key: key(t), files: new Set(), turns: 0 }
          t.items.push({ kind: 'notice', key: restored.key, tone: 'info', text: '' })
        }
        if (undone) {
          for (const file of event.files) restored.files.add(file)
          restored.turns += 1
          restored.first = undone.index
        }
        const notice = t.items.find((item) => item.key === restored?.key)
        if (notice?.kind === 'notice') {
          const names = [...restored.files]
          const where =
            restored.turns > 1 && restored.first !== undefined
              ? `回合 ${restored.first} 之前`
              : '这一回合之前'
          notice.text =
            names.length > 0
              ? `已把 ${names.length} 个文件恢复到${where}：${names.slice(0, 6).join('、')}${names.length > 6 ? ' 等' : ''}`
              : `已恢复到${where}，没有文件需要还原。`
        }
        break
      }
      default:
    }
    previous = event
  }

  const last = turns.at(-1)
  const first = live.approvals[0]
  const approval = first ? { ...first } : undefined
  for (const turn of turns) {
    turn.durationMs = Math.max(0, Date.parse(turn.lastTs) - Date.parse(turn.startedAt)) || 0
    const isLast = turn === last
    turn.running = isLast && live.running
    for (const row of turn.rows.values()) {
      const done = row.state === 'done' || row.state === 'error'
      // tool_end includes approval wait; prefer the log's execution span once confirmed.
      if (row.durationMs === undefined) {
        const liveDuration = live.durations[row.id]
        if (liveDuration !== undefined) {
          row.durationMs = liveDuration
          for (const command of turn.commands) {
            if (command.id === row.id && command.durationMs === undefined) {
              command.durationMs = liveDuration
            }
          }
        }
      }
      const nested = live.subs[row.id]
      if (row.sub && nested) {
        row.sub.steps = 0
        row.sub.tokens = 0
        foldSub(row.sub, nested, root, done)
      }
      if (done) continue
      if (!turn.running) row.state = 'interrupted'
      else if (live.started[row.id]) row.state = 'running'
    }
    if (turn.running && approval) {
      // Several subagents may run at once: the request says whose it is, the kind of tool cannot.
      const asking = approval.origin ? turn.rows.get(approval.origin.toolCallId) : undefined
      if (asking?.sub) approval.from = asking.code
      const waiting =
        asking?.state === 'running'
          ? asking
          : [...turn.rows.values()].find(
              (row) => row.state === 'running' && rowMatches(row, approval.request),
            )
      if (waiting === asking && asking) {
        asking.state = 'waiting'
      } else if (waiting) {
        waiting.state = 'waiting'
        const file = pendingFile(approval.request, root)
        if (file) {
          waiting.added = file.added
          waiting.removed = file.removed
        }
      }
    }
    for (const item of turn.items) {
      if (item.kind === 'tools') {
        const header = groupHeader(item.rows)
        if (header) item.header = header
      }
    }
    if (isLast && live.end && live.end.turns === turns.length && !live.running) {
      turn.end = live.end.reason
    }
  }
  if (last && live.running) {
    if (live.stream.reasoning.trim()) {
      last.items.push({
        kind: 'think',
        key: `${last.key}.think`,
        text: live.stream.reasoning,
        live: live.stream.text === '',
      })
    }
    if (live.stream.text) {
      last.items.push({ kind: 'text', key: `${last.key}.live`, text: live.stream.text, live: true })
    }
  }

  const active = turns.filter((t) => !t.undone)
  const undoTarget = info.checkpoints
    ? active.findLast((t) => t.checkpointSeq !== undefined)
    : undefined
  // `/undo` still reaches a turn that only read; the button is for a turn that may have changed a file.
  if (undoTarget && !live.running) undoTarget.undoable = mayHaveChanged(undoTarget)
  // Going back to before a turn undoes it and every later one: each needs its checkpoint.
  let restorable = info.checkpoints
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]
    if (!turn) continue
    restorable = restorable && turn.checkpointSeq !== undefined
    const cut = turn.forkSeq
    // An undo after this point that reached back before it cannot be taken back.
    const undone =
      cut !== undefined &&
      log.some(
        (e) => e.type === 'restore' && e.files.length > 0 && e.seq > cut && e.checkpointSeq <= cut,
      )
    turn.restorable = restorable && cut !== undefined && !undone
  }

  const files: FileChange[] = []
  if (last && !last.undone) for (const file of last.files) files.push(file)
  for (const waiting of live.approvals) {
    const file = pendingFile(waiting.request, root)
    if (file) files.unshift(file)
  }

  const snapshots: Snapshot[] = []
  const pointed = turns.filter((t) => t.checkpointSeq !== undefined)
  for (let i = pointed.length - 1; i >= 0; i--) {
    const turn = pointed[i]
    if (!turn) continue
    const before = turns[turn.index - 2]
    snapshots.push({
      turn: turn.index,
      ts: turn.startedAt,
      label: before
        ? firstLine(before.user) || (before.plan === 'approved' ? '按计划执行' : '（没有文字）')
        : '会话开始时的工作区',
      undone: turn.undone,
      steps: pointed.filter((t) => !t.undone && t.index >= turn.index).length,
    })
  }

  usage.contextRatio =
    usage.contextWindow > 0 ? Math.min(1, usage.contextUsed / usage.contextWindow) : 0

  // Every request was made by a model without a price: the total is unknown, not zero.
  if (requests > 0 && pricedRequests === 0) delete usage.cost
  return {
    turns: turns.map(finish),
    running: live.running,
    ...(approval ? { approval } : {}),
    approvalsWaiting: live.approvals.length,
    ...(live.questions[0] ? { question: live.questions[0] } : {}),
    todos,
    files,
    commands: last ? last.commands : [],
    added: files.reduce((sum, f) => sum + f.added, 0),
    removed: files.reduce((sum, f) => sum + f.removed, 0),
    snapshots,
    canUndo: undoTarget !== undefined && !live.running,
    usage,
  }
}

function rowMatches(row: ToolRow, request: PermissionRequest): boolean {
  if (request.kind === 'mcp') return row.kind === 'mcp'
  return row.kind === toolKind(request.tool)
}

function finish(draft: Draft): TurnView {
  const {
    rows: _rows,
    lastTs: _lastTs,
    taskId: _taskId,
    permissions: _permissions,
    ...turn
  } = draft
  return turn
}
