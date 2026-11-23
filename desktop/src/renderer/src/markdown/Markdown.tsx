import { memo, useMemo, type ReactNode } from 'react'
import { Icon } from '../ui/icons.tsx'
import { highlight, languageOf } from './highlight.ts'
import { parseMarkdown, type Block, type Inline } from './parse.ts'

export interface MarkdownActions {
  /** A link was activated. Links never navigate; the app decides what to do with the address. */
  onLink(href: string): void
  onCopy(text: string): void
}

function inline(nodes: Inline[], actions: MarkdownActions): ReactNode[] {
  return nodes.map((node, i) => {
    switch (node.t) {
      case 'text':
        return node.text
      case 'code':
        return <code key={i}>{node.text}</code>
      case 'strong':
        return <strong key={i}>{inline(node.children, actions)}</strong>
      case 'em':
        return <em key={i}>{inline(node.children, actions)}</em>
      case 'del':
        return <del key={i}>{inline(node.children, actions)}</del>
      case 'br':
        return <br key={i} />
      case 'image':
        // Remote content is never fetched: an image is named, not shown.
        return (
          <span key={i} className="img">
            [图片{node.alt ? `：${node.alt}` : ''}]
          </span>
        )
      case 'link':
        return (
          <span
            key={i}
            className="lnk"
            role="link"
            tabIndex={0}
            title={`${node.href}\n点击复制链接`}
            onClick={() => actions.onLink(node.href)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') actions.onLink(node.href)
            }}
          >
            {inline(node.children, actions)}
          </span>
        )
    }
  })
}

export function CodeBlock(props: { info: string; text: string; onCopy(text: string): void }) {
  const tokens = useMemo(
    () => highlight(props.text, languageOf(props.info)),
    [props.text, props.info],
  )
  return (
    <div className="code">
      <div className="code-h">
        {props.info.trim().split(/\s+/).slice(1).join(' ') || props.info.trim() || '代码'}
        <button
          type="button"
          title="复制"
          aria-label="复制代码"
          onClick={() => props.onCopy(props.text)}
        >
          <Icon name="copy" size="s" />
        </button>
      </div>
      <pre>
        <code>
          {tokens.map((token, i) =>
            token.kind ? (
              <span key={i} className={`tk-${token.kind}`}>
                {token.text}
              </span>
            ) : (
              token.text
            ),
          )}
        </code>
      </pre>
    </div>
  )
}

function blocks(nodes: Block[], actions: MarkdownActions): ReactNode[] {
  return nodes.map((node, i) => {
    switch (node.t) {
      case 'p':
        return <p key={i}>{inline(node.children, actions)}</p>
      case 'h': {
        const Tag = `h${Math.min(4, node.level)}` as 'h1' | 'h2' | 'h3' | 'h4'
        return <Tag key={i}>{inline(node.children, actions)}</Tag>
      }
      case 'code':
        return <CodeBlock key={i} info={node.info} text={node.text} onCopy={actions.onCopy} />
      case 'hr':
        return <hr key={i} />
      case 'quote':
        return <blockquote key={i}>{blocks(node.children, actions)}</blockquote>
      case 'list': {
        const items = node.items.map((item, k) => {
          const only = item.length === 1 ? item[0] : undefined
          const tight = only?.t === 'p'
          return <li key={k}>{tight ? inline(only.children, actions) : blocks(item, actions)}</li>
        })
        return node.ordered ? (
          <ol key={i} start={node.start}>
            {items}
          </ol>
        ) : (
          <ul key={i}>{items}</ul>
        )
      }
      case 'table':
        return (
          <table key={i}>
            <thead>
              <tr>
                {node.head.map((cell, c) => (
                  <th key={c}>{inline(cell, actions)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {node.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c}>{inline(cell, actions)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )
    }
  })
}

/** Renders untrusted Markdown as React elements: no HTML is ever injected. */
export const Markdown = memo(function Markdown(props: {
  text: string
  className?: string
  actions: MarkdownActions
  children?: ReactNode
}) {
  const tree = useMemo(() => parseMarkdown(props.text), [props.text])
  return (
    <div className={props.className ?? 'md'}>
      {blocks(tree, props.actions)}
      {props.children}
    </div>
  )
})
