import type { App } from '../app.ts'
import type { ToolResult } from '../core/types.ts'
import { oneLine, visible, type Style } from './style.ts'

/** Diagnostics listed under a tool line before the rest is only counted. */
const MAX_LISTED = 5

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}

/** What goes at the end of a tool line: per language server, what it found in the changed file. */
export function diagnosticsNote(result: ToolResult, style: Style): string {
  const notes = (result.diagnostics ?? []).flatMap((run) => {
    const server = visible(oneLine(run.server, 40))
    if (run.outcome !== 'ok') return [style.yellow(`${server}: no diagnostics`)]
    const parts = [
      ...(run.errors > 0 ? [style.red(count(run.errors, 'error'))] : []),
      ...(run.warnings > 0 ? [style.yellow(count(run.warnings, 'warning'))] : []),
    ]
    return parts.length === 0 ? [] : [`${server}: ${parts.join(', ')}`]
  })
  return notes.length === 0 ? '' : ` ${style.dim('·')} ${notes.join(style.dim(' · '))}`
}

/**
 * The diagnostics the model was given with a tool result, as lines under the tool line. They
 * are a language server's words about project files: nothing of theirs controls the terminal.
 */
export function diagnosticsLines(result: ToolResult, style: Style): string[] {
  const lines: string[] = []
  for (const run of result.diagnostics ?? []) {
    if (run.outcome !== 'ok') {
      lines.push(style.dim(`  │ ${visible(oneLine(run.reason ?? 'not available', 200))}`))
      continue
    }
    for (const entry of run.shown.slice(0, MAX_LISTED)) {
      const code = entry.code === undefined ? '' : ` ${visible(oneLine(entry.code, 40))}`
      const where = `${entry.line}:${entry.column}`
      const text = `  │ ${entry.severity} ${where}${code}: ${visible(oneLine(entry.message, 200))}`
      lines.push(entry.severity === 'error' ? style.red(text) : style.yellow(text))
    }
    if (run.shown.length > MAX_LISTED) {
      lines.push(style.dim(`  │ … ${run.shown.length - MAX_LISTED} more given to the model`))
    }
  }
  return lines
}

/** `1 of 2 servers running`, or `undefined` when no language server is configured. */
export function lspSummary(app: App): string | undefined {
  const servers = app.lspStatus().filter((server) => server.state !== 'disabled')
  if (servers.length === 0) return undefined
  const ready = servers.filter((server) => server.state === 'ready').length
  return `${ready} of ${servers.length} language server${servers.length === 1 ? '' : 's'} running (they start with the first file they are for)`
}

/** One line per configured server for `/lsp`: state, file endings, why it failed. */
export function lspStatusLines(app: App, style: Style): string[] {
  const servers = app.lspStatus()
  if (servers.length === 0) {
    return ['No language servers configured (lsp.servers in the user config).']
  }
  const nameWidth = Math.min(30, Math.max(...servers.map((server) => server.name.length)))
  return servers.map((server) => {
    const name = visible(oneLine(server.name, 60)).padEnd(nameWidth)
    const endings = style.dim(visible(oneLine(server.extensions.join(' '), 80)))
    if (server.state === 'disabled') return `  ${name}  ${style.dim('disabled')}  ${endings}`
    const confined =
      server.sandbox === 'sandboxed'
        ? style.dim('sandboxed')
        : style.red('unconfined (trusted in the user config)')
    if (server.state === 'failed') {
      const reason = visible(oneLine(server.error ?? 'no reason given', 300))
      return `  ${name}  ${style.red('failed')}    ${endings} — ${reason}`
    }
    const state =
      server.state === 'ready'
        ? style.green('running')
        : server.state === 'starting'
          ? style.yellow('starting')
          : style.dim('not started yet')
    return `  ${name}  ${state}  ${endings}  ${confined}`
  })
}
