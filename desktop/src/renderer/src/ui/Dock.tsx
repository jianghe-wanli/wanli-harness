import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { PermissionMode } from '../../../../../src/core/config.ts'
import type { ServerInfo } from '../../../../../src/core/protocol.ts'
import type { PermissionRequest } from '../../../../../src/core/types.ts'
import { DOCK_MODES, type Live } from '../app/store.ts'
import type { SandboxEngine } from '../../../shared/api.ts'
import { engineText, formatAge, networkText, relativePath } from '../state/format.ts'
import type { Approval, PendingQuestion } from '../state/view.ts'
import { MODE_TEXT, useApp, useStore } from './context.tsx'
import { memoryAsk, SCOPE_NAME, type MemoryAsk } from '../state/memory.ts'
import { Icon } from './icons.tsx'
import { slashOptions } from '../state/skills.ts'
import { todosDone, type TodoItem } from '../state/todos.ts'

function ModePopover(props: { up?: boolean; style?: React.CSSProperties }) {
  const store = useStore()
  const current = store.dockMode()
  return (
    <div className={props.up ? 'pop up' : 'pop'} style={props.style} role="menu">
      {DOCK_MODES.map((mode) => {
        const text = MODE_TEXT[mode]
        return (
          <button
            type="button"
            key={mode}
            role="menuitemradio"
            aria-checked={mode === current}
            className={mode === current ? 'opt on' : 'opt'}
            onClick={() => void store.setMode(mode)}
          >
            <Icon name={text.icon} />
            <div>
              <b>{text.name}</b>
              <span>{text.about}</span>
            </div>
            {mode === current && <Icon name="check" className="ckm" />}
          </button>
        )
      })}
      <div className="pop-f">
        <Icon name="lock" size="s" />
        <span>任何模式下都不允许：写 git 钩子和 git 配置、读取模型密钥、修改项目级配置。</span>
      </div>
    </div>
  )
}

/** The engine that confines commands, and why it does not when it does not. */
function SandboxChip(props: { sandbox: ServerInfo['sandbox']; engine: SandboxEngine | undefined }) {
  const { sandbox } = props
  const engine = engineText(sandbox, props.engine)
  const refused = sandbox.mode !== 'off' ? engine.refused : undefined
  const ok = sandbox.active && sandbox.networkUnavailable === undefined && refused === undefined
  return (
    <span
      // The engine name is never squeezed out of the bar; the plain sandbox chip gives way first.
      className={`chip ${engine.name === '沙箱' ? 'shrink first' : 'engine'}${ok ? '' : ' warn'}`}
      title={
        refused !== undefined
          ? `原生 MXC 沙箱没有启用，命令会被拒绝，不会不受限制地运行。${refused}`
          : sandbox.active
            ? `${engine.name === '沙箱' ? sandbox.backend : `${engine.name}（${sandbox.backend}）`} · ${sandbox.mode === 'read-only' ? '项目只读' : '只能写项目目录'} · ${networkText(sandbox).long}`
            : (sandbox.reason ?? '命令不受限制地运行')
      }
    >
      <Icon name="box" />
      <span>
        {refused !== undefined
          ? '原生 MXC 未启用'
          : sandbox.active
            ? `${engine.name} · ${networkText(sandbox).chip}`
            : '无沙箱'}
      </span>
    </span>
  )
}

