import type { App } from '../app.ts'
import { oneLine, visible, type Style } from './style.ts'

const ARGUMENT_MAX_LINES = 40
const DEFAULT_COLUMNS = 80
const MIN_WIDTH = 20
const MAX_WIDTH = 120
/** Columns taken by the `  │ ` gutter and a spare one, so a full line never wraps by itself. */
const GUTTER = 5

function cellWidth(char: string): number {
  // Overestimates on purpose: a line may come out short, never longer than the terminal.
  return (char.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1
}

/** Cuts `line` into pieces that each fit `width` terminal columns. */
function hardWrap(line: string, width: number): string[] {
  const pieces: string[] = []
  let piece = ''
  let used = 0
  for (const char of line) {
    const cells = cellWidth(char)
    if (used + cells > width && piece !== '') {
      pieces.push(piece)
      piece = ''
      used = 0
    }
    piece += char
    used += cells
  }
  pieces.push(piece)
  return pieces
}

/**
 * The arguments of an MCP call as display lines. They come from the model and
 * may be shaped by a remote server, so: control and invisible characters are
 * shown as `\u` escapes, every line (also the continuation of a long one)
 * starts with the gutter so nothing can pose as part of the prompt, and what
 * is cut off is counted.
 */
export function mcpArgumentLines(raw: string, style: Style, columns?: number): string[] {
  const width = Math.max(
    MIN_WIDTH,
    Math.min(
      MAX_WIDTH,
      (columns !== undefined && columns > 0 ? columns : DEFAULT_COLUMNS) - GUTTER,
    ),
  )
  const lines: string[] = []
  let text = raw
  let valid = true
  if (raw.trim() === '') {
    text = '{}'
  } else {
    try {
      // Stringify escapes newlines and C0 controls inside strings; `visible` covers the rest.
      text = JSON.stringify(JSON.parse(raw), null, 2)
    } catch {
      valid = false
    }
  }
  if (!valid) lines.push(style.yellow('  ! the arguments are not valid JSON; shown as sent'))
  const all = text
    .split(/\r?\n/)
    .flatMap((line) => hardWrap(visible(line), width))
    .map((line) => `  │ ${line}`)
  lines.push(...all.slice(0, ARGUMENT_MAX_LINES))
  if (all.length > ARGUMENT_MAX_LINES) {
    lines.push(
      style.yellow(
        `  ! ${all.length - ARGUMENT_MAX_LINES} more lines of arguments are NOT shown; allowing sends all of them`,
      ),
    )
  }
  return lines
}

/** `2 of 3 servers connected`, or `undefined` when no server is configured. */
export function mcpSummary(app: App): string | undefined {
  const servers = app.mcpStatus()
  if (servers.length === 0) return undefined
  const connected = servers.filter((server) => server.state === 'connected').length
  return `${connected} of ${servers.length} server${servers.length === 1 ? '' : 's'} connected`
}

/** One line per configured server for `/mcp`: state, tool count, why it failed. */
export function mcpStatusLines(app: App, style: Style): string[] {
  const servers = app.mcpStatus()
  if (servers.length === 0) return ['No MCP servers configured (mcp.servers in the user config).']
  const nameWidth = Math.min(30, Math.max(...servers.map((server) => server.name.length)))
  return servers.flatMap((server) => {
    const name = visible(oneLine(server.name, 60)).padEnd(nameWidth)
    if (server.state === 'connected') {
      const count = server.tools.length
      const confined =
        server.sandbox === 'sandboxed'
          ? `  ${style.dim('sandboxed')}`
          : server.sandbox === 'unconfined'
            ? `  ${style.red('unconfined (trusted in the user config)')}`
            : ''
      return `  ${name}  ${style.green('connected')}  ${count} tool${count === 1 ? '' : 's'}${confined}`
    }
    if (server.state === 'disabled') return `  ${name}  ${style.dim('disabled')}`
    const reason = visible(oneLine(server.error ?? 'no reason given', 300))
    const count = server.tools.length
    const line = `  ${name}  ${style.red('failed')}     ${count} tool${count === 1 ? '' : 's'} — ${reason}`
    // On its own line: a long reason is cut, and what to try must not go with it.
    if (server.hint === undefined) return [line]
    return [
      line,
      `  ${' '.repeat(nameWidth)}  ${style.dim(`Hint: ${visible(oneLine(server.hint, 400))}`)}`,
    ]
  })
}
