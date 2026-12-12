import { useMemo, useState } from 'react'
import type { ServerInfo } from '../../../../../src/core/protocol.ts'
import type { BackgroundCommandStatus } from '../../../../../src/core/types.ts'
import type { Live } from '../app/store.ts'
import { highlight, languageOf, type Token } from '../markdown/highlight.ts'
import type { DiffLine } from '../state/diff.ts'
import {
  formatClock,
  formatCost,
  formatCount,
  formatDuration,
  networkText,
} from '../state/format.ts'
import type { FileChange } from '../state/view.ts'
import { MODE_TEXT, useApp, useStore } from './context.tsx'
import { Icon } from './icons.tsx'

type CodeLine = Extract<DiffLine, { text: string; kind: 'ctx' | 'add' | 'del' }>

/** Highlighted code of one line, with the changed range wrapped in `<em>`. */
function Code(props: { line: CodeLine; language: string }) {
  const { line } = props
  const tokens = useMemo(() => highlight(line.text, props.language), [line.text, props.language])
  const span = (token: Token, text: string, key: string) =>
    token.kind ? (
      <span key={key} className={`tk-${token.kind}`}>
        {text}
      </span>
    ) : (
      text
    )
  if (!line.mark)
    return <span className="cd">{tokens.map((t, i) => span(t, t.text, String(i)))}</span>
  const [from, to] = line.mark
  const before: React.ReactNode[] = []
  const inside: React.ReactNode[] = []
  const after: React.ReactNode[] = []
  let at = 0
  tokens.forEach((token, i) => {
    const end = at + token.text.length
    const a = Math.max(at, Math.min(from, end))
    const b = Math.max(at, Math.min(to, end))
    if (a > at) before.push(span(token, token.text.slice(0, a - at), `${i}a`))
    if (b > a) inside.push(span(token, token.text.slice(a - at, b - at), `${i}b`))
    if (end > b) after.push(span(token, token.text.slice(b - at), `${i}c`))
    at = end
  })
  return (
    <span className="cd">
      {before}
      {inside.length > 0 && <em>{inside}</em>}
      {after}
    </span>
  )
}

function Unified(props: { lines: DiffLine[]; language: string }) {
  return (
    <div className="dw">
      {props.lines.map((line, i) => {
        if (line.kind === 'hunk')
          return (
            <div key={i} className="dl hk">
              {line.text}
            </div>
          )
        if (line.kind === 'note')
          return (
            <div key={i} className="dl nt">
              {line.text}
            </div>
          )
        return (
          <div
            key={i}
            className={line.kind === 'add' ? 'dl add' : line.kind === 'del' ? 'dl del' : 'dl'}
          >
            <span className="a">{line.oldNo ?? ''}</span>
            <span className="b">{line.newNo ?? ''}</span>
            <span className="g">{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}</span>
            <Code line={line} language={props.language} />
          </div>
        )
      })}
    </div>
  )
}

/** Old on the left, new on the right; a removed run is paired with the added run after it. */
function Split(props: { lines: DiffLine[]; language: string }) {
  const cells: React.ReactNode[] = []
  const side = (line: CodeLine | undefined, key: string, old: boolean) =>
    line ? (
      <div
        key={key}
        className={line.kind === 'add' ? 'dl add' : line.kind === 'del' ? 'dl del' : 'dl'}
      >
        <span className="a">{old ? line.oldNo : line.newNo}</span>
        <span className="g">{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}</span>
        <Code line={line} language={props.language} />
      </div>
    ) : (
      <div key={key} className="dl pad" />
    )
  const { lines } = props
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line) break
    if (line.kind === 'hunk' || line.kind === 'note') {
      cells.push(
        <div key={i} className={line.kind === 'hunk' ? 'dl hk' : 'dl nt'}>
          {line.text}
        </div>,
      )
      i++
    } else if (line.kind === 'ctx') {
      cells.push(side(line, `${i}l`, true), side(line, `${i}r`, false))
      i++
    } else {
      const dels: CodeLine[] = []
      const adds: CodeLine[] = []
      for (let l = lines[i]; l?.kind === 'del'; l = lines[++i]) dels.push(l)
      for (let l = lines[i]; l?.kind === 'add'; l = lines[++i]) adds.push(l)
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
        cells.push(side(dels[k], `${i}.${k}l`, true), side(adds[k], `${i}.${k}r`, false))
      }
    }
  }
  return <div className="dw">{cells}</div>
}

