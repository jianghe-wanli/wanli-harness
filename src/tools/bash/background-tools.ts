import { ToolInputError } from '../../core/errors.ts'
import { asObject, defineTool, optionalInteger, optionalString } from '../../core/tool.ts'
import type { Tool, ToolResult } from '../../core/types.ts'
import type { BackgroundCommand, BackgroundCommands } from './background.ts'
import { describeActivity } from './egress.ts'

/** Longest a `bash_output` call waits for new output. */
export const MAX_WAIT_MS = 120_000

const MAX_COMMAND_CHARS = 200

function failure(content: string): ToolResult {
  return { content, isError: true }
}

function oneLine(command: string): string {
  const flat = command.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_COMMAND_CHARS ? `${flat.slice(0, MAX_COMMAND_CHARS)}…` : flat
}

function describeState(command: BackgroundCommand): string {
  const outcome = command.outcome
  if (outcome === undefined) return 'Still running.'
  switch (command.stoppedBy) {
    case 'model':
      return 'Stopped by bash_stop; the command and its child processes were killed.'
    case 'user':
      return 'Stopped by the user; the command and its child processes were killed. Do not restart it unless the user asks.'
    case 'abort':
      return 'Stopped when the user interrupted the turn; the command and its child processes were killed.'
    case 'close':
      return 'Stopped because the session ended.'
    case undefined:
      break
  }
  if (outcome.exitCode !== null) return `Ended by itself. Exit code: ${outcome.exitCode}`
  return `Ended by itself, killed by signal ${outcome.signal ?? 'unknown'}.`
}

function unknownId(commands: BackgroundCommands, sessionId: string, id: string): ToolResult {
  const known = commands.list(sessionId).map((each) => each.id)
  return failure(
    known.length === 0
      ? `There is no background command ${id}: this session has none. Start one with bash and "background": true.`
      : `There is no background command ${id}. This session has: ${known.join(', ')}.`,
  )
}

function listing(commands: BackgroundCommands, sessionId: string): ToolResult {
  const own = commands.list(sessionId)
  if (own.length === 0) return { content: 'This session has no background commands.' }
  const lines = own.map((each) => {
    const status = each.status()
    const state =
      status.state === 'running'
        ? 'running'
        : status.state === 'stopped'
          ? `stopped (${status.stoppedBy ?? 'unknown'})`
          : status.exitCode !== undefined
            ? `exited with code ${status.exitCode}`
            : `killed by signal ${status.signal ?? 'unknown'}`
    const unread = each.output.pending ? ', unread output' : ''
    if (each.output.pending) each.outputNoted = true
    if (!each.running) each.endNoted = true
    return `${each.id}: ${state}${unread}, started ${status.startedAt}: ${oneLine(each.command)}`
  })
  return { content: lines.join('\n') }
}

/** The new output of `command` and how it stands, as one tool result. */
function report(command: BackgroundCommand, maxChars: number): ToolResult {
  const read = command.output.take(maxChars)
  command.outputNoted = false
  const notes: string[] = []
  const log = command.output.log
  const where =
    log.file !== undefined
      ? ` Complete output${log.capped ? ' (first 64 MB)' : ''}: ${log.file} — search it with grep or read a range with read.`
      : log.error !== undefined
        ? ` The complete output could not be saved (${log.error}).`
        : ''
  if (read.dropped > 0) {
    notes.push(
      `${read.dropped} characters of older output were dropped before this read because too much was unread.${where}`,
    )
  }
  if (read.omitted > 0) {
    notes.push(`Output truncated: head and tail of the new output shown.${where}`)
  }
  if (log.capped && log.file !== undefined) {
    notes.push(
      `The saved output in ${log.file} stopped at its size limit; output after that exists only in bash_output results.`,
    )
  }
  notes.push(`${command.id}: ${describeState(command)}`)
  let failed = false
  if (!command.running) {
    failed =
      !command.endReported && command.stoppedBy === undefined && command.outcome?.exitCode !== 0
    command.endReported = true
    const reached = describeActivity(command.activity)
    if (reached !== undefined) notes.push(reached)
  }
  const body = read.text === '' ? '(no new output)' : read.text.replace(/\n+$/, '')
  return { content: `${body}\n\n[${notes.join('\n')}]`, ...(failed ? { isError: true } : {}) }
}

