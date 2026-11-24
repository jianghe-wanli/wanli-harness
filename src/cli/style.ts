export interface Style {
  readonly enabled: boolean
  bold(text: string): string
  dim(text: string): string
  italic(text: string): string
  underline(text: string): string
  red(text: string): string
  green(text: string): string
  yellow(text: string): string
  cyan(text: string): string
}

export type Env = Record<string, string | undefined>

export interface TtyLike {
  isTTY?: boolean
}

/** Colour is on only for a TTY, and never when `NO_COLOR` is set or the terminal is dumb. */
export function colorEnabled(stream: TtyLike, env: Env): boolean {
  if (stream.isTTY !== true) return false
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false
  return env.TERM !== 'dumb'
}

export function createStyle(enabled: boolean): Style {
  const wrap = (open: number, close: number) => (text: string) =>
    enabled && text !== '' ? `\u001b[${open}m${text}\u001b[${close}m` : text
  return {
    enabled,
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    italic: wrap(3, 23),
    underline: wrap(4, 24),
    red: wrap(31, 39),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    cyan: wrap(36, 39),
  }
}

// Model output, tool arguments and file previews are untrusted: an escape
// sequence in them could repaint the approval prompt or retitle the terminal.
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

/** Removes terminal control characters, keeping newlines and tabs. */
export function sanitize(text: string): string {
  return text.replace(CONTROL_CHARS, '')
}

// Characters that draw nothing or reorder what is drawn: controls, soft hyphen,
// zero-width and bidirectional marks, line and paragraph separators, tags.
const HIDDEN_CHARS =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]/gu

/** Replaces characters a terminal would act on or hide with a visible `\u` escape. */
export function visible(text: string): string {
  return text.replace(HIDDEN_CHARS, (char) => {
    const code = char.codePointAt(0) ?? 0
    const hex = code.toString(16)
    return code > 0xffff ? `\\u{${hex}}` : `\\u${hex.padStart(4, '0')}`
  })
}

/** Collapses text to one sanitised line of at most `max` characters. */
export function oneLine(text: string, max: number): string {
  const flat = sanitize(text).replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1))}…`
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const seconds = Math.round(ms / 1000)
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
}