/** The row of facts under the input: project, mode, sandbox, context, model. */
function Chips(props: {
  info: ServerInfo | undefined
  ratio: number
  projectName: string
  home?: boolean
  engine?: SandboxEngine
}) {
  const store = useStore()
  const app = useApp()
  const mode = store.dockMode()
  const sandbox = props.info?.sandbox
  const percent = Math.round(props.ratio * 100)
  const running = props.info?.background.filter((job) => job.state === 'running').length ?? 0
  const model = props.info?.provider.model ?? app.settings?.provider.model ?? ''
  return (
    <>
      <button
        type="button"
        className={app.popover === 'project' ? 'chip btnlike shrink on' : 'chip btnlike shrink'}
        disabled={!props.home}
        style={props.home ? undefined : { opacity: 1 }}
        onClick={() => store.set({ popover: app.popover === 'project' ? undefined : 'project' })}
      >
        <Icon name="folder" />
        <span>{props.projectName}</span>
      </button>
      <button
        type="button"
        className={app.popover === 'mode' ? 'chip btnlike on' : 'chip btnlike'}
        title="切换权限模式 (Shift Tab)"
        aria-haspopup="menu"
        onClick={() => store.set({ popover: app.popover === 'mode' ? undefined : 'mode' })}
      >
        <Icon name={MODE_TEXT[mode].icon} />
        {MODE_TEXT[mode].chip}
        <Icon name="chevron" className="cv" />
      </button>
      {sandbox && <SandboxChip sandbox={sandbox} engine={props.engine} />}
      {running > 0 && (
        <button
          type="button"
          className="chip btnlike"
          title="Wanli 启动的后台命令仍在运行；点击查看或停止"
          onClick={() => store.set({ pane: true, paneTab: 'usage', terminal: false })}
        >
          <i className="dot" />
          后台 {running}
        </button>
      )}
      <span style={{ flex: 1 }} />
      <button
        type="button"
        className="chip btnlike"
        title="上下文占用"
        onClick={() => store.set({ pane: true, paneTab: 'usage', terminal: false })}
      >
        <span
          className="ring"
          style={{
            background: `conic-gradient(var(--text2) ${(props.ratio * 100).toFixed(1)}%, var(--sel) 0)`,
          }}
        />
        {percent}%
      </button>
      <button
        type="button"
        className="chip btnlike shrink"
        onClick={() => store.set({ settingsOpen: true })}
      >
        <span>{model || '未设置模型'}</span>
        <Icon name="chevron" className="cv" />
      </button>
    </>
  )
}

/** Where the cursor was in each draft: the box of a session is a new one after it reconnects. */
const carets = new Map<
  string,
  [start: number, end: number, direction: 'forward' | 'backward' | 'none']
>()

/** Focus the box with the cursor where it was left, or after the text. */
function focusDraft(el: HTMLTextAreaElement | null, draftKey: string): void {
  if (!el) return
  const length = el.value.length
  const [start, end, direction] = carets.get(draftKey) ?? [length, length, 'none']
  el.focus()
  if (document.activeElement !== el) return
  el.setSelectionRange(Math.min(start, length), Math.min(end, length), direction)
}

