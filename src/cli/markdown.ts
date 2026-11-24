import type { Style } from './style.ts'

const MAX_INLINE_DEPTH = 8
const RULE_WIDTH = 40
const PREFIX_SPACE_LIMIT = 16

interface TextAttrs {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  color?: 'cyan' | 'yellow'
}

type InlineToken =
  | { t: 'text'; text: string }
  | { t: 'code'; text: string }
  | { t: 'bold' | 'italic'; children: InlineToken[] }

function paint(text: string, attrs: TextAttrs, style: Style): string {
  if (text === '') return ''
  let out = text
  if (attrs.color === 'cyan') out = style.cyan(out)
  else if (attrs.color === 'yellow') out = style.yellow(out)
  if (attrs.underline) out = style.underline(out)
  if (attrs.italic) out = style.italic(out)
  if (attrs.bold) out = style.bold(out)
  return out
}

function renderTokens(tokens: InlineToken[], attrs: TextAttrs, style: Style): string {
  let out = ''
  for (const token of tokens) {
    if (token.t === 'text') {
      out += paint(token.text, attrs, style)
    } else if (token.t === 'code') {
      out += paint(token.text, { ...attrs, color: 'yellow' }, style)
    } else if (token.t === 'bold') {
      out += renderTokens(token.children, { ...attrs, bold: true }, style)
    } else {
      out += renderTokens(token.children, { ...attrs, italic: true }, style)
    }
  }
  return out
}

function isEscapablePunctuation(ch: string): boolean {
  return /[!-/:-@[-`{-~]/.test(ch)
}

function findClosingTicks(source: string, from: number, ticks: string): number {
  let pos = from
  while (pos < source.length) {
    const idx = source.indexOf(ticks, pos)
    if (idx === -1) return -1
    const beforeTick = source[idx - 1] === '`'
    const afterTick = source[idx + ticks.length] === '`'
    if (!beforeTick && !afterTick) return idx
    pos = idx + ticks.length
    while (source[pos] === '`') pos += 1
  }
  return -1
}

function findClosingStars(source: string, openEnd: number, mark: '**' | '*'): number {
  let pos = openEnd
  while (pos < source.length) {
    const ch = source[pos]
    if (ch === '\\' && pos + 1 < source.length) {
      pos += 2
      continue
    }
    if (ch === '`') {
      const ticks = /^`+/.exec(source.slice(pos))?.[0] ?? '`'
      const close = findClosingTicks(source, pos + ticks.length, ticks)
      if (close !== -1) {
        pos = close + ticks.length
        continue
      }
      pos += ticks.length
      continue
    }
    if (source.startsWith(mark, pos) && pos > openEnd) {
      const prev = source[pos - 1] ?? ' '
      if (!/\s/.test(prev)) {
        if (mark === '*') {
          if (source[pos + 1] !== '*' && prev !== '*') return pos
        } else {
          // For `***bold***`, keep the inner `*` inside the bold span so italic wraps inside bold.
          if (source[openEnd] === '*' && source[pos + 2] === '*') {
            let shifted = pos
            while (source[shifted + 2] === '*') shifted += 1
            return shifted
          }
          return pos
        }
      }
    }
    pos += 1
  }
  return -1
}

const INLINE_SPECIAL = /[`*\\]/

/**
 * Parses inline markdown (`**bold**`, `*italic*`, `` `code` ``, `\` escapes).
 * When `final` is false, stops before any unclosed or ambiguous trailing delimiter
 * and reports the safe prefix index that will parse identically regardless of
 * subsequent characters appended to `source`.
 */
function scanInline(
  source: string,
  final: boolean,
  depth = 0,
): { tokens: InlineToken[]; safeEnd: number } {
  const tokens: InlineToken[] = []
  let text = ''
  let safeEnd = 0
  const flushText = (endIndex: number): void => {
    if (text !== '') tokens.push({ t: 'text', text })
    text = ''
    safeEnd = endIndex
  }

  if (depth >= MAX_INLINE_DEPTH) {
    return { tokens: source === '' ? [] : [{ t: 'text', text: source }], safeEnd: source.length }
  }

  let i = 0
  while (i < source.length) {
    const rest = source.slice(i)
    const at = rest.search(INLINE_SPECIAL)
    if (at < 0) {
      text += rest
      i = source.length
      flushText(i)
      break
    }
    if (at > 0) {
      text += rest.slice(0, at)
      i += at
      safeEnd = i
    }

    const ch = source[i] ?? ''
    if (ch === '\\') {
      const next = source[i + 1]
      if (next === undefined) {
        if (!final) {
          flushText(i)
          return { tokens, safeEnd }
        }
        text += '\\'
        i += 1
        flushText(i)
        continue
      }
      text += isEscapablePunctuation(next) ? next : `\\${next}`
      i += 2
      safeEnd = i
      continue
    }

    if (ch === '`') {
      const ticks = /^`+/.exec(source.slice(i))?.[0] ?? '`'
      if (!final && i + ticks.length === source.length) {
        flushText(i)
        return { tokens, safeEnd }
      }
      const close = findClosingTicks(source, i + ticks.length, ticks)
      if (close !== -1) {
        if (!final && close + ticks.length === source.length) {
          flushText(i)
          return { tokens, safeEnd }
        }
        flushText(i)
        let code = source.slice(i + ticks.length, close).replaceAll('\n', ' ')
        if (code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') {
          code = code.slice(1, -1)
        }
        tokens.push({ t: 'code', text: code })
        i = close + ticks.length
        safeEnd = i
        continue
      }
      if (!final) {
        flushText(i)
        return { tokens, safeEnd }
      }
      text += ticks
      i += ticks.length
      safeEnd = i
      continue
    }

    // ch === '*'
    if (!final && /^\*+$/.test(source.slice(i))) {
      flushText(i)
      return { tokens, safeEnd }
    }
    const mark: '**' | '*' = source.startsWith('**', i) ? '**' : '*'
    const afterOpen = source[i + mark.length]
    if (!final && afterOpen === undefined) {
      flushText(i)
      return { tokens, safeEnd }
    }
    const opens = afterOpen !== undefined && !/\s/.test(afterOpen)
    const close = opens ? findClosingStars(source, i + mark.length, mark) : -1
    if (close !== -1) {
      const afterClose = source[close + mark.length]
      if (!final && (afterClose === undefined || afterClose === '*')) {
        flushText(i)
        return { tokens, safeEnd }
      }
      flushText(i)
      const inner = scanInline(source.slice(i + mark.length, close), true, depth + 1)
      tokens.push({ t: mark === '**' ? 'bold' : 'italic', children: inner.tokens })
      i = close + mark.length
      safeEnd = i
      continue
    }
    if (opens && !final) {
      flushText(i)
      return { tokens, safeEnd }
    }
    text += mark
    i += mark.length
    safeEnd = i
  }

  flushText(i)
  return { tokens, safeEnd }
}

