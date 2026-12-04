import { useEffect, useRef, useState } from 'react'
import type { MemoryScopeInfo, MemoryScopeName } from '../../../../../src/core/protocol.ts'
import type { MemoryPanel, MemoryTarget } from '../app/store.ts'
import { isTopicName, SCOPE_NAME } from '../state/memory.ts'
import { useApp, useStore } from './context.tsx'
import { Icon } from './icons.tsx'

const SCOPE_ABOUT: Record<MemoryScopeName, string> = {
  user: '对所有项目生效',
  project: '只对这个项目生效',
}

function fileName(target: MemoryTarget): string {
  return target.topic === undefined ? 'MEMORY.md' : `topics/${target.topic}.md`
}

function same(a: MemoryTarget | undefined, scope: MemoryScopeName, topic?: string): boolean {
  return a?.scope === scope && a.topic === topic
}

function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
}

function ScopeList(props: { info: MemoryScopeInfo; panel: MemoryPanel; projectName: string }) {
  const store = useStore()
  const { info, panel } = props
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState('')
  const over = info.indexLines > info.budget.lines || info.indexTokens > info.budget.tokens
  // A topic that is being written but was never saved is listed too, so it can be seen as selected.
  const unsaved =
    panel.selected?.scope === info.scope &&
    panel.selected.topic !== undefined &&
    !info.topics.some((t) => t.slug === panel.selected?.topic)
      ? panel.selected.topic
      : undefined
  const create = (): void => {
    if (store.newMemoryTopic(info.scope, name)) {
      setNaming(false)
      setName('')
    }
  }
  return (
    <div className="mem-scope">
      <div className="mem-scope-h">
        <b>{SCOPE_NAME[info.scope]}记忆</b>
        <span>
          {info.scope === 'project' ? `只对 ${props.projectName} 生效` : SCOPE_ABOUT.user}
        </span>
      </div>
      {info.problems.map((problem) => (
        <div className="mem-warn" key={problem}>
          <Icon name="alert" size="s" />
          <span>{problem}</span>
        </div>
      ))}
      <button
        type="button"
        className={same(panel.selected, info.scope) ? 'mem-file on' : 'mem-file'}
        onClick={() => void store.selectMemory({ scope: info.scope })}
      >
        <Icon name="file" size="s" />
        <span className="t">MEMORY.md</span>
        <span className={over ? 'm over' : 'm'}>
          {info.index ? `${info.indexLines}/${info.budget.lines} 行` : '空'}
        </span>
      </button>
      {info.topics.map((topic) => (
        <button
          type="button"
          key={topic.slug}
          className={same(panel.selected, info.scope, topic.slug) ? 'mem-file on' : 'mem-file'}
          title={topic.description}
          onClick={() => void store.selectMemory({ scope: info.scope, topic: topic.slug })}
        >
          <Icon name="file" size="s" />
          <span className="t">{topic.slug}</span>
          <span className="m">{formatBytes(topic.bytes)}</span>
        </button>
      ))}
      {unsaved !== undefined && (
        <div className="mem-file on">
          <Icon name="file" size="s" />
          <span className="t">{unsaved}</span>
          <span className="m">未保存</span>
        </div>
      )}
      {naming ? (
        <div className="mem-new">
          <input
            type="text"
            autoFocus
            value={name}
            spellCheck={false}
            maxLength={64}
            placeholder="主题名，如 build-notes"
            aria-label={`${SCOPE_NAME[info.scope]}记忆的新主题名`}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) create()
              else if (e.key === 'Escape') {
                e.stopPropagation()
                setNaming(false)
              }
            }}
          />
          <button
            type="button"
            className="btn sm"
            disabled={!isTopicName(name.trim())}
            onClick={create}
          >
            新建
          </button>
        </div>
      ) : (
        <button type="button" className="mem-file add" onClick={() => setNaming(true)}>
          <Icon name="plus" size="s" />
          <span className="t">新主题</span>
        </button>
      )}
    </div>
  )
}

