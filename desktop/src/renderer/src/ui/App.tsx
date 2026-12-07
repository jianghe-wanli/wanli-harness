import { useEffect } from 'react'
import type { ServerInfo } from '../../../../../src/core/protocol.ts'
import type { Live } from '../app/store.ts'
import { formatAge } from '../state/format.ts'
import { Conversation } from './Conversation.tsx'
import { useApp, useStore } from './context.tsx'
import {
  Guide,
  RewindConfirmDialog,
  SearchDialog,
  NativeNoticeDialog,
  PricingDialog,
  SettingsDialog,
  UndoConfirmDialog,
} from './Dialogs.tsx'
import { Dock, Home } from './Dock.tsx'
import { Icon, Logo } from './icons.tsx'
import { MemoryDialog } from './Memory.tsx'
import { Pane } from './Pane.tsx'

function sessionTitle(live: Live | undefined, fallback: string | undefined): string {
  return (
    fallback || live?.summary.title || live?.state.view.turns[0]?.user.split('\n')[0] || '新会话'
  )
}

function Sidebar() {
  const store = useStore()
  const app = useApp()
  const selected = app.route.kind === 'session' ? app.route.sessionId : undefined
  const info =
    store.current()?.state.info ?? (app.projectId ? app.lastInfo[app.projectId] : undefined)
  const up = info?.mcp.filter((s) => s.state === 'connected').length ?? 0
  const down = info?.mcp.filter((s) => s.state === 'failed').length ?? 0
  const host = hostOf(app.settings?.provider.baseUrl ?? '')
  return (
    <div className="side">
      <button type="button" className="nav" onClick={() => store.goHome()}>
        <Icon name="compose" />
        新会话<span className="k">Ctrl N</span>
      </button>
      <button type="button" className="nav" onClick={() => store.set({ searchOpen: true })}>
        <Icon name="search" />
        搜索<span className="k">Ctrl K</span>
      </button>
      <button
        type="button"
        className="nav"
        onClick={() => {
          store.set({ pane: true, paneTab: 'usage', terminal: false })
          void store.refreshStatus()
        }}
      >
        <Icon name="plug" />
        MCP 服务器
        <span className="bd">
          {up > 0 && (
            <>
              <i className="dot" />
              {up}
            </>
          )}
          {down > 0 && (
            <>
              <i className="dot r" style={up > 0 ? { marginLeft: 4 } : undefined} />
              {down}
            </>
          )}
        </span>
      </button>
      <button type="button" className="nav" onClick={() => void store.openMemory()}>
        <Icon name="book" />
        记忆
      </button>
      <div className="list">
        {app.projects.map((project) => {
          const listed = app.sessions[project.id] ?? []
          const extra = Object.values(app.live).filter(
            (l) =>
              l.projectId === project.id && !listed.some((s) => s.meta.id === l.summary.meta.id),
          )
          const rows = [
            ...extra.map((l) => ({ id: l.summary.meta.id, title: '', updatedAt: '' })),
            ...listed.map((s) => ({ id: s.meta.id, title: s.title, updatedAt: s.updatedAt })),
          ].filter((row) => row.title !== '' || app.live[row.id] !== undefined)
          return (
            <div key={project.id}>
              <div className="grp" title={project.path}>
                <Icon name="folder" />
                <span>{project.name}</span>
                <button
                  type="button"
                  className="ib gx"
                  title="从列表移除这个项目（不删除文件）"
                  aria-label={`移除项目 ${project.name}`}
                  onClick={() => void store.removeProject(project.id)}
                >
                  <Icon name="x" size="s" />
                </button>
              </div>
              {rows.length === 0 && (
                <button type="button" className="empty" onClick={() => store.goHome(project.id)}>
                  还没有会话，点这里新建
                </button>
              )}
              {rows.map((row) => {
                const live = app.live[row.id]
                const on = row.id === selected
                const view = live?.state.view
                return (
                  <button
                    type="button"
                    key={row.id}
                    className={on ? 'ss on' : 'ss'}
                    onClick={() => void store.openSession(row.id)}
                  >
                    <span className="t">{sessionTitle(live, row.title)}</span>
                    {view?.approval ? (
                      <span className="tag-a">
                        <i className="dot a" />
                        待批准
                      </span>
                    ) : view?.running ? (
                      <span className="m">
                        <i className="spin" />
                      </span>
                    ) : live?.state.closed?.error !== undefined ? (
                      <span className="m">
                        <i className="dot r" />
                      </span>
                    ) : on ? null : (
                      <span className="m">
                        {app.unread[row.id] && <i className="dot b" />}
                        {formatAge(row.updatedAt, app.now)}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          )
        })}
        <button
          type="button"
          className="nav"
          style={{ marginTop: 10 }}
          onClick={() => void store.addProject()}
        >
          <Icon name="plus" />
          添加项目
        </button>
      </div>
      <button
        type="button"
        className="me"
        onClick={() => store.set({ settingsOpen: true })}
        title="设置"
      >
        <span className="av">{(host[0] ?? 'W').toUpperCase()}</span>
        <span className="n">
          {host || '未设置接口地址'}
          <small>
            <i className={app.settings?.hasApiKey ? 'st-dot ok' : 'st-dot warn'} />
            {app.settings?.hasApiKey ? '已连接' : '未设置密钥'}
          </small>
        </span>
        <Icon name="sliders" />
      </button>
    </div>
  )
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

function TitleBar() {
  const store = useStore()
  const app = useApp()
  const live = store.current()
  const project = app.projects.find((p) => p.id === (live?.projectId ?? app.opening?.projectId))
  const route = app.route
  const listed =
    route.kind === 'session'
      ? Object.values(app.sessions)
          .flat()
          .find((s) => s.meta.id === route.sessionId)?.title
      : undefined
  const view = live?.state.view
  return (
    <>
      <div className="tl">
        <Logo />
        <span className="app">Wanli</span>
        <span className="sp" />
        <button
          type="button"
          className="ib"
          title="侧栏 (Ctrl B)"
          aria-label="切换侧栏"
          onClick={() => store.set({ sidebar: !app.sidebar })}
        >
          <Icon name="sidebar" />
        </button>
      </div>
      <div className="tr">
        {route.kind === 'session' ? (
          <div className="crumb">
            <Icon name="folder" size="s" />
            {project?.name ?? ''}
            <span className="sl">/</span>
            <b>{sessionTitle(live, listed)}</b>
            <button
              type="button"
              className="ib"
              style={{ width: 22, height: 22 }}
              aria-label="会话菜单"
              onClick={() =>
                store.set({ popover: app.popover === 'session' ? undefined : 'session' })
              }
            >
              <Icon name="dots" size="s" />
            </button>
            {app.popover === 'session' && (
              <div className="pop menu" style={{ top: 36, left: 120 }}>
                <button type="button" className="opt" onClick={() => void store.compact()}>
                  <Icon name="history" />
                  压缩较早的对话
                </button>
                <button type="button" className="opt" onClick={() => store.askUndo(1)}>
                  <Icon name="undo" />
                  撤销上一回合的改动
                </button>
                <button type="button" className="opt" onClick={() => void store.reconnect()}>
                  <Icon name="refresh" />
                  重新连接
                </button>
                <button
                  type="button"
                  className="opt"
                  onClick={() => void store.copy(route.sessionId, '会话 ID 已复制')}
                >
                  <Icon name="copy" />
                  复制会话 ID
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="crumb">
            <b>新会话</b>
          </div>
        )}
        <span className="sp" />
        {route.kind === 'session' && view && (
          <>
            <button
              type="button"
              className={app.pane && app.paneTab === 'diff' && !app.terminal ? 'pill on' : 'pill'}
              onClick={() => store.set({ pane: true, paneTab: 'diff', terminal: false })}
            >
              <Icon name="diff" size="s" />
              改动 {view.added > 0 && <span className="pl">+{view.added}</span>}
              {view.removed > 0 && <span className="mi">−{view.removed}</span>}
            </button>
            <button
              type="button"
              className={app.pane && app.terminal ? 'ib on' : 'ib'}
              title="本回合运行的命令"
              aria-label="命令输出"
              onClick={() => store.set({ pane: !(app.pane && app.terminal), terminal: true })}
            >
              <Icon name="terminal" />
            </button>
            <button
              type="button"
              className={app.pane ? 'ib on' : 'ib'}
              title="审阅面板"
              aria-label="切换审阅面板"
              onClick={() => store.set({ pane: !app.pane, terminal: false })}
            >
              <Icon name="panel" />
            </button>
          </>
        )}
        <div className="caps">
          <button type="button" aria-label="最小化" onClick={() => store.windowControl('minimize')}>
            <svg viewBox="0 0 10 10">
              <path d="M0 5.5h10" />
            </svg>
          </button>
          <button
            type="button"
            aria-label="最大化"
            onClick={() => store.windowControl('toggle-maximize')}
          >
            <svg viewBox="0 0 10 10">
              <rect x=".5" y=".5" width="9" height="9" rx="1.2" />
            </svg>
          </button>
          <button
            type="button"
            className="x"
            aria-label="关闭"
            onClick={() => store.windowControl('close')}
          >
            <svg viewBox="0 0 10 10">
              <path d="M.5.5l9 9M9.5.5l-9 9" />
            </svg>
          </button>
        </div>
      </div>
    </>
  )
}

function Banners() {
  const store = useStore()
  const app = useApp()
  const live = store.current()
  const state = live?.state
  return (
    <div className="bans">
      {state?.closed && (
        <div className="ban bad" role="alert">
          <Icon name="alert" />
          <span>
            连接已断开{state.closed.error ? `：${state.closed.error}` : '。'}
            重新连接后可以继续这个会话。
          </span>
          <button type="button" className="btn sm" onClick={() => void store.reconnect()}>
            重新连接
          </button>
        </div>
      )}
      {state?.error && (
        <div className="ban bad" role="alert">
          <Icon name="alert" />
          <span>{state.error}</span>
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
      {state && !state.closed && nativeRefused(state.info) !== undefined && (
        <div className="ban warn" role="alert">
          <Icon name="alert" />
          <span>
            原生 MXC 沙箱没有启用。命令会被拒绝，不会不受限制地运行。
            {nativeRefused(state.info)}
          </span>
          <button
            type="button"
            className="btn"
            disabled={app.nativeBusy || app.settings?.sandboxEngine !== 'native'}
            onClick={() => void store.chooseEngine('wsl2')}
          >
            {app.settings?.sandboxEngine === 'native' ? '改回 WSL 2' : '已改回 WSL 2，新会话生效'}
          </button>
        </div>
      )}
      {state &&
        !state.closed &&
        !state.info.sandbox.active &&
        nativeRefused(state.info) === undefined && (
          <div className="ban warn">
            <Icon name="alert" />
            <span>
              沙箱没有启用，命令不受限制地运行。
              {state.info.sandbox.reason ?? ''}
            </span>
          </div>
        )}
      {state && !state.closed && state.info.sandbox.networkUnavailable !== undefined && (
        <div className="ban warn">
          <Icon name="alert" />
          <span>
            域名白名单没有生效，命令不能联网。
            {state.info.sandbox.networkUnavailable}
          </span>
        </div>
      )}
      {state?.info.warnings.map((warning) => (
        <div className="ban warn" key={warning}>
          <Icon name="info" />
          <span>{warning}</span>
        </div>
      ))}
    </div>
  )
}

function Content() {
  const store = useStore()
  const app = useApp()
  const live = store.current()
  if (app.route.kind === 'home') {
    return (
      <div className="main">
        <Home />
      </div>
    )
  }
  if (!live) {
    const failed = app.openError
    return (
      <div className="main">
        <div className="guide">
          {failed ? (
            <>
              <Icon name="alert" />
              <h2>打不开这个会话</h2>
              <p>{failed.message}</p>
              <div className="acts">
                <button type="button" className="btn" onClick={() => store.goHome()}>
                  新会话
                </button>
                <button type="button" className="btn p" onClick={() => void store.reconnect()}>
                  重试
                </button>
              </div>
            </>
          ) : (
            <div className="working">
              <i className="spin" />
              正在启动…
            </div>
          )}
        </div>
      </div>
    )
  }
  return (
    <>
      <div className="main">
        <Banners />
        <Conversation live={live} />
        <Dock live={live} />
      </div>
      {app.pane && <Pane live={live} />}
    </>
  )
}

export function App() {
  const store = useStore()
  const app = useApp()

  useEffect(() => {
    const theme = app.settings?.theme ?? 'system'
    const media = window.matchMedia('(prefers-color-scheme: light)')
    const apply = (): void => {
      const light = theme === 'light' || (theme === 'system' && media.matches)
      document.documentElement.classList.toggle('light', light)
    }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [app.settings?.theme])

  useEffect(() => {
    const timer = setInterval(() => store.tick(), 30_000)
    const onKey = (e: KeyboardEvent): void => {
      const mod = e.ctrlKey || e.metaKey
      const key = e.key.toLowerCase()
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement
      const modal = Boolean(
        store.state.settingsOpen ||
        store.state.pricingOpen ||
        store.state.searchOpen ||
        store.state.memory ||
        store.state.undoConfirm ||
        store.state.rewindConfirm,
      )
      if (mod && key === 'n') {
        if (modal) return
        e.preventDefault()
        store.goHome()
      } else if (mod && key === 'k') {
        if (modal) return
        e.preventDefault()
        store.set({ searchOpen: true })
      } else if (mod && key === 'b') {
        if (modal) return
        e.preventDefault()
        store.set({ sidebar: !store.state.sidebar })
      } else if (mod && key === ',') {
        if (modal) return
        e.preventDefault()
        store.set({ settingsOpen: true })
      } else if (mod && key === 'z' && !e.shiftKey) {
        // In a text field Ctrl Z is the field's own undo, never the workspace's.
        if (typing || modal) return
        if (store.state.route.kind !== 'session') return
        e.preventDefault()
        store.askUndo(1)
      } else if (e.key === 'Tab' && e.shiftKey && !modal) {
        e.preventDefault()
        store.cycleMode()
      } else if (e.key === 'Escape' && store.state.popover) {
        store.set({ popover: undefined })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      clearInterval(timer)
      window.removeEventListener('keydown', onKey)
    }
  }, [store])

  const ready = app.boot === 'ready' && app.env?.ok === true
  return (
    <div className={app.sidebar && ready ? 'win' : 'win noside'}>
      <TitleBar />
      {ready && app.sidebar ? <Sidebar /> : <div className="side" />}
      <div className="content">
        {ready ? <Content /> : <Guide />}
        {app.popover && app.popover !== 'slash' && (
          <div className="shade" onMouseDown={() => store.set({ popover: undefined })} />
        )}
      </div>
      {app.settingsOpen && <SettingsDialog />}
      {app.nativeNotice && <NativeNoticeDialog />}
      {app.pricingOpen && <PricingDialog />}
      {app.searchOpen && <SearchDialog />}
      {app.memory && <MemoryDialog panel={app.memory} />}
      {app.undoConfirm && <UndoConfirmDialog confirm={app.undoConfirm} />}
      {app.rewindConfirm && <RewindConfirmDialog confirm={app.rewindConfirm} />}
      {app.toast && (
        <div className="toast" role="status">
          {app.toast}
        </div>
      )}
    </div>
  )
}

/** Why the native sandbox that was asked for is not in use; commands are then refused. */
function nativeRefused(info: ServerInfo): string | undefined {
  const native = info.sandbox.native
  if (!native?.requested || native.active || info.sandbox.mode === 'off') return undefined
  return native.reason ?? info.sandbox.reason ?? ''
}