/** Renders a single line/span of inline Markdown with the given base styling. */
export function renderInlineMarkdown(source: string, style: Style, base: TextAttrs = {}): string {
  const { tokens } = scanInline(source, true)
  return renderTokens(tokens, base, style)
}

function headingAttrs(level: number): TextAttrs {
  if (level === 1) return { bold: true, underline: true, color: 'cyan' }
  if (level === 2) return { bold: true, color: 'cyan' }
  if (level === 3) return { bold: true }
  return { color: 'cyan' }
}

function horizontalRule(style: Style): string {
  return style.dim('─'.repeat(RULE_WIDTH))
}

function fenceTopRule(lang: string, style: Style): string {
  if (lang === '') return style.dim('─'.repeat(RULE_WIDTH))
  const pad = Math.max(4, RULE_WIDTH - 5 - lang.length)
  return `${style.dim('─── ')}${style.cyan(lang)}${style.dim(` ${'─'.repeat(pad)}`)}`
}

function fenceBottomRule(style: Style): string {
  return style.dim('─'.repeat(RULE_WIDTH))
}

function isHorizontalRule(line: string): boolean {
  return /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)
}

function isClosingFencePrefix(line: string, fenceChar: string, fenceLen: number): boolean {
  let i = 0
  let spaces = 0
  while (i < line.length && line[i] === ' ' && spaces < 3) {
    spaces += 1
    i += 1
  }
  let marks = 0
  while (i < line.length && line[i] === fenceChar) {
    marks += 1
    i += 1
  }
  if (i === line.length) return true
  if (marks < fenceLen) return false
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1
  return i === line.length
}

