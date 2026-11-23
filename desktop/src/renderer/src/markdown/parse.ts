/**
 * A small Markdown parser for model output. It produces a tree of plain data;
 * raw HTML in the input stays text, and images are never loaded.
 */
export type Inline =
  | { t: 'text'; text: string }
  | { t: 'code'; text: string }
  | { t: 'strong' | 'em' | 'del'; children: Inline[] }
  | { t: 'link'; href: string; children: Inline[] }
  | { t: 'image'; alt: string; src: string }
  | { t: 'br' }

export type Block =
  | { t: 'p'; children: Inline[] }
  | { t: 'h'; level: number; children: Inline[] }
  | { t: 'code'; info: string; text: string }
  | { t: 'list'; ordered: boolean; start: number; items: Block[][] }
  | { t: 'quote'; children: Block[] }
  | { t: 'hr' }
  | { t: 'table'; head: Inline[][]; rows: Inline[][][] }

const FENCE = /^( {0,3})(`{3,}|~{3,})\s*([^`]*)$/
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const HR = /^ {0,3}([-*_])(\s*\1){2,}\s*$/
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+|$)(.*)$/
const TABLE_RULE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/
const MAX_DEPTH = 12

export function parseMarkdown(source: string): Block[] {
  return parseBlocks(source.replaceAll('\r\n', '\n').split('\n'), 0)
}

// Tabs count as four columns of indentation. Only the indentation is rewritten, and only where
// structure is read: code keeps its tabs, because it is copied out as written.
function lead(line: string): string {
  return line.replace(/^[ \t]+/, (space) => space.replaceAll('\t', '    '))
}

/** Removes up to `columns` columns of indentation. */
function cut(line: string, columns: number): string {
  let i = 0
  let left = columns
  while (left > 0 && i < line.length) {
    const ch = line[i]
    if (ch === ' ') left--
    else if (ch === '\t') {
      if (left < 4) return ' '.repeat(4 - left) + line.slice(i + 1)
      left -= 4
    } else break
    i++
  }
  return line.slice(i)
}

function splitRow(line: string): string[] {
  const cells: string[] = []
  let cell = ''
  const body = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '\\' && body[i + 1] === '|') {
      cell += '|'
      i++
    } else if (ch === '|') {
      cells.push(cell.trim())
      cell = ''
    } else {
      cell += ch
    }
  }
  cells.push(cell.trim())
  return cells
}

function startsBlock(line: string): boolean {
  return FENCE.test(line) || HEADING.test(line) || HR.test(line) || /^ {0,3}>/.test(line)
}

