/** Elements whose content is never text for a reader; skipped up to their end tag. */
const SKIPPED = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'math',
  'iframe',
  'object',
  'canvas',
  'audio',
  'video',
  'select',
  'textarea',
  'button',
])

/** Elements that start and end a paragraph: a blank line on both sides. */
const PARAGRAPH = new Set([
  'p',
  'ul',
  'ol',
  'dl',
  'table',
  'blockquote',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'aside',
  'nav',
  'form',
  'figure',
  'details',
  'fieldset',
  'address',
  'hgroup',
])

/** Elements that start and end a line. */
const LINE = new Set([
  'div',
  'dt',
  'figcaption',
  'summary',
  'caption',
  'thead',
  'tbody',
  'tfoot',
  'legend',
  'label',
  'option',
  'center',
])

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  shy: '',
  zwnj: '',
  zwj: '',
  copy: '©',
  reg: '®',
  trade: '™',
  mdash: '—',
  ndash: '–',
  minus: '−',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  middot: '·',
  bull: '•',
  times: '×',
  divide: '÷',
  deg: '°',
  plusmn: '±',
  frac12: '½',
  larr: '←',
  rarr: '→',
  uarr: '↑',
  darr: '↓',
  le: '≤',
  ge: '≥',
  ne: '≠',
  asymp: '≈',
  infin: '∞',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  sect: '§',
  para: '¶',
}

/** Replaces character references; unknown names stay as written. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(
    /&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]{1,10});?/g,
    (whole, body: string) => {
      if (body.startsWith('#')) {
        const hex = body[1] === 'x' || body[1] === 'X'
        const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
        if (
          !Number.isInteger(code) ||
          code === 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          return '\uFFFD'
        }
        return code === 0xa0 ? ' ' : String.fromCodePoint(code)
      }
      return Object.hasOwn(ENTITIES, body) ? (ENTITIES[body] as string) : whole
    },
  )
}

const MAX_DEPTH = 8
/** Conversion stops here; the caller shows far less. */
const MAX_OUTPUT_CHARS = 2_000_000
const MAX_BASE_CHARS = 2000

interface Tag {
  name: string
  closing: boolean
  attrs: string
  /** Index just past the `>`. */
  end: number
}

/** Reads the tag starting at `html[start] === '<'`, or nothing when that is not a tag. */
function readTag(html: string, start: number): Tag | 'unterminated' | undefined {
  let at = start + 1
  const closing = html[at] === '/'
  if (closing) at += 1
  const nameStart = at
  while (at < html.length && /[a-zA-Z0-9:-]/.test(html[at] as string)) at += 1
  if (at === nameStart || !/[a-zA-Z]/.test(html[nameStart] as string)) return undefined
  const name = html.slice(nameStart, at).toLowerCase()
  const attrStart = at
  let quote = ''
  for (; at < html.length; at += 1) {
    const char = html[at] as string
    if (quote !== '') {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '>') {
      return { name, closing, attrs: html.slice(attrStart, at), end: at + 1 }
    }
  }
  return 'unterminated'
}