function FileCard(props: { file: FileChange; split: boolean }) {
  const { file } = props
  const [open, setOpen] = useState(true)
  const slash = file.path.lastIndexOf('/')
  const language = languageOf(file.path)
  return (
    <div className="file">
      <button type="button" className="file-h" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron" size="xs" className={open ? '' : 'shut'} />
        <span className="p">
          <bdi>
            {file.path.slice(0, slash + 1)}
            <b>{file.path.slice(slash + 1)}</b>
          </bdi>
        </span>
        {file.added > 0 && <span className="pl">+{file.added}</span>}
        {file.removed > 0 && <span className="mi">−{file.removed}</span>}
        {file.pending ? (
          <span className="badge">待批准 · 尚未写入</span>
        ) : (
          <span className="badge mute">已写入</span>
        )}
      </button>
      {open && (
        <div className={props.split ? 'diff split' : 'diff'}>
          {file.diffs.map((diff, i) =>
            props.split ? (
              <Split key={i} lines={diff.lines} language={language} />
            ) : (
              <Unified key={i} lines={diff.lines} language={language} />
            ),
          )}
          {file.note && <div className="dl nt">{file.note}</div>}
        </div>
      )}
    </div>
  )
}

function DiffTab(props: { live: Live }) {
  const app = useApp()
  const view = props.live.state.view
  const pending = view.files.some((f) => f.pending)
  const memoryPending =
    view.approval?.request.tool === 'memory' && view.approval.request.kind === 'write'
  if (view.files.length === 0) {
    return (
      <div className="pane-empty">
        这一回合还没有改动文件。
        <br />
        Wanli 编辑或写入文件后，改动会显示在这里。
      </div>
    )
  }
  return (
    <>
      {view.files.map((file) => (
        <FileCard key={`${file.path}:${file.pending}`} file={file} split={app.paneWide} />
      ))}
      <div className="hint">
        <Icon name="history" size="s" />
        <span>
          {memoryPending
            ? '长期记忆不在项目里，快照不包含它：批准后不能用“撤销”或“快照”还原，要改回去请在侧栏的“记忆”里编辑。'
            : !props.live.state.info.checkpoints
              ? '这个项目没有开启快照，写入后的改动不能在这里撤销。'
              : pending
                ? '写入前会自动保存一份快照。批准后如果不满意，可以在“快照”里把文件恢复到这一回合之前。'
                : '这一回合开始前保存了快照。如果不满意，可以在“快照”里把文件恢复到这一回合之前。'}
        </span>
      </div>
    </>
  )
}