function describeEnd(command: BackgroundCommand): string {
  switch (command.stoppedBy) {
    case 'model':
      return 'was stopped by bash_stop'
    case 'user':
      return 'was stopped by the user (do not restart it unless the user asks)'
    case 'abort':
      return 'was stopped when the user interrupted the turn'
    case 'close':
      return 'was stopped because the session ended'
    case undefined:
      break
  }
  const outcome = command.outcome
  if (outcome?.exitCode !== null && outcome?.exitCode !== undefined) {
    return `ended by itself, exit code ${outcome.exitCode}`
  }
  return `ended by itself, killed by signal ${outcome?.signal ?? 'unknown'}`
}

/**
 * What the model of `sessionId` has not been told yet about its commands: which ended, and which
 * have output it has not read. Each is told once: an end until `bash_output` reported it, output
 * until it is read. Names ids and states only, never the output or the command text.
 */
export function backgroundNews(
  commands: BackgroundCommands,
  sessionId: string,
): string | undefined {
  const parts: string[] = []
  for (const each of commands.list(sessionId)) {
    const unread = each.output.pending
    if (!each.running && !each.endReported && !each.endNoted) {
      each.endNoted = true
      if (unread) each.outputNoted = true
      parts.push(`${each.id} ${describeEnd(each)}${unread ? ', with unread output' : ''}.`)
    } else if (unread && !each.outputNoted) {
      each.outputNoted = true
      parts.push(`${each.id} has new output.`)
    }
  }
  if (parts.length === 0) return undefined
  return `[Background commands: ${parts.join(' ')} Call bash_output with the id to read it.]`
}

function requireId(args: Record<string, unknown>): string {
  const id = optionalString(args, 'id')?.trim()
  if (id === undefined || id === '') throw new ToolInputError('"id" must be a non-empty string.')
  return id
}

/**
 * `bash_output` and `bash_stop`. Neither declares a permission request: they
 * only reach commands this session was already authorised to start, and start
 * nothing.
 */
export function backgroundTools(commands: BackgroundCommands, maxOutputChars: number): Tool[] {
  const output = defineTool<{ id?: string; waitMs: number }>({
    spec: {
      name: 'bash_output',
      description:
        'Returns what a background command (started by bash with `background: true`) has printed since the last call, and whether it is still running. Each call returns only new output. Set `wait_ms` to wait for new output or the end of the command instead of calling `sleep`. Without `id`, lists the background commands of this session.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The id bash returned, such as bg-1.' },
          wait_ms: {
            type: 'integer',
            description: `How long to wait for new output when there is none yet, in milliseconds. Default 0, maximum ${MAX_WAIT_MS}.`,
          },
        },
        additionalProperties: false,
      },
    },
    concurrent: () => true,
    parse(raw) {
      const args = asObject(raw)
      const id = optionalString(args, 'id')?.trim()
      const wait = optionalInteger(args, 'wait_ms')
      if (wait !== undefined && wait < 0) {
        throw new ToolInputError('"wait_ms" must not be negative.')
      }
      return {
        ...(id !== undefined && id !== '' ? { id } : {}),
        waitMs: Math.min(wait ?? 0, MAX_WAIT_MS),
      }
    },
    permissions: () => [],
    async execute(args, ctx) {
      if (args.id === undefined) return listing(commands, ctx.sessionId)
      const command = commands.get(ctx.sessionId, args.id)
      if (command === undefined) return unknownId(commands, ctx.sessionId, args.id)
      await command.waitForNews(args.waitMs, ctx.signal)
      return report(command, maxOutputChars)
    },
  })

  const stop = defineTool<{ id: string }>({
    spec: {
      name: 'bash_stop',
      description:
        'Stops a background command and everything it started, and returns its remaining output. Stop background commands you no longer need.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The id bash returned, such as bg-1.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
    parse: (raw) => ({ id: requireId(asObject(raw)) }),
    permissions: () => [],
    async execute(args, ctx) {
      const command = commands.get(ctx.sessionId, args.id)
      if (command === undefined) return unknownId(commands, ctx.sessionId, args.id)
      await commands.stop(command, 'model')
      return report(command, maxOutputChars)
    },
  })

  return [output, stop]
}
