import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Live } from '../app/store.ts'
import { Markdown, type MarkdownActions } from '../markdown/Markdown.tsx'
import { formatCost, formatDuration, formatSpan, formatTokens } from '../state/format.ts'
import { diagnosticsTotals, type Item, type ToolRow, type TurnView } from '../state/view.ts'
import { useStore } from './context.tsx'
import { Icon, type IconName } from './icons.tsx'

const ROW_ICON: Record<ToolRow['kind'], IconName> = {
  bash: 'terminal',
  read: 'file',
  glob: 'search',
  grep: 'search',
  edit: 'pencil',
  write: 'pencil',
  task: 'bot',
  mcp: 'plug',
  other: 'wrench',
}

const APPROVAL_TEXT = { approved: '已批准', denied: '已拒绝', blocked: '已阻止' } as const

const END_TEXT: Record<string, string> = {
  aborted: '已停止这一回合。',
  length: '模型的输出达到长度上限，回答可能不完整。',
  max_steps: '这一回合达到了步数上限，已停下。',
  token_budget: '这一回合用完了 token 预算，已停下。',
  empty: '模型没有给出回答。',
}

function Row(props: { row: ToolRow; nested?: boolean }) {
  const { row } = props
  const [open, setOpen] = useState(false)
  if (row.state === 'waiting') {
    return (
      <div className="wait">
        <Icon name={ROW_ICON[row.kind]} size="s" />
        {row.label} <code>{row.code}</code>
        {row.added !== undefined && row.added > 0 && <span className="pl">+{row.added}</span>}
        {row.removed !== undefined && row.removed > 0 && <span className="mi">−{row.removed}</span>}
        <span className="st">
          <i className="dot a" />
          等待你的批准
        </span>
      </div>
    )
  }
  const problems = row.diagnostics ? diagnosticsTotals(row.diagnostics) : undefined
  const right =
    row.approval !== undefined &&
    !(row.kind === 'bash' && row.approval === 'approved' && row.durationMs !== undefined)
      ? { text: APPROVAL_TEXT[row.approval], cls: row.approval === 'approved' ? 'r ok' : 'r bad' }
      : row.state === 'interrupted'
        ? { text: '已中断', cls: 'r' }
        : row.kind === 'bash'
          ? row.durationMs !== undefined
            ? { text: formatDuration(row.durationMs), cls: 'r' }
            : undefined
          : row.summary
            ? { text: row.summary, cls: row.tone === 'bad' ? 'r bad' : 'r' }
            : undefined
  return (
    <>
      <button type="button" className="row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={ROW_ICON[row.kind]} size="s" />
        {row.label && <span className="lb">{row.label}</span>}
        <code>{row.code}</code>
        {row.added !== undefined && row.added > 0 && <span className="pl">+{row.added}</span>}
        {row.removed !== undefined && row.removed > 0 && <span className="mi">−{row.removed}</span>}
        {row.kind === 'bash' && row.summary && (
          <span className={row.tone === 'bad' ? 'bad stt' : 'ok stt'}>{row.summary}</span>
        )}
        {row.state === 'running' && <i className="spin" />}
        {problems && (problems.errors > 0 || problems.warnings > 0) && (
          <span
            className={problems.errors > 0 ? 'bad stt' : 'stt'}
            title="语言服务器对这个文件的诊断，展开查看"
          >
            {[
              problems.errors > 0 ? `${problems.errors} 个错误` : '',
              problems.warnings > 0 ? `${problems.warnings} 个警告` : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        )}
        {problems?.unavailable && (
          <span className="stt" title="语言服务器没有及时给出诊断，展开查看原因">
            诊断不可用
          </span>
        )}
        {right && <span className={right.cls}>{right.text}</span>}
      </button>
      {open && (
        <div className="out">
          <div className="cap">参数</div>
          <div>{row.args || '（无）'}</div>
          <div className="cap">输出</div>
          {row.output === undefined ? '（还没有输出）' : clip(row.output) || '（空）'}
          {row.diagnostics?.map((run, i) => (
            <div key={i} className="diag">
              <div className="cap">
                诊断 · {run.server} · {run.file}
              </div>
              {run.outcome !== 'ok' ? (
                <div>
                  未取得诊断：{run.reason ?? (run.outcome === 'timeout' ? '超时' : '不可用')}
                </div>
              ) : run.shown.length === 0 ? (
                <div>没有问题。</div>
              ) : (
                <>
                  {run.shown.map((d, j) => (
                    <div key={j} className={d.severity === 'error' ? 'bad' : undefined}>
                      {d.severity === 'error' ? '错误' : '警告'} {d.line}:{d.column}
                      {d.code !== undefined ? ` ${d.code}` : ''}：{d.message}
                    </div>
                  ))}
                  {run.errors + run.warnings > run.shown.length && (
                    <div>…另有 {run.errors + run.warnings - run.shown.length} 条未显示</div>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  )
}

function clip(text: string): string {
  return text.length > 20_000
    ? `${text.slice(0, 20_000)}\n…（其余 ${text.length - 20_000} 个字符未显示）`
    : text
}

function SubCard(props: { row: ToolRow; actions: MarkdownActions }) {
  const { row } = props
  const sub = row.sub
  const [open, setOpen] = useState(true)
  if (!sub) return null
  const done = row.state === 'done' || row.state === 'error'
  const meta: string[] = []
  if (sub.steps > 0) meta.push(`${sub.steps} 步`)
  if (sub.tokens > 0) meta.push(`${formatTokens(sub.tokens)} tokens`)
  if (row.durationMs !== undefined) meta.push(formatDuration(row.durationMs))
  if (row.state === 'interrupted') meta.push('已中断')
  return (
    <div className="sub">
      <button type="button" className="sub-h" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="bot" />
        <b>{row.label}</b>
        <span className="ty">{sub.readOnly ? '子 agent · 只读' : '子 agent'}</span>
        <span className="r">{meta.join(' · ')}</span>
        {!done && row.state !== 'interrupted' ? <i className="spin" /> : null}
        <Icon name="chevron" size="xs" className={open ? '' : 'shut'} />
      </button>
      {open && sub.rows.length > 0 && (
        <div className="sub-b">
          {sub.rows.map((r) => (
            <Row key={r.id} row={r} nested />
          ))}
        </div>
      )}
      {open && (row.output !== undefined || sub.stream) && (
        <div className={row.state === 'error' ? 'sub-r bad' : 'sub-r'}>
          <Markdown text={row.output ?? sub.stream} actions={props.actions} />
        </div>
      )}
    </div>
  )
}

function Tools(props: { item: Extract<Item, { kind: 'tools' }>; actions: MarkdownActions }) {
  const { item } = props
  const [open, setOpen] = useState(true)
  return (
    <div className="act">
      {item.header && (
        <button type="button" className="act-h" aria-expanded={open} onClick={() => setOpen(!open)}>
          {item.header}
          <Icon name="chevron" size="xs" className={open ? '' : 'shut'} />
        </button>
      )}
      {(open || !item.header) && (
        <div className={item.rows.length > 1 ? 'act-list' : undefined}>
          {item.rows.map((row) =>
            row.kind === 'task' ? (
              <SubCard key={row.id} row={row} actions={props.actions} />
            ) : (
              <Row key={row.id} row={row} />
            ),
          )}
        </div>
      )}
    </div>
  )
}

function Think(props: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className="act-h" aria-expanded={open} onClick={() => setOpen(!open)}>
        {props.live ? '正在思考…' : '思考过程'}
        <Icon name="chevron" size="xs" className={open ? '' : 'shut'} />
      </button>
      {open && <div className="think">{props.text}</div>}
    </>
  )
}

const Turn = memo(function Turn(props: {
  turn: TurnView
  currency: string
  busy: boolean
  actions: MarkdownActions
  onUndo(): void
  onRewind(index: number): void
}) {
  const { turn } = props
  const meta: string[] = []
  if (turn.durationMs >= 1000) meta.push(formatSpan(turn.durationMs))
  if (turn.inputTokens > 0) meta.push(`${formatTokens(turn.inputTokens)} 输入`)
  if (turn.outputTokens > 0) meta.push(`${formatTokens(turn.outputTokens)} 输出`)
  if (turn.cost !== undefined && turn.cost > 0) meta.push(formatCost(turn.cost, props.currency))
  const lastItem = turn.items.at(-1)
  const idle =
    turn.running &&
    !(lastItem?.kind === 'text' && lastItem.live) &&
    !(
      lastItem?.kind === 'tools' &&
      lastItem.rows.some((r) => r.state === 'running' || r.state === 'waiting')
    )
  return (
    <div className="turn">
      {turn.plan && (
        <div className="plan-mark">
          <Icon name={turn.plan === 'on' ? 'list' : turn.plan === 'approved' ? 'check' : 'x'} />
          {turn.plan === 'on'
            ? '进入计划模式 · 只读'
            : turn.plan === 'approved'
              ? '计划已批准 · 开始执行'
              : '退出计划模式 · 计划未批准'}
        </div>
      )}
      {turn.skill && (
        <div className="plan-mark">
          <Icon name="list" />
          运行技能 {turn.skill} · 技能说明已作为这条消息发送
        </div>
      )}
      {turn.user !== '' && (
        <div className="msg-u">
          <div>{turn.user}</div>
        </div>
      )}
      {turn.items.map((item, i) => {
        switch (item.kind) {
          case 'think':
            return <Think key={item.key} text={item.text} live={item.live} />
          case 'tools':
            return <Tools key={item.key} item={item} actions={props.actions} />
          case 'notice':
            return (
              <div key={item.key} className={item.tone === 'bad' ? 'endnote bad' : 'endnote'}>
                <Icon name={item.tone === 'bad' ? 'alert' : 'history'} size="s" />
                {item.text}
              </div>
            )
          case 'text': {
            const final = !turn.running && i === turn.items.findLastIndex((x) => x.kind === 'text')
            return (
              <Markdown
                key={item.key}
                text={item.text}
                className={final ? 'md' : 'say md'}
                actions={props.actions}
              >
                {item.live && <span className="caret" />}
              </Markdown>
            )
          }
        }
      })}
      {idle && (
        <div className="working">
          <i className="spin" />
          正在处理…
        </div>
      )}
      {turn.end && END_TEXT[turn.end] && (
        <div className={turn.end === 'aborted' ? 'endnote' : 'endnote bad'}>
          <Icon name={turn.end === 'aborted' ? 'stop' : 'alert'} size="s" />
          {END_TEXT[turn.end]}
        </div>
      )}
      {!turn.running &&
        (turn.items.length > 0 || turn.undoable || turn.undone || turn.forkSeq !== undefined) && (
          <div className="tfoot">
            {turn.answer !== '' && (
              <button
                type="button"
                className="ib"
                title="复制回答"
                aria-label="复制回答"
                onClick={() => props.actions.onCopy(turn.answer)}
              >
                <Icon name="copy" size="s" />
              </button>
            )}
            {turn.undoable && (
              <button
                type="button"
                className="btn sm g"
                disabled={props.busy}
                onClick={props.onUndo}
              >
                <Icon name="undo" size="s" />
                撤销这一回合的改动
              </button>
            )}
            {turn.forkSeq !== undefined && (
              <button
                type="button"
                className="ib"
                title="回到这一回合之前（回退或分叉）"
                aria-label={`回到回合 ${turn.index} 之前`}
                disabled={props.busy}
                onClick={() => props.onRewind(turn.index)}
              >
                <Icon name="branch" size="s" />
              </button>
            )}
            {turn.undone && <span style={{ paddingLeft: 6 }}>这一回合的文件改动已撤销</span>}
            <span className="meta">{meta.join(' · ')}</span>
          </div>
        )}
    </div>
  )
})

export function Conversation(props: { live: Live }) {
  const store = useStore()
  const view = props.live.state.view
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const turns = view.turns.length
  const sessionId = props.live.summary.meta.id

  const actions = useMemo<MarkdownActions>(
    () => ({
      // Nothing navigates: the address goes to the clipboard and the person opens it where they choose.
      onLink: (href) => void store.copy(href, '链接已复制，可以粘贴到浏览器里打开'),
      onCopy: (text) => void store.copy(text),
    }),
    [store],
  )
  const onUndo = useMemo(() => () => store.askUndo(1), [store])
  const onRewind = useMemo(() => (index: number) => store.askRewind(index), [store])

  useLayoutEffect(() => {
    stick.current = true
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [sessionId, turns])

  useEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  })

  return (
    <div
      className="scroll"
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
      }}
    >
      <div className="col">
        {view.turns.length === 0 && (
          <div className="pane-empty" style={{ paddingTop: 80 }}>
            这个会话还没有内容。在下面描述任务开始。
          </div>
        )}
        {view.turns.map((turn) => (
          <Turn
            key={turn.key}
            turn={turn}
            currency={view.usage.currency}
            busy={store.state.busy !== undefined}
            actions={actions}
            onUndo={onUndo}
            onRewind={onRewind}
          />
        ))}
      </div>
    </div>
  )
}