function parseBlocks(lines: string[], depth: number): Block[] {
  const blocks: Block[] = []
  if (depth > MAX_DEPTH) {
    const text = lines.join('\n').trim()
    return text ? [{ t: 'p', children: [{ t: 'text', text }] }] : []
  }
  let i = 0
  const at = (index: number): string => lead(lines[index] ?? '')
  while (i < lines.length) {
    const line = at(i)
    if (line.trim() === '') {
      i++
      continue
    }
    const fence = FENCE.exec(line)
    if (fence) {
      const indent = fence[1]?.length ?? 0
      const mark = fence[2] ?? '```'
      const body: string[] = []
      i++
      while (i < lines.length) {
        const l = lines[i] ?? ''
        const t = l.trim()
        if (t.startsWith(mark) && t.replaceAll(mark[0] ?? '`', '') === '') break
        body.push(cut(l, indent))
        i++
      }
      i++
      blocks.push({ t: 'code', info: (fence[3] ?? '').trim(), text: body.join('\n') })
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      blocks.push({
        t: 'h',
        level: heading[1]?.length ?? 1,
        children: parseInline(heading[2] ?? ''),
      })
      i++
      continue
    }
    if (HR.test(line)) {
      blocks.push({ t: 'hr' })
      i++
      continue
    }
    if (/^ {0,3}>/.test(line)) {
      const body: string[] = []
      while (i < lines.length && /^ {0,3}>/.test(at(i))) {
        body.push(at(i).replace(/^ {0,3}>[ \t]?/, ''))
        i++
      }
      blocks.push({ t: 'quote', children: parseBlocks(body, depth + 1) })
      continue
    }
    const item = ITEM.exec(line)
    if (item && (item[1]?.length ?? 0) < 4) {
      const ordered = /\d/.test(item[2] ?? '')
      const base = item[1]?.length ?? 0
      const items: Block[][] = []
      let body: string[] | undefined
      const flush = (): void => {
        if (body) items.push(parseBlocks(body, depth + 1))
        body = undefined
      }
      while (i < lines.length) {
        const l = at(i)
        const m = ITEM.exec(l)
        const indent = l.length - l.trimStart().length
        if (m && indent <= base + 1 && /\d/.test(m[2] ?? '') === ordered) {
          flush()
          body = [m[4] ?? '']
        } else if (l.trim() === '') {
          const next = at(i + 1)
          const nextIndent = next.length - next.trimStart().length
          const nextItem = ITEM.exec(next)
          if (next.trim() === '' || (nextIndent <= base && !(nextItem && nextIndent === base)))
            break
          body?.push('')
        } else if (indent > base) {
          body?.push(cut(lines[i] ?? '', Math.min(indent, base + 2)))
        } else if (!m && !startsBlock(l)) {
          body?.push(l.trim())
        } else {
          break
        }
        i++
      }
      flush()
      blocks.push({
        t: 'list',
        ordered,
        start: ordered ? Number.parseInt(item[2] ?? '1', 10) : 1,
        items,
      })
      continue
    }
    if (
      line.includes('|') &&
      TABLE_RULE.test(lines[i + 1] ?? '') &&
      (lines[i + 1] ?? '').includes('-')
    ) {
      const head = splitRow(line).map(parseInline)
      const rows: Inline[][][] = []
      i += 2
      while (i < lines.length && (lines[i] ?? '').includes('|') && (lines[i] ?? '').trim() !== '') {
        const cells = splitRow(lines[i] ?? '').map(parseInline)
        rows.push(head.map((_, c) => cells[c] ?? []))
        i++
      }
      blocks.push({ t: 'table', head, rows })
      continue
    }
    const para: string[] = []
    while (i < lines.length) {
      const l = at(i)
      if (l.trim() === '' || startsBlock(l)) break
      if (para.length > 0 && ITEM.test(l) && l.length - l.trimStart().length < 4) break
      para.push(l.trim())
      i++
    }
    blocks.push({ t: 'p', children: parseInline(para.join('\n')) })
  }
  return blocks
}

/** `http`, `https` and `mailto` only; anything else is not a link. */
export function safeHref(raw: string): string | undefined {
  const href = raw.trim()
  if (/[\u0000-\u0020]/.test(href)) return undefined
  return /^(https?:\/\/|mailto:)/i.test(href) ? href : undefined
}

