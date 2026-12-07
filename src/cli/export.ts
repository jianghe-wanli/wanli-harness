import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { App } from '../app.ts'
import { loadConfig, type ConfigOverrides } from '../core/config.ts'
import { HarnessError } from '../core/errors.ts'
import type { Session, SessionEvent, SessionMeta, ToolCall, ToolMessage } from '../core/types.ts'
import { UsageError } from './args.ts'
import { createHeadlessApprover } from './approval.ts'
import type { Runtime } from './runtime.ts'
import { closeQuietly } from './startup.ts'
import { oneLine, sanitize } from './style.ts'

export const EXPORT_HELP = `Usage: wanli export <session-id>

Prints the session as Markdown on stdout: user and assistant messages, tool
calls with their results, and where the context was compacted. To keep it,
redirect it yourself:

  wanli export <session-id> > session.md

In an interactive session, /export writes the current session to
<WANLI_HOME>/exports/<session-id>.md (default ~/.wanli/exports/). Neither
command writes to a path of your choosing, and neither starts an MCP server or
needs a model key. An export holds what the session held, file contents and
command output included.
`

/** Characters of one tool result kept in an export; the rest is counted, not shown. */
const MAX_RESULT_CHARS = 20_000

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

/** A fenced block no run of backticks inside `text` can close. */
function fenced(raw: string, language: string): string {
  // Before the fence is measured: a removed character can join two runs of backticks.
  const text = sanitize(raw)
  let longest = 0
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}${language}\n${text.replace(/\n+$/, '')}\n${fence}`
}

function quoted(text: string): string {
  return text
    .trimEnd()
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n')
}

/** Outside code: no image is fetched and no HTML runs when the export is opened in a viewer. */
function inert(text: string): string {
  return text.replace(/!\[/g, '!\\[').replace(/<(?=[A-Za-z/!?])/g, '&lt;')
}

/**
 * One line of message text outside a fenced block. Code spans that open and
 * close on the line are kept as written, everything else is made inert.
 * `open` says a backtick run above in the same paragraph has no partner, or
 * the line may be a table row: a viewer may then read the spans differently,
 * so nothing on the line is kept as code.
 */
function inertLine(line: string, open: boolean): { text: string; open: boolean } {
  let out = ''
  let plain = ''
  let unpaired = false
  let i = 0
  while (i < line.length) {
    const char = line.charAt(i)
    if (char === '\\') {
      plain += line.slice(i, i + 2)
      i += 2
      continue
    }
    if (char !== '`') {
      plain += char
      i += 1
      continue
    }
    let end = i
    while (line.charAt(end) === '`') end += 1
    const run = line.slice(i, end)
    let close = -1
    for (const match of line.slice(end).matchAll(/`+/g)) {
      if (match[0].length === run.length) {
        close = end + match.index
        break
      }
    }
    if (close === -1) {
      unpaired = true
      plain += run
      i = end
      continue
    }
    out += inert(plain) + line.slice(i, close + run.length)
    plain = ''
    i = close + run.length
  }
  if (open || unpaired || line.includes('|')) return { text: inert(line), open: open || unpaired }
  return { text: out + inert(plain), open: false }
}

/**
 * Message text as it goes into the export. It stays Markdown, but images and
 * HTML outside code are made inert, and a fenced block the text leaves open
 * is closed so that it cannot take in what follows. Only fences that start at
 * the left margin count as code. After a fence indented by one to three
 * spaces, which may or may not sit in a list item, a viewer and this code can
 * disagree on where blocks end, so the rest of the text is all treated as text.
 */
function messageText(text: string): string {
  const lines: string[] = []
  let fence: { char: string; length: number } | undefined
  let open = false
  let unsure = false
  // Leading spaces of the first line stay: they decide whether it opens a block.
  const body = sanitize(text)
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd()
  for (const line of body.split('\n')) {
    if (fence !== undefined) {
      lines.push(line)
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1]
      if (closing?.startsWith(fence.char) === true && closing.length >= fence.length) {
        fence = undefined
      }
      continue
    }
    unsure ||= /^ {1,3}(?:`{3}|~{3})/.test(line)
    const opening = unsure ? null : /^(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line)
    const marker = opening?.[1] ?? opening?.[2]
    if (marker !== undefined) {
      fence = { char: marker.charAt(0), length: marker.length }
      open = false
      lines.push(line)
    } else if (line.trim() === '') {
      open = false
      lines.push(line)
    } else {
      const result = inertLine(line, open)
      open = result.open
      lines.push(result.text)
    }
  }
  if (fence !== undefined) lines.push(fence.char.repeat(fence.length))
  return lines.join('\n')
}