function SnapshotsTab(props: { live: Live }) {
  const store = useStore()
  const app = useApp()
  const state = props.live.state
  const view = state.view
  const lastTurn = view.turns.findLast((t) => !t.undone)
  const file = lastTurn?.files[0]
  const idle = !view.running && !state.closed && app.busy === undefined
  return (
    <>
      <div className="sec-t">工作区快照</div>
      {view.snapshots.length === 0 ? (
        <div className="pane-empty">
          {state.info.checkpoints
            ? '还没有快照。每个回合开始前会自动保存一份。'
            : '这个项目没有开启快照。'}
        </div>
      ) : (
        <div className="tlw">
          <div className="pt now">
            <i className="o" />
            <div className="x">
              <b>当前</b>
              <span>
                <span className="el">
                  {lastTurn ? `回合 ${lastTurn.index} 之后` : '所有回合都已撤销'}
                  {file ? ' · ' : ''}
                  {file && <code>{file.path}</code>}
                </span>
                {file && file.added > 0 && <span className="pl">+{file.added}</span>}
                {file && file.removed > 0 && <span className="mi">−{file.removed}</span>}
                {lastTurn && lastTurn.files.length > 1 && (
                  <span>等 {lastTurn.files.length} 个文件</span>
                )}
              </span>
            </div>
          </div>
          {view.snapshots.map((point) => (
            <div key={point.turn} className={point.undone ? 'pt gone' : 'pt'}>
              <i className="o" />
              <div className="x">
                <b>回合 {point.turn} 之前</b>
                <span>
                  <span className="el">
                    {formatClock(point.ts)} · {point.undone ? '已恢复到更早的状态' : point.label}
                  </span>
                </span>
              </div>
              {!point.undone && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={!idle}
                  title={point.steps > 1 ? `会依次撤销 ${point.steps} 个回合的文件改动` : undefined}
                  onClick={() => store.askUndo(point.steps, point)}
                >
                  <Icon name="undo" size="s" />
                  恢复到这里
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      <div className="hint" style={{ paddingTop: 0 }}>
        <Icon name="info" size="s" />
        <span>
          恢复只还原文件，不回退对话；恢复后会告诉模型哪些文件被还原了。被 .gitignore
          忽略的文件和项目外的改动不在快照里。
        </span>
      </div>
      <div className="sep" />
      <UsageSection live={props.live} />
    </>
  )
}

/** Stops one background command; the model learns of it the next time it reads the output. */
function BackgroundStop(props: { id: string }) {
  const store = useStore()
  const [busy, setBusy] = useState(false)
  return (
    <button
      type="button"
      className="btn sm"
      style={{ marginLeft: 8 }}
      disabled={busy}
      title="停止这个后台命令和它启动的所有进程"
      onClick={() => {
        setBusy(true)
        void store.stopBackground(props.id).finally(() => setBusy(false))
      }}
    >
      {busy ? '停止中…' : '停止'}
    </button>
  )
}

function backgroundState(job: BackgroundCommandStatus): string {
  if (job.state === 'running') return '运行中'
  if (job.state === 'stopped') {
    return job.stoppedBy === 'user'
      ? '已由你停止'
      : job.stoppedBy === 'model'
        ? '已由 Wanli 停止'
        : job.stoppedBy === 'abort'
          ? '回合中断时已停止'
          : '已停止'
  }
  return job.exitCode !== undefined ? `已退出（${job.exitCode}）` : '已被终止'
}

function BackgroundSection(props: { jobs: BackgroundCommandStatus[] }) {
  if (props.jobs.length === 0) return null
  return (
    <>
      <div className="sec-t">后台命令</div>
      {props.jobs.map((job) => (
        <div className="srv" key={job.id} title={job.command}>
          <i
            className={
              job.state === 'running'
                ? 'dot'
                : job.state === 'exited' && job.exitCode !== 0
                  ? 'dot r'
                  : 'dot a'
            }
          />
          <span className="nm">
            <code>{job.command.split('\n')[0]}</code>
          </span>
          <span className="rt">{backgroundState(job)}</span>
          {job.state === 'running' && <BackgroundStop id={job.id} />}
        </div>
      ))}
      <div className="warns">后台命令在会话关闭、切换权限模式或中断回合时结束。</div>
      <div className="sep" />
    </>
  )
}

/** Reconnects one failed MCP server in place; a running turn goes on. */
function McpRetry(props: { server: string }) {
  const store = useStore()
  const [busy, setBusy] = useState(false)
  return (
    <button
      type="button"
      className="btn sm"
      style={{ marginLeft: 8 }}
      disabled={busy}
      title="重新连接这个 MCP 服务器并刷新它的工具列表；会话和正在进行的回合不受影响"
      onClick={() => {
        setBusy(true)
        void store.reconnectMcp(props.server).finally(() => setBusy(false))
      }}
    >
      {busy ? '连接中…' : '重试'}
    </button>
  )
}

const LSP_STATE_TEXT = {
  idle: '未启动 · 读写匹配的文件时启动',
  starting: '启动中',
  ready: '运行中',
  failed: '启动失败',
  disabled: '已停用',
} as const

/** Stops one language server and starts it again; a running turn goes on. */
function LspRestart(props: { server: string; failed: boolean }) {
  const store = useStore()
  const [busy, setBusy] = useState(false)
  return (
    <button
      type="button"
      className="btn sm"
      style={{ marginLeft: 8 }}
      disabled={busy}
      title="停止并重新启动这个语言服务器；会话和正在进行的回合不受影响"
      onClick={() => {
        setBusy(true)
        void store.restartLsp(props.server).finally(() => setBusy(false))
      }}
    >
      {busy ? '启动中…' : props.failed ? '重试' : '重启'}
    </button>
  )
}

function LspSection(props: { servers: ServerInfo['lsp'] }) {
  const { servers } = props
  return (
    <div className="pane-card">
      <div className="sec-t">语言服务器</div>
      {servers.length === 0 && (
        <div className="warns">
          没有配置语言服务器。在用户级配置的 lsp.servers 里添加后，编辑文件时会把诊断反馈给模型。
        </div>
      )}
      {servers.map((server) => (
        <div className="srv" key={server.name} title={server.error ?? server.extensions.join(' ')}>
          <i
            className={
              server.state === 'ready' ? 'dot' : server.state === 'failed' ? 'dot r' : 'dot a'
            }
          />
          <span className="nm">{server.name}</span>
          <span className="rt">
            {LSP_STATE_TEXT[server.state]}
            {server.state !== 'disabled' && server.sandbox === 'sandboxed' && ' · 沙箱内'}
            {server.state !== 'disabled' && server.sandbox === 'unconfined' && ' · 不受沙箱限制'}
          </span>
          {(server.state === 'failed' || server.state === 'ready') && (
            <LspRestart server={server.name} failed={server.state === 'failed'} />
          )}
        </div>
      ))}
      {servers.some((s) => s.state === 'failed' && s.error) && (
        <div className="warns">
          {servers
            .filter((s) => s.state === 'failed' && s.error)
            .map((s) => (
              <div key={s.name}>
                {s.name}：{s.error}
              </div>
            ))}
        </div>
      )}
    </div>
  )
}

function UsageSection(props: { live: Live }) {
  const store = useStore()
  const app = useApp()
  const state = props.live.state
  const usage = state.view.usage
  const info = state.info
  const idle = !state.view.running && app.busy === undefined
  return (
    <>
      <div className="pane-card">
        <div className="sec-t">本会话用量</div>
        <div className="kv">
          <span>输入</span>
          <b>{formatCount(usage.input)}</b>
        </div>
        <div className="kv">
          <span>其中缓存命中</span>
          <b>{formatCount(usage.cached)}</b>
        </div>
        {usage.cacheWrite > 0 && (
          <div className="kv">
            <span>其中写入缓存</span>
            <b>{formatCount(usage.cacheWrite)}</b>
          </div>
        )}
        <div className="kv">
          <span>输出</span>
          <b>{formatCount(usage.output)}</b>
        </div>
        <div className="kv">
          <span>子 agent</span>
          <b>{formatCount(usage.subagent)}</b>
        </div>
        <div className="kv">
          <span>费用</span>
          <b>
            {usage.cost === undefined
              ? '未配置单价'
              : `${usage.costApproximate ? '≈ ' : ''}${formatCost(usage.cost, usage.currency)}`}
          </b>
        </div>
        {usage.cost !== undefined && usage.costApproximate && (
          <div className="warns">
            写入缓存的输入没有配置单价，暂按输入单价计算，实际费用可能更高。
          </div>
        )}
        <div className="kv">
          <span />
          <button type="button" className="lnk" onClick={() => void store.openPricing()}>
            {usage.cost === undefined ? '设置单价' : '修改单价'}
          </button>
        </div>
        <div className="kv" style={{ marginTop: 6 }}>
          <span>上下文</span>
          <b>
            {formatCount(usage.contextUsed)} / {formatCount(usage.contextWindow)}
          </b>
        </div>
        <div className="meter">
          <i style={{ width: `${(usage.contextRatio * 100).toFixed(1)}%` }} />
        </div>
      </div>
      <BackgroundSection jobs={info.background} />
      <div className="pane-card">
        <div className="sec-t">MCP 服务器</div>
        {info.mcp.length === 0 && <div className="warns">这个项目没有配置 MCP 服务器。</div>}
        {info.mcp.map((server) => (
          <div
            className="srv"
            key={server.name}
            title={
              [server.error, server.hint].filter(Boolean).join('\n') || server.tools.join('\n')
            }
          >
            <i
              className={
                server.state === 'connected' ? 'dot' : server.state === 'failed' ? 'dot r' : 'dot a'
              }
            />
            <span className="nm">{server.name}</span>
            <span className="rt">
              {server.state === 'connected'
                ? `${server.tools.length} 个工具 · ${info.permissionMode === 'yolo' ? '直接调用' : info.permissionMode === 'read-only' ? '只读模式下拒绝' : '调用前询问'}`
                : server.state === 'failed'
                  ? '连接失败'
                  : '已停用'}
              {server.state !== 'disabled' && server.sandbox === 'sandboxed' && ' · 沙箱内'}
              {server.state !== 'disabled' && server.sandbox === 'unconfined' && ' · 不受沙箱限制'}
            </span>
            {server.state === 'failed' && <McpRetry server={server.name} />}
          </div>
        ))}
        {info.mcp.some((s) => s.state === 'failed' && s.error) && (
          <div className="warns">
            {info.mcp
              .filter((s) => s.state === 'failed' && s.error)
              .map((s) => (
                <div key={s.name}>
                  {s.name}：{s.error}
                  {s.hint && <div>提示：{s.hint}</div>}
                </div>
              ))}
          </div>
        )}
      </div>
      <LspSection servers={info.lsp} />
      <div className="pane-card">
        <div className="sec-t">运行环境</div>
        <div className="kv">
          <span>权限模式</span>
          <b>{MODE_TEXT[info.permissionMode].name}</b>
        </div>
        <div className="kv">
          <span>沙箱</span>
          <b>
            {info.sandbox.active
              ? `${info.sandbox.native?.active ? '原生 MXC' : info.sandbox.backend} · ${networkText(info.sandbox).short}`
              : info.sandbox.native?.requested && info.sandbox.mode !== 'off'
                ? '原生 MXC 未启用，命令被拒绝'
                : '未启用'}
          </b>
        </div>
        <div className="kv">
          <span>模型</span>
          <b>{info.provider.model}</b>
        </div>
        <div className="kv">
          <span>Wanli</span>
          <b>{info.version}</b>
        </div>
      </div>
    </>
  )
}

function Commands(props: { live: Live }) {
  const commands = props.live.state.view.commands
  if (commands.length === 0) return <div className="pane-empty">这一回合还没有运行命令。</div>
  return (
    <>
      {commands.map((command) => (
        <div className="cmd" key={command.id}>
          <div className="cmd-h">
            <span>{command.command}</span>
            <span className="r" style={command.failed ? { color: 'var(--red)' } : undefined}>
              {command.failed ? '失败 · ' : ''}
              {command.durationMs === undefined ? '' : formatDuration(command.durationMs)}
            </span>
          </div>
          <pre>
            {command.output.length > 20_000
              ? `${command.output.slice(0, 20_000)}\n…`
              : command.output}
          </pre>
        </div>
      ))}
    </>
  )
}

export function Pane(props: { live: Live }) {
  const store = useStore()
  const app = useApp()
  const view = props.live.state.view
  const tab = app.paneTab
  const tabButton = (id: typeof tab, label: string, count?: number) => (
    <button
      type="button"
      role="tab"
      aria-selected={!app.terminal && tab === id}
      className={!app.terminal && tab === id ? 'tab on' : 'tab'}
      onClick={() => store.set({ paneTab: id, terminal: false })}
    >
      {label}
      {count !== undefined && <span className="c">{count}</span>}
    </button>
  )
  return (
    <div className={app.paneWide ? 'pane wide' : 'pane'}>
      <div className="pane-h" role="tablist">
        {tabButton('diff', '改动', view.files.length)}
        {tabButton('snapshots', '快照', view.snapshots.length)}
        {tabButton('usage', '用量')}
        {app.terminal && (
          <span className="tab on">
            命令<span className="c">{view.commands.length}</span>
          </span>
        )}
        <span style={{ flex: 1 }} />
        {tab === 'diff' && !app.terminal && (
          <button
            type="button"
            className={app.paneWide ? 'ib on' : 'ib'}
            title="左右对比"
            aria-label="左右对比"
            onClick={() => store.set({ paneWide: !app.paneWide })}
          >
            <Icon name="split" />
          </button>
        )}
        <button
          type="button"
          className="ib"
          aria-label="关闭面板"
          onClick={() => store.set({ pane: false, terminal: false })}
        >
          <Icon name="x" />
        </button>
      </div>
      <div className="pane-b" role="tabpanel">
        {app.terminal ? (
          <Commands live={props.live} />
        ) : tab === 'diff' ? (
          <DiffTab live={props.live} />
        ) : tab === 'snapshots' ? (
          <SnapshotsTab live={props.live} />
        ) : (
          <UsageSection live={props.live} />
        )}
      </div>
    </div>
  )
}
