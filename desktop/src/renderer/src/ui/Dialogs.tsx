import { useEffect, useRef, useState } from 'react'
import type { Settings } from '../../../shared/api.ts'
import { MODES, type RewindConfirm, type UndoConfirm } from '../app/store.ts'
import { formatAge, formatClock } from '../state/format.ts'
import { MODE_TEXT, useApp, useStore } from './context.tsx'
import { Icon } from './icons.tsx'

/** What stands in for the app while it cannot work: starting, failed to start, or no usable environment. */
export function Guide() {
  const store = useStore()
  const app = useApp()
  if (app.boot === 'loading') {
    return (
      <div className="guide">
        <div className="working">
          <i className="spin" />
          正在检查运行环境…
        </div>
      </div>
    )
  }
  const env = app.env
  const failed = app.boot === 'failed' || !env
  return (
    <div className="guide">
      <Icon name="alert" />
      <h2>{failed ? 'Wanli 没能启动' : '这台电脑还不能运行 Wanli'}</h2>
      <p>{failed ? (app.bootError ?? '未知错误') : env.ok ? '' : env.reason}</p>
      {!failed && !env.ok && env.fix && (
        <div className="code fix">
          <div className="code-h">
            修复方法
            <button
              type="button"
              aria-label="复制"
              title="复制"
              onClick={() => void store.copy(env.fix ?? '')}
            >
              <Icon name="copy" size="s" />
            </button>
          </div>
          <pre>{env.fix}</pre>
        </div>
      )}
      {!failed && !env.ok && env.platform === 'win32' && (
        <p style={{ fontSize: 12.5 }}>Wanli 在 WSL 里运行命令和沙箱。装好之后回到这里重新检查。</p>
      )}
      <div className="acts">
        <button type="button" className="btn" onClick={() => store.set({ settingsOpen: true })}>
          设置
        </button>
        <button type="button" className="btn p" onClick={() => void store.recheckEnvironment()}>
          重新检查
        </button>
      </div>
    </div>
  )
}

export function SettingsDialog() {
  const store = useStore()
  const app = useApp()
  const settings = app.settings
  const [baseUrl, setBaseUrl] = useState(settings?.provider.baseUrl ?? '')
  const [model, setModel] = useState(settings?.provider.model ?? '')
  const [theme, setTheme] = useState<Settings['theme']>(settings?.theme ?? 'system')
  const [mode, setMode] = useState(settings?.permissionMode ?? 'default')
  const [distro, setDistro] = useState(settings?.wslDistro ?? '')
  const [key, setKey] = useState('')
  const [removeKey, setRemoveKey] = useState(false)
  const [saving, setSaving] = useState(false)
  const close = (): void => store.set({ settingsOpen: false })

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        store.set({ settingsOpen: false })
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [store])

  // Empty means the address in the harness configuration, as the main process reads it.
  const urlOk = baseUrl.trim() === '' || /^https?:\/\/\S+$/i.test(baseUrl.trim())
  const urlPlain = /^http:\/\/(?!(localhost|127\.0\.0\.1|\[::1\])([:/]|$))/i.test(baseUrl.trim())
  const save = async (): Promise<void> => {
    if (!urlOk || saving) return
    setSaving(true)
    const ok = await store.saveSettings(
      {
        theme,
        permissionMode: mode,
        provider: { baseUrl: baseUrl.trim(), model: model.trim() },
        ...(app.env?.platform === 'win32' ? { wslDistro: distro.trim() || undefined } : {}),
      },
      removeKey ? '' : key ? key : undefined,
    )
    setSaving(false)
    // The key is dropped from this page's memory as soon as it was handed over.
    setKey('')
    if (ok) {
      store.toast('设置已保存，新开的连接会使用它')
      close()
    }
  }

  return (
    <div className="veil" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dlg" role="dialog" aria-modal="true" aria-label="设置">
        <div className="dlg-h">
          设置
          <button type="button" className="ib" aria-label="关闭" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <div className="dlg-b">
          <label className="fld">
            <span>接口地址</span>
            <input
              type="url"
              value={baseUrl}
              spellCheck={false}
              placeholder="https://…/v1"
              onChange={(e) => setBaseUrl(e.target.value)}
            />
            {!urlOk && (
              <small style={{ color: 'var(--red)' }}>需要以 http:// 或 https:// 开头的地址。</small>
            )}
            {urlPlain && (
              <small style={{ color: 'var(--amber)' }}>
                这个地址不加密，密钥和对话内容会以明文在网络上传输。
              </small>
            )}
          </label>
          <label className="fld">
            <span>模型</span>
            <input
              type="text"
              value={model}
              spellCheck={false}
              onChange={(e) => setModel(e.target.value)}
            />
          </label>
          <label className="fld">
            <span>密钥</span>
            <div className="hrow">
              <input
                type="password"
                value={key}
                autoComplete="off"
                disabled={removeKey}
                placeholder={settings?.hasApiKey ? '已保存；输入新密钥会替换它' : '还没有保存密钥'}
                onChange={(e) => setKey(e.target.value)}
              />
              {settings?.hasApiKey && (
                <button
                  type="button"
                  className={removeKey ? 'btn danger' : 'btn'}
                  onClick={() => setRemoveKey(!removeKey)}
                >
                  {removeKey ? '保存时删除' : '删除'}
                </button>
              )}
            </div>
            <small>密钥由系统加密保存，只交给主进程；界面读不到已保存的密钥。</small>
          </label>
          <div className="fld">
            <span>主题</span>
            <div className="seg">
              {(['system', 'light', 'dark'] as const).map((t) => (
                <button
                  type="button"
                  key={t}
                  className={theme === t ? 'on' : ''}
                  onClick={() => setTheme(t)}
                >
                  {t === 'system' ? '跟随系统' : t === 'light' ? '浅色' : '深色'}
                </button>
              ))}
            </div>
          </div>
          <label className="fld">
            <span>新会话的权限模式</span>
            <select
              value={mode}
              onChange={(e) => setMode(MODES.find((m) => m === e.target.value) ?? 'default')}
            >
              {MODES.map((m) => (
                <option key={m} value={m}>
                  {MODE_TEXT[m].name}
                </option>
              ))}
            </select>
            <small>{MODE_TEXT[mode].about}</small>
          </label>
          {app.env?.platform === 'win32' && (
            <label className="fld">
              <span>WSL 发行版</span>
              <input
                type="text"
                value={distro}
                spellCheck={false}
                placeholder="默认发行版"
                onChange={(e) => setDistro(e.target.value)}
              />
            </label>
          )}
        </div>
        <div className="dlg-f">
          <button type="button" className="btn g" onClick={close}>
            取消
          </button>
          <button
            type="button"
            className="btn p"
            disabled={!urlOk || saving}
            onClick={() => void save()}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  )
}