function isClosingFenceExact(line: string, fenceChar: string, fenceLen: number): boolean {
  let i = 0
  let spaces = 0
  while (i < line.length && line[i] === ' ' && spaces < 3) {
    spaces += 1
    i += 1
  }
  let marks = 0
  while (i < line.length && line[i] === fenceChar) {
    marks += 1
    i += 1
  }
  if (marks < fenceLen) return false
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1
  return i === line.length
}

function couldBePrefix(buf: string): boolean {
  if (/^[ ]+$/.test(buf)) return buf.length < PREFIX_SPACE_LIMIT
  if (/^ {0,3}#{1,6}$/.test(buf)) return true
  if (/^ {0,3}(?:`+|~+)$/.test(buf)) return true
  if (/^[ \t]*[-*+]$/.test(buf)) return true
  if (/^[ \t]*\d{1,9}[.)]?$/.test(buf)) return true
  if (/^ {0,3}([-*_])(?:[ \t]*\1)*[ \t]*$/.test(buf)) return true
  return false
}

export interface MarkdownStream {
  push(text: string): void
  flush(): void
}

/**
 * Streams Markdown text to `write` using `style`, buffering only as much as
 * needed to resolve line prefixes, fenced code blocks and split inline markers.
 * Calling `flush()` at the end of a message or before another block writes
 * everything buffered without losing characters.
 */
export function createMarkdownStream(write: (text: string) => void, style: Style): MarkdownStream {
  let mode: 'prefix' | 'heading' | 'fence-open' | 'inline' | 'fence' = 'prefix'
  let buf = ''
  let headingLevel = 1
  let fenceIndent = 0
  let fenceChar: '`' | '~' = '`'
  let fenceLen = 3
  let fenceLineBuf = ''
  let fenceLineDecided = false

  const emitInlineSafe = (): void => {
    const { tokens, safeEnd } = scanInline(buf, false)
    if (safeEnd === 0) return
    write(renderTokens(tokens, {}, style))
    buf = buf.slice(safeEnd)
  }

  const pushInlineChar = (ch: string): void => {
    if (ch === '\n') {
      write(`${renderInlineMarkdown(buf, style)}\n`)
      buf = ''
      mode = 'prefix'
      return
    }
    buf += ch
    emitInlineSafe()
  }

  const switchToInline = (initial: string): void => {
    mode = 'inline'
    buf = ''
    for (const ch of initial) buf += ch
    emitInlineSafe()
  }

  const pushPrefixChar = (ch: string): void => {
    if (ch === '\n') {
      const openFence = /^( {0,3})(`{3,}|~{3,})$/.exec(buf)
      if (openFence !== null) {
        fenceChar = (openFence[2]?.[0] ?? '`') as '`' | '~'
        fenceLen = openFence[2]?.length ?? 3
        write(`${fenceTopRule('', style)}\n`)
        buf = ''
        fenceLineBuf = ''
        fenceLineDecided = false
        mode = 'fence'
        return
      }
      if (isHorizontalRule(buf)) {
        write(`${horizontalRule(style)}\n`)
        buf = ''
        return
      }
      write(`${renderInlineMarkdown(buf, style)}\n`)
      buf = ''
      return
    }

    buf += ch

    const heading = /^ {0,3}(#{1,6})[ \t]$/.exec(buf)
    if (heading !== null) {
      headingLevel = heading[1]?.length ?? 1
      buf = ''
      mode = 'heading'
      return
    }

    const unordered = /^([ \t]*)[-*+][ \t]$/.exec(buf)
    if (unordered !== null) {
      write(`${unordered[1] ?? ''}${style.cyan('•')} `)
      buf = ''
      mode = 'inline'
      return
    }

    const ordered = /^([ \t]*)(\d{1,9}[.)])[ \t]$/.exec(buf)
    if (ordered !== null) {
      write(`${ordered[1] ?? ''}${style.cyan(ordered[2] ?? '1.')} `)
      buf = ''
      mode = 'inline'
      return
    }

    if (couldBePrefix(buf)) return

    const fenceOpen = /^( {0,3})(`{3,}|~{3,})([^`~]|[\s\S]*)$/.exec(buf)
    if (fenceOpen !== null) {
      const mark = fenceOpen[2] ?? '```'
      const info = fenceOpen[3] ?? ''
      const char = (mark[0] ?? '`') as '`' | '~'
      if (char === '`' && info.includes('`')) {
        switchToInline(buf)
        return
      }
      fenceIndent = fenceOpen[1]?.length ?? 0
      fenceChar = char
      fenceLen = mark.length
      buf = info
      mode = 'fence-open'
      return
    }

    switchToInline(buf)
  }

  const pushHeadingChar = (ch: string): void => {
    if (ch === '\n') {
      const clean = buf.replace(/[ \t]+#+[ \t]*$/, '').trimEnd()
      write(`${renderInlineMarkdown(clean, style, headingAttrs(headingLevel))}\n`)
      buf = ''
      mode = 'prefix'
      return
    }
    buf += ch
  }

  const pushFenceOpenChar = (ch: string): void => {
    if (ch === '\n') {
      write(`${fenceTopRule(buf.trim(), style)}\n`)
      buf = ''
      fenceLineBuf = ''
      fenceLineDecided = false
      mode = 'fence'
      return
    }
    if (fenceChar === '`' && ch === '`') {
      const raw = `${' '.repeat(fenceIndent)}${fenceChar.repeat(fenceLen)}${buf}${ch}`
      switchToInline(raw)
      return
    }
    buf += ch
  }

  const pushFenceText = (text: string, startIndex: number): number => {
    let i = startIndex
    while (i < text.length) {
      const ch = text[i] ?? ''
      if (ch === '\n') {
        if (!fenceLineDecided && isClosingFenceExact(fenceLineBuf, fenceChar, fenceLen)) {
          write(`${fenceBottomRule(style)}\n`)
          fenceLineBuf = ''
          fenceLineDecided = false
          mode = 'prefix'
          return i + 1
        }
        if (!fenceLineDecided) write(`  ${fenceLineBuf}\n`)
        else write('\n')
        fenceLineBuf = ''
        fenceLineDecided = false
        i += 1
        continue
      }

      if (fenceLineDecided) {
        const nextNl = text.indexOf('\n', i)
        if (nextNl === -1) {
          write(text.slice(i))
          return text.length
        }
        write(text.slice(i, nextNl + 1))
        fenceLineDecided = false
        i = nextNl + 1
        continue
      }

      fenceLineBuf += ch
      if (!isClosingFencePrefix(fenceLineBuf, fenceChar, fenceLen)) {
        write(`  ${fenceLineBuf}`)
        fenceLineBuf = ''
        fenceLineDecided = true
      }
      i += 1
    }
    return i
  }

  return {
    push(text) {
      let i = 0
      while (i < text.length) {
        if (mode === 'fence') {
          i = pushFenceText(text, i)
          continue
        }
        const ch = text[i] ?? ''
        if (mode === 'prefix') pushPrefixChar(ch)
        else if (mode === 'heading') pushHeadingChar(ch)
        else if (mode === 'fence-open') pushFenceOpenChar(ch)
        else pushInlineChar(ch)
        i += 1
      }
    },

    flush() {
      if (mode === 'prefix') {
        if (buf === '') return
        if (isHorizontalRule(buf)) write(horizontalRule(style))
        else write(renderInlineMarkdown(buf, style))
        buf = ''
        return
      }
      if (mode === 'heading') {
        const clean = buf.replace(/[ \t]+#+[ \t]*$/, '').trimEnd()
        write(renderInlineMarkdown(clean, style, headingAttrs(headingLevel)))
        buf = ''
        mode = 'prefix'
        return
      }
      if (mode === 'fence-open') {
        const raw = `${' '.repeat(fenceIndent)}${fenceChar.repeat(fenceLen)}${buf}`
        write(raw)
        buf = ''
        mode = 'prefix'
        return
      }
      if (mode === 'inline') {
        if (buf !== '') write(renderInlineMarkdown(buf, style))
        buf = ''
        mode = 'prefix'
        return
      }
      // mode === 'fence'
      if (!fenceLineDecided) {
        if (fenceLineBuf !== '' && isClosingFenceExact(fenceLineBuf, fenceChar, fenceLen)) {
          write(`${fenceBottomRule(style)}\n`)
        } else {
          if (fenceLineBuf !== '') write(`  ${fenceLineBuf}\n`)
          write(`${fenceBottomRule(style)}\n`)
        }
      } else {
        write(`\n${fenceBottomRule(style)}\n`)
      }
      fenceLineBuf = ''
      fenceLineDecided = false
      mode = 'prefix'
    },
  }
}