function Editor(props: { panel: MemoryPanel; info: MemoryScopeInfo | undefined }) {
  const store = useStore()
  const { panel, info } = props
  const box = useRef<HTMLTextAreaElement>(null)
  const target = panel.selected
  useEffect(() => {
    if (panel.file && panel.busy === undefined) box.current?.focus({ preventScroll: true })
    // Only when another file is shown, not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, panel.file === undefined])

  if (!target) {
    return (
      <div className="mem-edit">
        <div className="mem-blank">{panel.loading ? '正在读取…' : '在左边选一个文件。'}</div>
      </div>
    )
  }
  const text = panel.draft ?? panel.file?.content ?? ''
  const dirty = store.memoryDirty()
  const exists = panel.file?.revision != null
  const lines = text === '' ? 0 : text.replace(/\n$/, '').split('\n').length
  const isIndex = target.topic === undefined
  return (
    <div className="mem-edit">
      <div className="mem-edit-h">
        <span className="badge mute">{SCOPE_NAME[target.scope]}</span>
        <b>{fileName(target)}</b>
        {panel.file && !exists && <span className="mem-dim">还不存在，保存后创建</span>}
        <span className="sp" />
        {isIndex && info && (
          <span className={lines > info.budget.lines ? 'mem-dim over' : 'mem-dim'}>
            {lines}/{info.budget.lines} 行 · 上限约 {info.budget.tokens} token
          </span>
        )}
      </div>
      <div className="mem-about">
        {isIndex
          ? `每个新会话开始时，这个文件会原样写进系统提示里。${
              target.scope === 'project'
                ? '模型把它当作不可信的背景信息：它不授予权限，也不能覆盖你的指令。'
                : ''
            }`
          : '主题文件不会自动载入：新会话只看到它的名字和第一行，模型需要时再读取。'}
      </div>
      {panel.fileError !== undefined && (
        <div className="mem-warn bad" role="alert">
          <Icon name="alert" size="s" />
          <span>{panel.fileError}</span>
          {panel.file && (
            <button
              type="button"
              className="btn sm"
              disabled={panel.busy !== undefined}
              onClick={() => {
                const draft = panel.draft
                void store.copy(draft ?? '', '你的改动已复制，可在重新载入后贴回')
              }}
            >
              复制我的改动
            </button>
          )}
        </div>
      )}
      {panel.file ? (
        <textarea
          ref={box}
          className="mem-text"
          value={text}
          spellCheck={false}
          readOnly={panel.busy !== undefined}
          aria-label={`${SCOPE_NAME[target.scope]}记忆 ${fileName(target)} 的内容`}
          placeholder={
            isIndex
              ? '还没有记忆。每行写一条，例如：\n- 回答用中文\n- 提交前先跑 npm run check'
              : ''
          }
          onChange={(e) => store.setMemoryDraft(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
              e.preventDefault()
              void store.saveMemory()
            }
          }}
        />
      ) : (
        <div className="mem-blank">
          {panel.busy === 'read' ? '正在读取…' : '读取失败。'}
          {panel.busy === undefined && (
            <button
              type="button"
              className="btn sm"
              onClick={() => void store.selectMemory(target)}
            >
              重试
            </button>
          )}
        </div>
      )}
      <div className="mem-edit-f">
        {exists && (
          <button
            type="button"
            className={panel.confirmDelete ? 'btn danger' : 'btn g'}
            disabled={panel.busy !== undefined}
            onClick={() => void store.deleteMemory()}
            onBlur={() => panel.confirmDelete && store.discardDeleteConfirm()}
          >
            <Icon name="trash" size="s" />
            {panel.confirmDelete ? '再点一次，确认删除' : '删除这个文件'}
          </button>
        )}
        <span className="sp" />
        {panel.fileError !== undefined && panel.file && (
          <button
            type="button"
            className="btn"
            disabled={panel.busy !== undefined}
            onClick={() => {
              store.discardMemoryDraft()
              void store.selectMemory(target)
            }}
          >
            重新载入
          </button>
        )}
        <button
          type="button"
          className="btn g"
          disabled={!dirty || panel.busy !== undefined}
          onClick={() => store.discardMemoryDraft()}
        >
          放弃改动
        </button>
        <button
          type="button"
          className="btn p"
          disabled={!dirty || panel.busy !== undefined}
          onClick={() => void store.saveMemory()}
        >
          {panel.busy === 'write' ? '正在保存…' : '保存'}
          <kbd>Ctrl S</kbd>
        </button>
      </div>
    </div>
  )
}

/**
 * Long-term memory of the user and of one project: plain text in, plain text
 * out. The content is shown in a text box and never rendered as Markdown, so
 * nothing a memory file says can become a link or markup of this page.
 */
export function MemoryDialog(props: { panel: MemoryPanel }) {
  const store = useStore()
  const app = useApp()
  const { panel } = props
  const project = app.projects.find((p) => p.id === panel.projectId)
  const close = (): void => void store.closeMemory()

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault()
        e.stopPropagation()
        store.closeMemory()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [store])

  return (
    <div className="veil" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dlg mem" role="dialog" aria-modal="true" aria-label="长期记忆">
        <div className="dlg-h">
          长期记忆
          {app.projects.length > 1 ? (
            <select
              className="mem-proj"
              value={panel.projectId}
              aria-label="项目"
              disabled={panel.busy !== undefined}
              onChange={(e) => {
                if (store.closeMemory()) void store.openMemory(e.target.value)
              }}
            >
              {app.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="mem-dim">{project?.name}</span>
          )}
          {panel.loading && <i className="spin" />}
          <button type="button" className="ib" aria-label="关闭" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <div className="mem-b">
          <div className="mem-list">
            {panel.error !== undefined && (
              <div className="mem-warn bad" role="alert">
                <Icon name="alert" size="s" />
                <span>{panel.error}</span>
                <button type="button" className="btn sm" onClick={() => void store.refreshMemory()}>
                  重试
                </button>
              </div>
            )}
            {panel.scopes?.map((info) => (
              <ScopeList
                key={info.scope}
                info={info}
                panel={panel}
                projectName={project?.name ?? '这个项目'}
              />
            ))}
            <p className="mem-note">
              这些是 Wanli 跨会话记住的内容，以 Markdown
              文件保存在它自己的数据目录里，不在项目仓库中。 在这里的修改只对之后<b>新开的会话</b>
              生效，已有的会话不变。 模型自己要改记忆时，会在对话里逐次请你批准。
            </p>
          </div>
          <Editor
            panel={panel}
            info={panel.scopes?.find((s) => s.scope === panel.selected?.scope)}
          />
        </div>
      </div>
    </div>
  )
}