export function SearchDialog() {
  const store = useStore()
  const app = useApp()
  const [query, setQuery] = useState('')
  const [pick, setPick] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus(), [])
  const needle = query.trim().toLowerCase()
  const results = app.projects
    .flatMap((project) => (app.sessions[project.id] ?? []).map((session) => ({ project, session })))
    .filter(
      ({ project, session }) =>
        session.title !== '' &&
        (needle === '' ||
          session.title.toLowerCase().includes(needle) ||
          project.name.toLowerCase().includes(needle)),
    )
    .slice(0, 50)
  const close = (): void => store.set({ searchOpen: false })
  return (
    <div className="veil" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="find" role="dialog" aria-modal="true" aria-label="搜索会话">
        <input
          ref={input}
          value={query}
          placeholder="搜索会话标题或项目…"
          onChange={(e) => {
            setQuery(e.target.value)
            setPick(0)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Escape') {
              e.stopPropagation()
              close()
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              const n = Math.max(1, results.length)
              setPick((pick + (e.key === 'ArrowDown' ? 1 : n - 1)) % n)
            } else if (e.key === 'Enter') {
              e.stopPropagation()
              const hit = results[pick]
              if (hit) void store.openSession(hit.session.meta.id)
            }
          }}
        />
        <div className="res">
          {results.length === 0 && <div className="pane-empty">没有匹配的会话</div>}
          {results.map(({ project, session }, i) => (
            <button
              type="button"
              key={session.meta.id}
              className={i === pick ? 'opt on' : 'opt'}
              onClick={() => void store.openSession(session.meta.id)}
            >
              <span className="t">{session.title}</span>
              <span className="m">
                {project.name} · {formatAge(session.updatedAt, app.now)}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

export function UndoConfirmDialog(props: { confirm: UndoConfirm }) {
  const store = useStore()
  const app = useApp()
  const { confirm } = props
  const dlg = useRef<HTMLDivElement>(null)
  const close = (): void => store.cancelUndo()
  const live = store.current()
  const unavailable =
    !live ||
    live.summary.meta.id !== confirm.sessionId ||
    live.state.running ||
    live.state.closed !== undefined ||
    app.busy !== undefined

  useEffect(() => {
    dlg.current?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        store.cancelUndo()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [store])

  return (
    <div className="veil" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        ref={dlg}
        className="dlg confirm"
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="undo-confirm-title"
      >
        <div className="dlg-h">
          <span id="undo-confirm-title">确认恢复工作区文件</span>
          <button type="button" className="ib" aria-label="关闭" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <div className="dlg-b">
          <p className="dlg-lead">
            会还原最近 <b>{confirm.steps}</b> 个回合的文件改动，将工作区恢复到该快照保存时的状态。
          </p>
          <div className="dlg-card">
            <div className="dlg-card-t">
              <Icon name="history" size="s" />
              <span>回合 {confirm.turn} 之前</span>
              <span className="badge mute">回退 {confirm.steps} 个回合</span>
            </div>
            <div className="dlg-card-m" title={confirm.label}>
              {formatClock(confirm.ts)} · {confirm.label}
            </div>
          </div>
          <p className="dlg-note">
            恢复只还原工作区文件，不回退对话记录；恢复后会在对话里告知模型哪些文件被还原了。
            被撤销回合改动过的文件会直接覆盖恢复，且无法在界面中重做。
          </p>
        </div>
        <div className="dlg-f">
          <button type="button" className="btn g" onClick={close}>
            取消
          </button>
          <button
            type="button"
            className="btn p"
            disabled={unavailable}
            onClick={() => void store.confirmUndo()}
          >
            确认恢复
          </button>
        </div>
      </div>
    </div>
  )
}

/** Same pattern as `UndoConfirmDialog`: nothing is sent until the person confirms one of the two ways back. */
export function RewindConfirmDialog(props: { confirm: RewindConfirm }) {
  const store = useStore()
  const app = useApp()
  const { confirm } = props
  const dlg = useRef<HTMLDivElement>(null)
  const [files, setFiles] = useState(confirm.restorable)
  const close = (): void => store.cancelRewind()
  const live = store.current()
  const unavailable =
    !live ||
    live.summary.meta.id !== confirm.sessionId ||
    live.state.running ||
    live.state.closed !== undefined ||
    app.busy !== undefined
  const snapshotsOff = live !== undefined && !live.state.info.checkpoints

  useEffect(() => {
    dlg.current?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        store.cancelRewind()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [store])

  return (
    <div className="veil" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        ref={dlg}
        className="dlg confirm"
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="rewind-confirm-title"
      >
        <div className="dlg-h">
          <span id="rewind-confirm-title">回到回合 {confirm.turn} 之前</span>
          <button type="button" className="ib" aria-label="关闭" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <div className="dlg-b">
          <p className="dlg-lead">
            会新建一个会话，只带上回合 <b>{confirm.turn}</b> 之前的对话，并切换过去。
          </p>
          <div className="dlg-card">
            <div className="dlg-card-t">
              <Icon name="branch" size="s" />
              <span>回合 {confirm.turn} 之前</span>
              <span className="badge mute">不带上之后 {confirm.turns} 个回合</span>
            </div>
            <div className="dlg-card-m" title={confirm.user}>
              {formatClock(confirm.ts)} · {confirm.user}
            </div>
          </div>
          <div className="dlg-choices" role="radiogroup" aria-label="回到这里的方式">
            <label className={confirm.restorable ? 'dlg-choice' : 'dlg-choice off'}>
              <input
                type="radio"
                name="rewind-kind"
                checked={files}
                disabled={!confirm.restorable}
                onChange={() => setFiles(true)}
              />
              <span>
                <b>回退：恢复文件并回到这里</b>
                <small>
                  {confirm.restorable
                    ? `先撤销之后 ${confirm.turns} 个回合的文件改动，再从这里继续。被改动过的文件会直接覆盖恢复。`
                    : snapshotsOff
                      ? '这个项目没有开启快照，文件无法恢复，只能分叉对话。'
                      : '这之后有回合没有留下快照，文件无法完整恢复，所以不提供；只能分叉对话。'}
                </small>
              </span>
            </label>
            <label className="dlg-choice">
              <input
                type="radio"
                name="rewind-kind"
                checked={!files}
                onChange={() => setFiles(false)}
              />
              <span>
                <b>分叉：只回到这里的对话</b>
                <small>工作区文件保持现在的样子，不做任何恢复。</small>
              </span>
            </label>
          </div>
          <p className="dlg-note">
            原会话的记录不会被截断或改写，仍在侧栏里，可以随时回去。这一回合的输入会填回输入框，方便修改后重发。
          </p>
        </div>
        <div className="dlg-f">
          <button type="button" className="btn g" onClick={close}>
            取消
          </button>
          <button
            type="button"
            className="btn p"
            disabled={unavailable}
            onClick={() => void store.confirmRewind(files)}
          >
            {files ? '确认回退' : '确认分叉'}
          </button>
        </div>
      </div>
    </div>
  )
}