function inlineCode(text: string): string {
  const flat = oneLine(text, 120).replaceAll('`', "'")
  return `\`${flat === '' ? '?' : flat}\``
}

function argumentsBlock(call: ToolCall): string {
  try {
    return fenced(JSON.stringify(JSON.parse(call.arguments), null, 2), 'json')
  } catch {
    return fenced(call.arguments, 'text')
  }
}

function resultBlock(result: ToolMessage): string {
  const { content } = result
  const label = result.isError === true ? 'Result (error):' : 'Result:'
  if (content.length <= MAX_RESULT_CHARS) return `${label}\n\n${fenced(content, 'text')}`
  const dropped = content.length - MAX_RESULT_CHARS
  return `${label}\n\n${fenced(content.slice(0, MAX_RESULT_CHARS), 'text')}\n\n_[${dropped} more characters of this result are left out of the export]_`
}

/**
 * The session log as Markdown: user and assistant messages, each tool call
 * with its result, compaction and undo markers. The system prompt and the
 * bookkeeping events (usage, permissions, checkpoints, hooks, tool lists) are
 * left out. Terminal control characters are removed; images and HTML in
 * message text are shown as text, so opening the export fetches nothing.
 */
export function renderSessionMarkdown(meta: SessionMeta, events: readonly SessionEvent[]): string {
  const results = new Map<string, { at: number; message: ToolMessage }[]>()
  events.forEach((event, at) => {
    if (event.type !== 'message' || event.message.role !== 'tool') return
    const queue = results.get(event.message.toolCallId) ?? []
    queue.push({ at, message: event.message })
    results.set(event.message.toolCallId, queue)
  })
  /** The first result logged after the call; an id may be used again by a later reply. */
  const resultOf = (id: string, at: number): ToolMessage | undefined => {
    const queue = results.get(id) ?? []
    while (queue[0] !== undefined && queue[0].at < at) queue.shift()
    return queue.shift()?.message
  }
  const shown = new Set<ToolMessage>()
  const parts: string[] = [
    `# Session ${meta.id}`,
    [
      `- Directory: ${inlineCode(meta.cwd)}`,
      `- Created: ${meta.createdAt}`,
      ...(meta.parentId === undefined ? [] : [`- Parent session: ${inlineCode(meta.parentId)}`]),
      ...(meta.kind === undefined ? [] : [`- Kind: ${meta.kind}`]),
    ].join('\n'),
  ]

  for (const [at, event] of events.entries()) {
    if (event.type === 'compaction') {
      parts.push(
        '---',
        `**Context compacted** (${event.ts}): the conversation above was replaced, for the model, by this summary.`,
        quoted(messageText(event.summary)),
        '---',
      )
    } else if (event.type === 'restore') {
      const count = event.files.length
      parts.push(
        `_Undo (${event.ts}): the file changes of an earlier turn were put back (${count} ${count === 1 ? 'path' : 'paths'})._`,
      )
    }
    if (event.type !== 'message') continue
    const { message } = event
    if (message.role === 'user') {
      parts.push(
        '## User',
        message.content.trim() === '' ? '_(empty)_' : messageText(message.content),
      )
    } else if (message.role === 'assistant') {
      parts.push('## Assistant')
      const reasoning = message.reasoning?.trim() ?? ''
      if (reasoning !== '') parts.push('**Reasoning**', quoted(messageText(reasoning)))
      if (message.content.trim() !== '') parts.push(messageText(message.content))
      for (const call of message.toolCalls ?? []) {
        parts.push(`**Tool call: ${inlineCode(call.name)}**`, argumentsBlock(call))
        const result = resultOf(call.id, at)
        if (result === undefined) {
          parts.push('_No result recorded._')
        } else {
          shown.add(result)
          parts.push(resultBlock(result))
        }
      }
    } else if (message.role === 'tool' && !shown.has(message)) {
      // A result whose call is not in the log before it: shown where it stands.
      shown.add(message)
      parts.push(`**Tool result: ${inlineCode(message.name)}**`, resultBlock(message))
    }
  }
  return `${sanitize(parts.join('\n\n'))}\n`
}

function isRealDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Writes the export of `session` to `<home>/exports/<id>.md` and returns the
 * path. The file goes nowhere else: the user state directory is outside every
 * project and already holds the log the export is made from.
 */
export function writeSessionExport(home: string, session: Session): string {
  const { id } = session.meta
  if (!SESSION_ID.test(id)) {
    throw new HarnessError('export_failed', `Cannot export: "${id}" is not usable as a file name.`)
  }
  const dir = join(home, 'exports')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!isRealDirectory(dir)) {
    throw new HarnessError(
      'export_failed',
      `Cannot export: ${dir} is not a directory of its own (a link?). Remove it and run /export again.`,
    )
  }
  const target = join(dir, `${id}.md`)
  const temporary = join(dir, `.${id}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    // `wx` never opens an existing file or link, and the rename replaces a link at the target instead of following it.
    writeFileSync(temporary, renderSessionMarkdown(session.meta, session.events()), {
      flag: 'wx',
      mode: 0o600,
    })
    renameSync(temporary, target)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw new HarnessError('export_failed', `Cannot write ${target}.`, { cause: error })
  }
  return target
}

/** `/export`: no path argument, see `writeSessionExport`. */
export function exportCommand(
  arg: string,
  app: App,
  session: Session | undefined,
  line: (text: string) => void,
): void {
  if (arg.trim() !== '') {
    line(
      `/export takes no path: it writes to ${join(app.paths.home, 'exports')}. For another place, run: wanli export <session-id> > file.md`,
    )
    return
  }
  if (session === undefined) {
    line('Nothing to export: no session yet.')
    return
  }
  line(`exported to ${writeSessionExport(app.paths.home, session)}`)
}

/** Every configured MCP server turned off: reading a log needs none of them running. */
function withoutMcp(runtime: Runtime): ConfigOverrides {
  const { config } = loadConfig({ cwd: runtime.cwd, env: runtime.env })
  const servers = Object.fromEntries(
    Object.entries(config.mcp.servers).map(([name, server]) => [
      name,
      { ...server, enabled: false },
    ]),
  )
  return { mcp: { servers } }
}

/** `wanli export <session-id>`: the session as Markdown on stdout. */
export async function runExport(argv: readonly string[], runtime: Runtime): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    runtime.stdout.write(EXPORT_HELP)
    return 0
  }
  const [id, ...rest] = argv
  if (id === undefined || id.startsWith('-') || rest.length > 0) {
    throw new UsageError('export needs exactly one session id: wanli export <session-id>')
  }
  if (!SESSION_ID.test(id)) throw new UsageError(`export: "${oneLine(id, 80)}" is not a session id`)
  const app = await runtime.createApp({
    cwd: runtime.cwd,
    approver: createHeadlessApprover(),
    env: runtime.env,
    overrides: withoutMcp(runtime),
    version: runtime.version,
  })
  const warn = (warning: string): void => void runtime.stderr.write(`! ${warning}\n`)
  let session: Session | undefined
  try {
    session = await app.sessions.open(id)
    runtime.stdout.write(renderSessionMarkdown(session.meta, session.events()))
    return 0
  } finally {
    await closeQuietly('the session', session?.close.bind(session), warn)
    await closeQuietly('the app', app.close.bind(app), warn)
  }
}
