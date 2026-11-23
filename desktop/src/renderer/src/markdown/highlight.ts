export interface Token {
  /** k keyword, f function name, n number, c comment, s string; absent for plain text. */
  kind?: 'k' | 'f' | 'n' | 'c' | 's'
  text: string
}

const KEYWORDS = new Set(
  (
    'abstract as async await break case catch class const continue debugger default def del delete do elif else ' +
    'enum except export extends false finally fn for from func function if impl implements import in instanceof ' +
    'interface is lambda let match mod mut new nil none None not null of or package pass private protected pub ' +
    'public raise readonly return self static struct super switch this throw trait true True False try type typeof ' +
    'undefined use var void while with yield and'
  ).split(' '),
)

const HASH_COMMENT = new Set([
  'py',
  'python',
  'sh',
  'bash',
  'shell',
  'zsh',
  'yaml',
  'yml',
  'toml',
  'rb',
  'ruby',
])
const PLAIN = new Set([
  '',
  'text',
  'txt',
  'plain',
  'diff',
  'md',
  'markdown',
  'console',
  'output',
  'log',
])

/** The language an info string or a file name stands for, lower-cased. */
export function languageOf(info: string): string {
  const first = info.trim().split(/\s+/)[0] ?? ''
  const ext = /\.([A-Za-z0-9]+)$/.exec(first)?.[1]
  return (ext ?? first).toLowerCase()
}

/** Colours code roughly, the same way for every C-like language. Never throws on odd input. */
export function highlight(code: string, language: string): Token[] {
  if (PLAIN.has(language) || code.length > 60_000) return [{ text: code }]
  const hash = HASH_COMMENT.has(language)
  const pattern = new RegExp(
    [
      hash ? '#[^\\n]*' : '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?(?:\\*\\/|$)',
      '"(?:[^"\\\\\\n]|\\\\.)*"?|\'(?:[^\'\\\\\\n]|\\\\.)*\'?|`(?:[^`\\\\]|\\\\[\\s\\S])*`?',
      '\\b\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b|\\b0[xX][0-9a-fA-F]+\\b',
      '[A-Za-z_$][\\w$]*',
    ]
      .map((p) => `(${p})`)
      .join('|'),
    'g',
  )
  const tokens: Token[] = []
  const push = (text: string, kind?: Token['kind']): void => {
    if (!text) return
    const last = tokens.at(-1)
    if (last && last.kind === kind) last.text += text
    else tokens.push(kind ? { kind, text } : { text })
  }
  let at = 0
  let afterKeyword = ''
  for (const m of code.matchAll(pattern)) {
    push(code.slice(at, m.index))
    at = m.index + m[0].length
    if (m[1] !== undefined) push(m[0], 'c')
    else if (m[2] !== undefined) push(m[0], 's')
    else if (m[3] !== undefined) push(m[0], 'n')
    else if (KEYWORDS.has(m[0])) {
      // Adjacent keywords read as one phrase: `export function`.
      const last = tokens.at(-1)
      const gap = last && !last.kind && /^[ ]+$/.test(last.text) ? tokens.at(-2) : undefined
      if (gap?.kind === 'k' && last) {
        tokens.pop()
        gap.text += last.text + m[0]
      } else {
        push(m[0], 'k')
      }
      afterKeyword = m[0]
      continue
    } else if (
      /^(function|def|fn|func|class)$/.test(afterKeyword) &&
      /^\s*$/.test(code.slice(m.index - 1, m.index))
    ) {
      push(m[0], 'f')
    } else {
      push(m[0])
    }
    afterKeyword = ''
  }
  push(code.slice(at))
  return tokens
}