function attribute(attrs: string, name: string): string | undefined {
  const match = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`,
    'i',
  ).exec(attrs)
  if (match === null) return undefined
  return decodeEntities(match[1] ?? match[2] ?? match[3] ?? '').trim()
}

interface ListState {
  ordered: boolean
  next: number
}

interface TableState {
  rows: number
  cells: number
  inRow: boolean
}

/** Drops trailing spaces and tabs line by line, in one pass: a regex with `+$` rescans long runs. */
function tidy(text: string): string {
  const lines = text.split('\n')
  for (const [index, line] of lines.entries()) {
    let end = line.length
    while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1
    if (end < line.length) lines[index] = line.slice(0, end)
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n')
}

/**
 * Turns HTML into Markdown-like text for a reader: headings, paragraphs, lists, links, code
 * blocks, simple tables. It is a tolerant single pass over the tags, not a browser: scripts and
 * styles are dropped, layout is ignored, and text hidden by CSS still shows.
 */
export function htmlToMarkdown(html: string, base?: URL): { title?: string; text: string } {
  let out = ''
  let pendingLines = 0
  let pendingSpace = false
  let lineStart = true
  let hug = false
  let marker: string | undefined
  let pre = 0
  let at = 0
  let quotes = 0
  let title: string | undefined
  let linkBase = base
  let baseSeen = false
  let preStart = 0
  const preSpans: [number, number][] = []
  const lists: ListState[] = []
  const tables: TableState[] = []
  const links: { href: string | undefined; mark: number }[] = []

  // Nesting deeper than this is not indented further: a page must not be able to make every line long.
  const quoted = (): string => '> '.repeat(Math.min(quotes, MAX_DEPTH))
  const prefix = (): string => quoted() + '  '.repeat(Math.min(lists.length, MAX_DEPTH))
  /** `mark` is set for an opening mark, which hugs the text after it. */
  const write = (text: string, mark = false): void => {
    if (pendingLines > 0 && out !== '') {
      out += '\n'.repeat(pendingLines)
      lineStart = true
    } else if (pendingSpace && !lineStart && !hug) {
      out += ' '
    }
    hug = mark
    pendingLines = 0
    pendingSpace = false
    if (lineStart) {
      out += marker ?? prefix()
      marker = undefined
      lineStart = false
    }
    out += text
  }
  const breakLines = (count: number): void => {
    // A paragraph that opens a list item stays on the line of its bullet.
    pendingLines = Math.max(pendingLines, marker !== undefined ? Math.min(count, 1) : count)
    pendingSpace = false
  }
  /** A closing mark hugs the text before it; the space that was pending follows it. */
  const closeMark = (mark: string): void => {
    const space = pendingSpace
    pendingSpace = false
    if (pendingLines === 0 && !lineStart) out += mark
    pendingSpace = space
  }
  const text = (raw: string): void => {
    const decoded = decodeEntities(raw)
    if (pre > 0) {
      if (decoded === '') return
      write('')
      out += decoded
      return
    }
    const collapsed = decoded.replace(/[ \t\r\n\f\u00a0]+/g, ' ')
    if (collapsed === '') return
    if (collapsed === ' ') {
      pendingSpace = true
      return
    }
    if (collapsed.startsWith(' ')) pendingSpace = true
    write(collapsed.trim())
    if (collapsed.endsWith(' ')) pendingSpace = true
  }
  const closeRow = (table: TableState): void => {
    if (!table.inRow) return
    table.inRow = false
    if (table.cells > 0) {
      pendingSpace = false
      pendingLines = 0
      out += ' |'
      table.rows += 1
      if (table.rows === 1) {
        breakLines(1)
        write(`|${' --- |'.repeat(table.cells)}`)
      }
    }
    breakLines(1)
  }

  const open = (tag: Tag): void => {
    const { name, attrs } = tag
    if (/^h[1-6]$/.test(name)) {
      breakLines(2)
      write(`${'#'.repeat(Number(name[1]))} `, true)
    } else if (name === 'br') {
      if (pre > 0) out += '\n'
      else breakLines(1)
    } else if (name === 'hr') {
      breakLines(2)
      write('---')
      breakLines(2)
    } else if (name === 'pre') {
      breakLines(2)
      write('```')
      out += '\n'
      if (pre === 0) preStart = out.length
      pre += 1
      // The line break that often follows the tag is not part of the code.
      if (html[at] === '\n') at += 1
    } else if (name === 'code' || name === 'kbd' || name === 'samp' || name === 'tt') {
      if (pre === 0) write('`', true)
    } else if (name === 'strong' || name === 'b') {
      if (pre === 0) write('**', true)
    } else if (name === 'em' || name === 'i') {
      if (pre === 0) write('*', true)
    } else if (name === 'base') {
      // As in a browser, only the first <base href> counts.
      const raw = attribute(attrs, 'href')
      if (!baseSeen && raw !== undefined && raw.trim() !== '') {
        baseSeen = true
        // Every link is resolved against it, so a huge one would make each link expensive.
        if (raw.length > MAX_BASE_CHARS) return
        try {
          const url = new URL(raw.trim(), base)
          if (url.protocol === 'http:' || url.protocol === 'https:') linkBase = url
        } catch {
          // An unusable base leaves links resolved against the page.
        }
      }
    } else if (name === 'a') {
      const raw = attribute(attrs, 'href')
      let href: string | undefined
      // A link to the page itself says nothing, unless <base> makes it point somewhere else.
      const elsewhere = linkBase !== base || (raw !== '' && raw?.startsWith('#') === false)
      if (raw !== undefined && elsewhere && pre === 0) {
        try {
          const url = new URL(raw, linkBase)
          if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') {
            href = url.href
          }
        } catch {
          href = undefined
        }
      }
      if (href !== undefined) write('[', true)
      links.push({ href, mark: out.length })
    } else if (name === 'img') {
      const alt = attribute(attrs, 'alt')
      if (alt !== undefined && alt !== '') text(`[image: ${alt}]`)
    } else if (name === 'blockquote') {
      breakLines(2)
      quotes += 1
    } else if (name === 'ul' || name === 'ol') {
      breakLines(lists.length > 0 ? 1 : 2)
      const start = Number.parseInt(attribute(attrs, 'start') ?? '1', 10)
      lists.push({ ordered: name === 'ol', next: Number.isInteger(start) ? start : 1 })
    } else if (name === 'li') {
      breakLines(1)
      const list = lists.at(-1)
      const bullet = list?.ordered === true ? `${list.next++}. ` : '- '
      marker = quoted() + '  '.repeat(Math.min(Math.max(lists.length - 1, 0), MAX_DEPTH)) + bullet
    } else if (name === 'dd') {
      breakLines(1)
      write('  ')
    } else if (name === 'table') {
      breakLines(2)
      tables.push({ rows: 0, cells: 0, inRow: false })
    } else if (name === 'tr') {
      if (tables.length === 0) tables.push({ rows: 0, cells: 0, inRow: false })
      const table = tables.at(-1) as TableState
      closeRow(table)
      breakLines(1)
      table.inRow = true
      table.cells = 0
    } else if (name === 'td' || name === 'th') {
      const table = tables.at(-1)
      if (table === undefined || !table.inRow) return
      pendingSpace = false
      if (table.cells === 0) write('| ', true)
      else {
        pendingLines = 0
        out += ' | '
        hug = true
      }
      table.cells += 1
    } else if (PARAGRAPH.has(name)) {
      breakLines(2)
    } else if (LINE.has(name)) {
      breakLines(1)
    }
  }

  const close = (name: string): void => {
    if (/^h[1-6]$/.test(name)) {
      breakLines(2)
    } else if (name === 'pre') {
      if (pre === 0) return
      pre -= 1
      if (pre === 0) preSpans.push([preStart, out.length])
      if (!out.endsWith('\n')) out += '\n'
      out += '```'
      lineStart = false
      breakLines(2)
    } else if (name === 'code' || name === 'kbd' || name === 'samp' || name === 'tt') {
      if (pre === 0) closeMark('`')
    } else if (name === 'strong' || name === 'b') {
      if (pre === 0) closeMark('**')
    } else if (name === 'em' || name === 'i') {
      if (pre === 0) closeMark('*')
    } else if (name === 'a') {
      const link = links.pop()
      if (link?.href === undefined) return
      if (out.length === link.mark) {
        // Nothing was written for the link: take the bracket back.
        out = out.slice(0, link.mark - 1)
        if (out === '' || out.endsWith('\n')) lineStart = true
        return
      }
      const space = pendingSpace
      pendingSpace = false
      pendingLines = 0
      out += `](${link.href})`
      pendingSpace = space
    } else if (name === 'blockquote') {
      quotes = Math.max(quotes - 1, 0)
      breakLines(2)
    } else if (name === 'ul' || name === 'ol') {
      lists.pop()
      marker = undefined
      breakLines(lists.length > 0 ? 1 : 2)
    } else if (name === 'li' || name === 'dd') {
      marker = undefined
      breakLines(1)
    } else if (name === 'tr') {
      const table = tables.at(-1)
      if (table !== undefined) closeRow(table)
    } else if (name === 'table') {
      const table = tables.pop()
      if (table !== undefined) closeRow(table)
      breakLines(2)
    } else if (PARAGRAPH.has(name)) {
      breakLines(2)
    } else if (LINE.has(name)) {
      breakLines(1)
    }
  }

  while (at < html.length && out.length < MAX_OUTPUT_CHARS) {
    const lt = html.indexOf('<', at)
    if (lt === -1) {
      text(html.slice(at))
      break
    }
    if (lt > at) text(html.slice(at, lt))
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      at = end === -1 ? html.length : end + 3
      continue
    }
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const end = html.indexOf('>', lt)
      at = end === -1 ? html.length : end + 1
      continue
    }
    const tag = readTag(html, lt)
    // A tag the document never closes: a browser drops the rest too.
    if (tag === 'unterminated') break
    if (tag === undefined) {
      text('<')
      at = lt + 1
      continue
    }
    at = tag.end
    if (!tag.closing && (SKIPPED.has(tag.name) || tag.name === 'title')) {
      if (tag.attrs.trimEnd().endsWith('/')) continue
      const closer = new RegExp(`</${tag.name}\\b`, 'gi')
      closer.lastIndex = at
      const found = closer.exec(html)
      const inner = html.slice(at, found === null ? html.length : found.index)
      if (tag.name === 'title' && title === undefined) {
        const clean = decodeEntities(inner).replace(/\s+/g, ' ').trim()
        if (clean !== '') title = clean
      }
      if (found === null) break
      const end = html.indexOf('>', found.index)
      at = end === -1 ? html.length : end + 1
      continue
    }
    if (tag.closing) close(tag.name)
    else open(tag)
  }
  for (let left = pre; left > 0; left -= 1) close('pre')

  // Code keeps its spaces and blank lines; everything else loses trailing spaces and extra blank lines.
  let cleaned = ''
  let from = 0
  const end: [number, number] = [out.length, out.length]
  for (const [start, stop] of [...preSpans, end]) {
    cleaned += tidy(out.slice(from, start)) + out.slice(start, stop)
    from = stop
  }
  cleaned = cleaned.trim()
  return { ...(title !== undefined ? { title } : {}), text: cleaned }
}