function Composer(props: {
  draftKey: string
  placeholder: string
  running: boolean
  disabled: boolean
  chips: React.ReactNode
  children?: React.ReactNode
}) {
  const store = useStore()
  const app = useApp()
  const text = app.drafts[props.draftKey] ?? ''
  const area = useRef<HTMLTextAreaElement>(null)
  const [pick, setPick] = useState(0)
  const matches = slashOptions(text, app.skills[props.draftKey] ?? [])
  useEffect(() => setPick(0), [text])
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.querySelector('.opt.on')?.scrollIntoView?.({ block: 'nearest' })
  }, [pick, matches.length])
  // Skills are files: read them again each time a command is begun.
  const slashing = text === '/'
  useEffect(() => {
    if (slashing) void store.loadSkills(props.draftKey)
  }, [slashing, props.draftKey, store])

  /** A skill takes arguments, so picking one fills in its name; a built-in runs at once. */
  const choose = (option: (typeof matches)[number]): void => {
    if (option.skill === undefined) return submit(option.cmd)
    store.setDraft(props.draftKey, `${option.cmd} `)
    area.current?.focus()
  }

  useEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(220, el.scrollHeight)}px`
  }, [text])

  useEffect(() => {
    focusDraft(area.current, props.draftKey)
  }, [props.draftKey])

  // Picking a mode or a project leaves the focus on a menu that is gone.
  const popover = app.popover
  // A mode picked in a session reconnects it, and the box cannot take the focus until that is over.
  const disabled = props.disabled
  // Owed from the start: the box is new, and disabled, when the session comes back.
  const owed = useRef(true)
  useEffect(() => {
    if (popover !== undefined) {
      owed.current = true
      return
    }
    if (!owed.current || disabled) return
    owed.current = false
    if (document.activeElement === document.body) focusDraft(area.current, props.draftKey)
  }, [popover, disabled, props.draftKey])

  const submit = (value: string): void => {
    if (props.disabled || props.running || !value.trim()) return
    store.setDraft(props.draftKey, '')
    carets.delete(props.draftKey)
    store.send(value).catch(() => store.setDraft(props.draftKey, value))
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing) return
    if (matches.length > 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault()
      setPick((pick + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length)
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      const picked = matches[pick % Math.max(1, matches.length)]
      // Enter on a skill typed in full runs it; on a partial name it completes it.
      if (picked === undefined || picked.cmd === text) submit(text)
      else choose(picked)
    } else if (e.key === 'Tab' && !e.shiftKey && matches.length > 0) {
      e.preventDefault()
      const picked = matches[pick % matches.length]
      if (picked) store.setDraft(props.draftKey, `${picked.cmd} `)
    } else if (e.key === 'Escape' && props.running) {
      void store.abort()
    }
  }

  return (
    <div className="comp" style={{ position: 'relative' }}>
      {matches.length > 0 && (
        <div className="slash" role="listbox" ref={list}>
          {matches.map((s, i) => (
            <button
              type="button"
              key={s.cmd}
              className={i === pick % matches.length ? 'opt on' : 'opt'}
              title={s.skill ? s.about : undefined}
              onClick={() => choose(s)}
            >
              <b>
                {s.cmd}
                {s.skill?.hint ? <i> {s.skill.hint}</i> : null}
              </b>
              <span>
                {s.skill ? `${s.skill.scope === 'project' ? '项目技能' : '我的技能'} · ` : ''}
                {s.about}
              </span>
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={area}
        rows={1}
        value={text}
        placeholder={props.placeholder}
        disabled={props.disabled}
        aria-label="输入任务"
        onChange={(e) => store.setDraft(props.draftKey, e.target.value)}
        onSelect={(e) =>
          carets.set(props.draftKey, [
            e.currentTarget.selectionStart,
            e.currentTarget.selectionEnd,
            e.currentTarget.selectionDirection,
          ])
        }
        onKeyDown={onKeyDown}
      />
      <div className="bar">
        <button
          type="button"
          className="chip btnlike"
          style={{ padding: '0 7px' }}
          title="引用文件：输入 @ 加路径"
          aria-label="引用文件"
          onClick={() => {
            store.setDraft(props.draftKey, `${text}@`)
            area.current?.focus()
          }}
        >
          <Icon name="plus" />
        </button>
        {props.chips}
        {props.running ? (
          <button
            type="button"
            className="send stop"
            title="停止 (Esc)"
            aria-label="停止"
            onClick={() => void store.abort()}
          >
            <Icon name="stop" />
          </button>
        ) : (
          <button
            type="button"
            className="send"
            aria-label="发送"
            disabled={props.disabled || !text.trim()}
            onClick={() => submit(text)}
          >
            <Icon name="up" />
          </button>
        )}
      </div>
      {props.children}
    </div>
  )
}

function describe(
  request: PermissionRequest,
  root: string,
  memory: MemoryAsk | undefined,
): { verb: string; code: string; more?: string } {
  if (memory !== undefined) {
    const scope = memory.scope === undefined ? '' : `${SCOPE_NAME[memory.scope]} · `
    return {
      verb: request.kind === 'read' ? '读取长期记忆' : '修改长期记忆',
      code: `${scope}${memory.file}`,
    }
  }
  switch (request.kind) {
    case 'read':
      return { verb: '读取', code: relativePath(request.path, root) }
    case 'write':
      return {
        verb: request.tool === 'edit' ? '编辑' : '写入',
        code: relativePath(request.path, root),
      }
    case 'exec':
      return {
        verb: request.background === true ? '在后台运行' : '运行',
        code: request.command.split('\n')[0] ?? '',
        more: `${request.command}\n\n目录：${request.cwd}`,
      }
    case 'mcp':
      return {
        verb: '调用 MCP 工具',
        code: `${request.server}/${request.name}`,
        more: request.arguments,
      }
    case 'fetch':
      return { verb: '访问网页', code: request.host, more: request.url }
  }
}

function explain(
  request: PermissionRequest,
  mode: PermissionMode,
  memory: MemoryAsk | undefined,
): string {
  const where = `${MODE_TEXT[mode].chip}下，`
  if (memory !== undefined && request.kind === 'write') {
    const reach =
      memory.scope === 'project'
        ? '项目级记忆会写进这个项目之后每个新会话的开头。'
        : '用户级记忆会写进之后所有项目每个新会话的开头，每次修改都要单独确认。'
    return `Wanli 想改它跨会话记住的内容。${reach}改动内容见右侧，批准之前不会写入；当前会话不受影响。`
  }
  switch (request.kind) {
    case 'write':
      return `${where}写入项目内的文件前需要你确认。改动内容见右侧，批准之前不会写入磁盘。`
    case 'exec':
      return request.background === true
        ? `${where}执行命令前需要你确认。这个命令会在后台持续运行，直到被停止或会话结束；批准之前不会运行。`
        : `${where}执行命令前需要你确认。批准之前不会运行。`
    case 'mcp':
      return `${where}调用 MCP 工具前需要你确认。参数会发送给这个 MCP 服务器。`
    case 'fetch':
      return `${where}访问网页前需要你确认。完整的网址会发送给 ${request.host}，返回的内容不可信。`
    case 'read':
      return `${where}读取这个位置前需要你确认。`
  }
}

function Ask(props: { approval: Approval; waiting: number; live: Live }) {
  const store = useStore()
  const { approval } = props
  const [feedback, setFeedback] = useState('')
  const [sending, setSending] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const info = props.live.state.info
  const memory = memoryAsk(approval.request, approval.verdict)
  const text = describe(approval.request, info.projectRoot, memory)
  // The kernel never keeps an allow for user memory; a button that promised it would lie.
  const standing = memory === undefined || memory.scope === 'project'

  useEffect(() => {
    setFeedback('')
    setSending(false)
    input.current?.focus()
  }, [approval.requestId])

  const answer = (decision: 'allow' | 'deny', remember?: 'session' | 'project'): void => {
    if (sending) return
    setSending(true)
    const note = feedback.trim()
    void store
      .answer(approval.requestId, {
        decision,
        ...(remember ? { remember } : {}),
        ...(decision === 'deny' && note ? { feedback: note } : {}),
      })
      .finally(() => setSending(false))
  }

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (
        e.isComposing ||
        store.state.settingsOpen ||
        store.state.pricingOpen ||
        store.state.searchOpen ||
        store.state.memory ||
        store.state.undoConfirm ||
        store.state.rewindConfirm ||
        store.state.popover
      )
        return
      const target = e.target
      const elsewhere =
        target instanceof HTMLElement &&
        target !== input.current &&
        (target.tagName === 'BUTTON' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.tagName === 'INPUT' ||
          target.getAttribute('role') === 'link')
      if (e.key === 'Escape') {
        e.preventDefault()
        answer('deny')
      } else if (e.key === 'Enter' && !elsewhere) {
        e.preventDefault()
        // Feedback in the box is a refusal: Enter must never approve something the person argued against.
        answer(feedback.trim() ? 'deny' : 'allow')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const typed = feedback.trim() !== ''
  return (
    <div className="ask" role="alertdialog" aria-label="需要你的批准">
      <div className="ask-h">
        <Icon name="shield" />
        <span className="q">
          允许 Wanli {text.verb} <code>{text.code}</code> 吗？
        </span>
        {props.waiting > 1 && <span className="ask-n">还有 {props.waiting - 1} 项等待</span>}
      </div>
      <div className="ask-p" title={approval.verdict.reason}>
        {explain(approval.request, info.permissionMode, memory)}
      </div>
      {approval.origin && (
        <div className="ask-more">
          来自子 agent{approval.from ? `：${approval.from}` : ''}，不是主 agent。
        </div>
      )}
      {text.more && <div className="ask-more">{text.more}</div>}
      <input
        ref={input}
        className="ask-in"
        value={feedback}
        placeholder="不同意？告诉 Wanli 应该怎么改…"
        aria-label="拒绝时给 Wanli 的反馈"
        onChange={(e) => setFeedback(e.target.value)}
      />
      <div className="ask-b">
        <button type="button" className="btn g" disabled={sending} onClick={() => answer('deny')}>
          {typed ? '拒绝并发送反馈' : '拒绝'}
          <kbd>{typed ? 'Enter' : 'Esc'}</kbd>
        </button>
        <span style={{ flex: 1 }} />
        {standing && (
          <>
            <button
              type="button"
              className="btn"
              disabled={sending}
              onClick={() => answer('allow', 'project')}
            >
              本项目始终允许
            </button>
            <button
              type="button"
              className="btn"
              disabled={sending}
              onClick={() => answer('allow', 'session')}
            >
              本会话始终允许
            </button>
          </>
        )}
        <button type="button" className="btn p" disabled={sending} onClick={() => answer('allow')}>
          允许一次{!typed && <kbd>Enter</kbd>}
        </button>
      </div>
    </div>
  )
}

/** A question of the model (`ask_user`). Its text is model output: plain text, never Markdown, and no button here approves anything. */
function QuestionCard(props: { question: PendingQuestion }) {
  const store = useStore()
  const { question } = props
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setText('')
    setSending(false)
    // With choices the number keys pick one, so the box takes the focus only when asked for.
    if (question.options.length === 0) input.current?.focus()
    else input.current?.blur()
  }, [question.requestId])

  const answer = (value: string | undefined): void => {
    if (sending) return
    setSending(true)
    store.answerQuestion(question.requestId, value).finally(() => setSending(false))
  }

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (
        e.isComposing ||
        store.state.settingsOpen ||
        store.state.searchOpen ||
        store.state.memory ||
        store.state.undoConfirm ||
        store.state.rewindConfirm ||
        store.state.popover
      )
        return
      const target = e.target
      // Keys typed into another field (search, a setting) are not an answer.
      if (
        target instanceof HTMLElement &&
        target !== input.current &&
        (target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.tagName === 'INPUT' ||
          target.isContentEditable)
      )
        return
      const typed = text.trim()
      // A digit typed into the box is the start of an answer, not a choice.
      const typing = target === input.current
      const onButton = target instanceof HTMLElement && target.tagName === 'BUTTON'
      if (e.key === 'Escape') {
        e.preventDefault()
        answer(undefined)
      } else if (e.key === 'Enter' && typed !== '' && !onButton) {
        e.preventDefault()
        answer(typed)
      } else if (!typing && /^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const picked = question.options[Number(e.key) - 1]
        if (picked === undefined) return
        e.preventDefault()
        answer(picked)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  return (
    <div className="ask question" role="alertdialog" aria-label="Wanli 有一个问题">
      <div className="ask-h">
        <Icon name="info" />
        <span className="q">Wanli 想问你</span>
      </div>
      <div className="ask-more">{question.question}</div>
      {question.options.length > 0 && (
        <div className="question-o">
          {question.options.map((option, index) => (
            <button
              key={option}
              type="button"
              className="btn"
              disabled={sending}
              onClick={() => answer(option)}
            >
              <kbd>{index + 1}</kbd>
              {option}
            </button>
          ))}
        </div>
      )}
      <input
        ref={input}
        className="ask-in"
        value={text}
        maxLength={10000}
        placeholder={question.options.length > 0 ? '或者用自己的话回答…' : '输入回答…'}
        aria-label="回答"
        onChange={(e) => setText(e.target.value)}
      />
      <div className="ask-b">
        <button
          type="button"
          className="btn g"
          disabled={sending}
          onClick={() => answer(undefined)}
        >
          不回答<kbd>Esc</kbd>
        </button>
        <button
          type="button"
          className="btn g"
          title="停止这一轮"
          onClick={() => void store.abort()}
        >
          停止
        </button>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="btn p"
          disabled={sending || text.trim() === ''}
          onClick={() => answer(text.trim())}
        >
          回答<kbd>Enter</kbd>
        </button>
      </div>
    </div>
  )
}

/** Shown above the input while the session is in plan mode: what the mode does, and the way out. */
function PlanBar(props: { back: PermissionMode; ready: boolean; disabled: boolean }) {
  const store = useStore()
  return (
    <div className="planbar" role="region" aria-label="计划模式">
      <Icon name="list" />
      <span>
        {props.ready
          ? `计划就绪。批准后切换到「${MODE_TEXT[props.back].name}」并开始执行；想调整就继续提要求。`
          : '计划模式：只读。Wanli 只调查并给出计划，写入、命令和 MCP 调用一律拒绝。'}
      </span>
      <button
        type="button"
        className="btn sm g"
        disabled={props.disabled}
        onClick={() => void store.leavePlan()}
      >
        退出计划模式
      </button>
      {props.ready && (
        <button
          type="button"
          className="btn sm p"
          disabled={props.disabled}
          onClick={() => void store.approvePlan()}
        >
          批准计划并执行
        </button>
      )}
    </div>
  )
}

const TODO_MARK: Record<TodoItem['status'], string> = {
  pending: '○',
  in_progress: '◐',
  completed: '✓',
}
const TODO_STATUS_TEXT: Record<TodoItem['status'], string> = {
  pending: '待办',
  in_progress: '进行中',
  completed: '已完成',
}

/** The model's todo list. Its text is model output and is shown as plain text. */
function Todos(props: { todos: TodoItem[] }) {
  const [open, setOpen] = useState(true)
  const { todos } = props
  const done = todosDone(todos)
  const active = todos.find((item) => item.status === 'in_progress')
  return (
    <div className="todos" role="region" aria-label="待办列表">
      <button type="button" className="todos-h" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="list" size="s" />
        <span className="t">待办</span>
        <span className="n">
          {done}/{todos.length}
        </span>
        {!open && active && <span className="cur">{active.content}</span>}
        <Icon name="chevron" size="xs" className={open ? 'chev open' : 'chev'} />
      </button>
      <div className="todos-bar" aria-hidden="true">
        <i style={{ width: `${Math.round((done / Math.max(1, todos.length)) * 100)}%` }} />
      </div>
      {open && (
        <ul>
          {todos.map((item, index) => (
            <li key={index} className={item.status}>
              <span className="m" role="img" aria-label={TODO_STATUS_TEXT[item.status]}>
                {TODO_MARK[item.status]}
              </span>
              <span className="c">{item.content}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function Dock(props: { live: Live }) {
  const app = useApp()
  const store = useStore()
  const back = store.planBack()
  const { live } = props
  const state = live.state
  const view = state.view
  const project = app.projects.find((p) => p.id === live.projectId)
  const chips = (
    <Chips
      info={state.info}
      ratio={view.usage.contextRatio}
      projectName={project?.name ?? ''}
      engine={live.engine}
    />
  )
  return (
    <div className="dock">
      <div className="col" style={{ position: 'relative' }}>
        {view.todos.some((item) => item.status !== 'completed') && <Todos todos={view.todos} />}
        {view.approval ? (
          <>
            <Ask approval={view.approval} waiting={view.approvalsWaiting} live={live} />
            <div className="under">{chips}</div>
          </>
        ) : view.question ? (
          <>
            <QuestionCard
              key={`${live.summary.meta.id}:${view.question.requestId}`}
              question={view.question}
            />
            <div className="under">{chips}</div>
          </>
        ) : (
          <>
            {back && !state.closed && (
              <PlanBar
                back={back}
                ready={store.planReady()}
                disabled={view.running || app.busy !== undefined}
              />
            )}
            <Composer
              draftKey={live.summary.meta.id}
              placeholder={
                state.closed
                  ? '连接已断开，重新连接后继续'
                  : view.running
                    ? '回合进行中… 按 Esc 停止'
                    : view.turns.length > 0
                      ? '继续提要求…'
                      : '描述任务。输入 @ 引用文件，输入 / 使用命令'
              }
              running={view.running}
              disabled={state.closed !== undefined || app.busy !== undefined}
              chips={chips}
            />
          </>
        )}
        {app.popover === 'mode' && <ModePopover up style={{ left: view.approval ? 90 : 118 }} />}
      </div>
    </div>
  )
}

export function Home() {
  const store = useStore()
  const app = useApp()
  const project = app.projects.find((p) => p.id === app.projectId)
  const last = project ? app.lastInfo[project.id] : undefined
  // What the last session ran in says nothing once the engine has been changed.
  const info =
    last && (last.sandbox.native?.requested === true) === (app.settings?.sandboxEngine === 'native')
      ? last
      : undefined
  if (!project) {
    return (
      <div className="guide">
        <Icon name="folder" />
        <h2>先添加一个项目</h2>
        <p>项目是 Wanli 工作的文件夹。会话、权限和快照都按项目保存。</p>
        <div className="acts">
          <button type="button" className="btn p" onClick={() => void store.addProject()}>
            选择文件夹…
          </button>
        </div>
      </div>
    )
  }
  const failed =
    app.openError && app.openError.sessionId === undefined ? app.openError.message : undefined
  return (
    <div className="home">
      <h1>
        今天在
        <button
          type="button"
          className="pj"
          onClick={() => store.set({ popover: app.popover === 'project' ? undefined : 'project' })}
        >
          <Icon name="folder" />
          {project.name}
        </button>
        里做点什么？
      </h1>
      <Composer
        draftKey={`home:${project.id}`}
        placeholder="描述任务。输入 @ 引用文件，输入 / 使用命令"
        running={false}
        disabled={app.opening !== undefined}
        chips={<Chips info={info} ratio={0} projectName={project.name} home />}
      >
        {app.popover === 'mode' && <ModePopover style={{ left: 86, top: 138 }} />}
        {app.popover === 'project' && (
          <div className="pop menu" style={{ left: 44, top: 138 }} role="menu">
            {app.projects.map((p) => (
              <button
                type="button"
                key={p.id}
                className={p.id === project.id ? 'opt on' : 'opt'}
                onClick={() => store.goHome(p.id)}
              >
                <Icon name="folder" />
                <div>
                  {p.name}
                  <div className="pth">{p.path}</div>
                </div>
              </button>
            ))}
            <button type="button" className="opt" onClick={() => void store.addProject()}>
              <Icon name="plus" />
              添加项目…
            </button>
          </div>
        )}
      </Composer>
      {failed && (
        <div className="ban bad under-home" role="alert">
          <Icon name="alert" />
          <span>没能开始会话：{failed}</span>
          <button
            type="button"
            className="ib"
            aria-label="关闭提示"
            onClick={() => store.dismissError()}
          >
            <Icon name="x" size="s" />
          </button>
        </div>
      )}
      {app.opening && (
        <div className="working under-home">
          <i className="spin" />
          正在启动…
        </div>
      )}
      <RecentSessions projectId={project.id} />
      <div className="keys">
        <span>
          <kbd>Ctrl N</kbd>新会话
        </span>
        <span>
          <kbd>Ctrl K</kbd>搜索会话
        </span>
        <span>
          <kbd>Shift Tab</kbd>切换权限模式
        </span>
        <span>
          <kbd>Ctrl Z</kbd>撤销上一回合的改动
        </span>
      </div>
    </div>
  )
}

function RecentSessions(props: { projectId: string }) {
  const store = useStore()
  const app = useApp()
  const byId = new Map<
    string,
    {
      id: string
      title: string
      updatedAt: string
      sortTs: number
      waiting: boolean
      running: boolean
    }
  >()
  for (const session of app.sessions[props.projectId] ?? []) {
    if (session.title === '') continue
    const live = app.live[session.meta.id]
    const waiting =
      live?.state.view.approval !== undefined || live?.state.view.question !== undefined
    const running = live?.state.view.running === true
    byId.set(session.meta.id, {
      id: session.meta.id,
      title: session.title,
      updatedAt: session.updatedAt,
      sortTs: Date.parse(session.updatedAt) || 0,
      waiting,
      running,
    })
  }
  for (const live of Object.values(app.live)) {
    if (live.projectId !== props.projectId) continue
    const id = live.summary.meta.id
    const title = live.state.view.turns[0]?.user.trim() || live.summary.title
    if (title === '') continue
    const waiting = live.state.view.approval !== undefined || live.state.view.question !== undefined
    const running = live.state.view.running === true
    const existing = byId.get(id)
    const liveTs = Date.parse(live.summary.updatedAt) || 0
    const sortTs = Math.max(existing?.sortTs ?? 0, liveTs) || (waiting || running ? app.now : 0)
    const updatedAt =
      existing && existing.sortTs >= liveTs
        ? existing.updatedAt
        : live.summary.updatedAt || new Date(app.now).toISOString()
    byId.set(id, {
      id,
      title: existing?.title || title,
      updatedAt,
      sortTs,
      waiting,
      running,
    })
  }
  const items = [...byId.values()]
    .sort(
      (a, b) =>
        Number(b.waiting) - Number(a.waiting) ||
        Number(b.running) - Number(a.running) ||
        b.sortTs - a.sortTs,
    )
    .slice(0, 3)
  if (items.length === 0) return null
  return (
    <div className="home-recents" aria-label="最近会话">
      <div className="home-rec-h">最近会话</div>
      <div className="home-rec-grid">
        {items.map((session) => (
          <button
            type="button"
            key={session.id}
            className="home-rec"
            onClick={() => void store.openSession(session.id)}
          >
            <span className="home-rec-t">{session.title}</span>
            <span className="home-rec-m">
              {session.waiting ? (
                <span className="tag-a">
                  <i className="dot a" />
                  待处理
                </span>
              ) : session.running ? (
                <i className="spin" />
              ) : null}
              <span>{formatAge(session.updatedAt, app.now)}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}