const SPECIAL = /[`*_~[!\\\nh<]/

export function parseInline(source: string, depth = 0): Inline[] {
  const out: Inline[] = []
  let text = ''
  const flush = (): void => {
    if (text) out.push({ t: 'text', text })
    text = ''
  }
  let i = 0
  while (i < source.length) {
    const rest = source.slice(i)
    const at = rest.search(SPECIAL)
    if (at < 0) {
      text += rest
      break
    }
    text += rest.slice(0, at)
    i += at
    const ch = source[i] ?? ''
    const tail = source.slice(i)
    if (ch === '\\') {
      const next = source[i + 1]
      if (next === '\n') {
        flush()
        out.push({ t: 'br' })
      } else if (next && /[!-/:-@[-`{-~]/.test(next)) {
        text += next
      } else {
        text += '\\' + (next ?? '')
      }
      i += 2
      continue
    }
    if (ch === '\n') {
      if (text.endsWith('  ')) {
        text = text.trimEnd()
        flush()
        out.push({ t: 'br' })
      } else {
        text += '\n'
      }
      i++
      continue
    }
    if (ch === '`') {
      const ticks = /^`+/.exec(tail)?.[0] ?? '`'
      const end = source.indexOf(ticks, i + ticks.length)
      if (end > 0 && source[end + ticks.length] !== '`') {
        flush()
        let code = source.slice(i + ticks.length, end).replaceAll('\n', ' ')
        if (code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1)
        out.push({ t: 'code', text: code })
        i = end + ticks.length
        continue
      }
      text += ticks
      i += ticks.length
      continue
    }
    if (depth < MAX_DEPTH) {
      const image = ch === '!' ? /^!\[([^\]]*)\]\(([^()\s]*)(?:\s+"[^"]*")?\)/.exec(tail) : null
      if (image) {
        flush()
        out.push({ t: 'image', alt: image[1] ?? '', src: image[2] ?? '' })
        i += image[0].length
        continue
      }
      const link =
        ch === '['
          ? /^\[((?:[^[\]\\]|\\.|\[[^\]]*\])*)\]\(\s*<?((?:[^()\s<>]|\([^()\s]*\))*)>?(?:\s+"[^"]*")?\s*\)/.exec(
              tail,
            )
          : null
      if (link) {
        flush()
        const children = parseInline(link[1] ?? '', depth + 1)
        const href = safeHref(link[2] ?? '')
        if (href) out.push({ t: 'link', href, children })
        else out.push(...children)
        i += link[0].length
        continue
      }
      const auto =
        ch === '<'
          ? /^<(https?:\/\/[^\s<>]+)>/.exec(tail)
          : ch === 'h'
            ? /^https?:\/\/[^\s<>`]+/.exec(tail)
            : null
      const boundary = i === 0 || /[\s(（，。：:]/.test(source[i - 1] ?? '')
      if (auto && (ch === '<' || boundary)) {
        let url = auto[1] ?? auto[0]
        let used = auto[0].length
        if (ch === 'h') {
          let trimmed = url
          for (;;) {
            const next = trimmed.replace(/[.,;:!?\]}'"，。；：！？）】」]+$/, '')
            const open = next.split('(').length
            const close = next.split(')').length
            const cut = next.endsWith(')') && close > open ? next.slice(0, -1) : next
            if (cut === trimmed) break
            trimmed = cut
          }
          used -= url.length - trimmed.length
          url = trimmed
        }
        const href = safeHref(url)
        if (href) {
          flush()
          out.push({ t: 'link', href, children: [{ t: 'text', text: url }] })
          i += used
          continue
        }
      }
      const mark = /^(\*\*|__|~~|\*|_)/.exec(tail)?.[1]
      if (mark) {
        const word = mark[0] === '_'
        const before = source[i - 1] ?? ' '
        const opens =
          !/\s/.test(source[i + mark.length] ?? ' ') && (!word || !/[\p{L}\p{N}]/u.test(before))
        let end = opens ? source.indexOf(mark, i + mark.length + 1) : -1
        while (end > 0) {
          const closes =
            !/\s/.test(source[end - 1] ?? ' ') &&
            (mark.length > 1 || source[end + 1] !== mark) &&
            (!word || !/[\p{L}\p{N}]/u.test(source[end + mark.length] ?? ' '))
          if (closes) break
          end = source.indexOf(mark, end + mark.length)
        }
        if (end > 0) {
          flush()
          const children = parseInline(source.slice(i + mark.length, end), depth + 1)
          out.push({ t: mark === '~~' ? 'del' : mark.length === 2 ? 'strong' : 'em', children })
          i = end + mark.length
          continue
        }
        text += mark
        i += mark.length
        continue
      }
    }
    text += ch
    i++
  }
  flush()
  return out
}
