import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, readFile, stat, type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { HOOK_EVENTS } from '../core/config.ts'
import { HarnessError, errorMessage } from '../core/errors.ts'
import { samePath } from '../core/paths.ts'
import { projectMessages } from '../core/projection.ts'
import type {
  HookEvent,
  Message,
  Session,
  SessionEvent,
  SessionEventBody,
  SessionMeta,
  SessionStore,
} from '../core/types.ts'
import { LOCK_SUFFIX, acquireWriterLock, type WriterLock } from './lock.ts'

export interface SessionStoreOptions {
  /** Directory holding one append-only JSONL file per session. */
  sessionsDir: string
  /** Receives problems `list` skips over, such as a file with an unreadable header. */
  onWarning?: (message: string) => void
  /** Clock used for ids and timestamps; for tests. */
  now?: () => Date
}

export const SESSION_FORMAT_VERSION = 1

const FORMAT = 'wanli-session'
const EXTENSION = '.jsonl'
const ID_PATTERN = /^[0-9A-Za-z][0-9A-Za-z_-]{0,127}$/
const NEWLINE = 0x0a
const MAX_HEADER_BYTES = 1024 * 1024
const MAX_ID_ATTEMPTS = 8

interface LoadedLog {
  meta: SessionMeta
  events: SessionEvent[]
  /** Bytes of the file that hold complete, valid lines. */
  size: number
  /** Bytes after `size` left behind by an interrupted write. */
  tornBytes: number
}

export function createJsonlSessionStore(options: SessionStoreOptions): SessionStore {
  const dir = resolve(options.sessionsDir)
  const now = options.now ?? (() => new Date())
  const pathOf = (id: string): string => join(dir, id + EXTENSION)

  async function load(id: string): Promise<LoadedLog> {
    if (!ID_PATTERN.test(id)) throw notFound(id)
    let data: Buffer
    try {
      data = await readFile(pathOf(id))
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') throw notFound(id)
      throw error
    }
    const log = parseLog(data, pathOf(id))
    if (log.meta.id !== id) {
      throw corrupt(pathOf(id), 1, `header names session "${log.meta.id}"`)
    }
    return log
  }

  /** Creates the file exclusively and writes the header plus any initial events durably. */
  async function createFile(
    input: { cwd: string; parentId?: string; kind?: 'subagent' },
    events: readonly SessionEvent[],
  ): Promise<LoadedLog> {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    for (let attempt = 0; ; attempt += 1) {
      const createdAt = now()
      const meta: SessionMeta = {
        id: newSessionId(createdAt),
        cwd: resolve(input.cwd),
        createdAt: createdAt.toISOString(),
        ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
      }
      const lines = [
        JSON.stringify({ format: FORMAT, version: SESSION_FORMAT_VERSION, meta }),
        ...events.map((event) => JSON.stringify(event)),
      ]
      const data = Buffer.from(lines.join('\n') + '\n', 'utf8')
      let handle
      try {
        handle = await open(pathOf(meta.id), 'wx', 0o600)
      } catch (error) {
        if (errnoCode(error) === 'EEXIST' && attempt + 1 < MAX_ID_ATTEMPTS) continue
        throw error
      }
      try {
        await handle.writeFile(data)
        await handle.sync()
      } finally {
        await handle.close()
      }
      await syncDirectory(dir)
      return { meta, events: [...events], size: data.length, tornBytes: 0 }
    }
  }

  return {
    async create(input) {
      return new JsonlSession(pathOf, await createFile(input, []), now)
    },

    async open(id) {
      return new JsonlSession(pathOf, await load(id), now)
    },

    async list(cwd) {
      let names: string[]
      try {
        names = await readdir(dir)
      } catch (error) {
        if (errnoCode(error) === 'ENOENT') return []
        throw error
      }
      const wanted = cwd === undefined ? undefined : resolve(cwd)
      const metas: SessionMeta[] = []
      for (const name of names) {
        if (!name.endsWith(EXTENSION)) continue
        const path = join(dir, name)
        let meta: SessionMeta
        try {
          meta = parseHeader(await readFirstLine(path), path)
          if (meta.id + EXTENSION !== name) throw corrupt(path, 1, `header names "${meta.id}"`)
        } catch (error) {
          if (errnoCode(error) === 'ENOENT') continue
          // One unreadable file must not hide every other session from the list.
          options.onWarning?.(`Skipped session file ${path}: ${errorMessage(error)}`)
          continue
        }
        if (wanted === undefined || samePath(meta.cwd, wanted)) metas.push(meta)
      }
      return metas.sort((a, b) => compareText(b.createdAt, a.createdAt) || compareText(b.id, a.id))
    },

    async fork(id, uptoSeq) {
      if (uptoSeq !== undefined && (!Number.isInteger(uptoSeq) || uptoSeq < 0)) {
        throw new HarnessError(
          'invalid_fork_point',
          `Fork point must be a non-negative integer seq, got ${String(uptoSeq)}.`,
        )
      }
      const source = await load(id)
      const cut = safeForkPoint(source.events, uptoSeq ?? Number.POSITIVE_INFINITY)
      const copied = source.events.filter((event) => event.seq <= cut)
      const log = await createFile({ cwd: source.meta.cwd, parentId: source.meta.id }, copied)
      return new JsonlSession(pathOf, log, now)
    },
  }
}

class JsonlSession implements Session {
  readonly meta: SessionMeta
  readonly #path: string
  readonly #now: () => Date
  readonly #events: SessionEvent[]
  #size: number
  #tornBytes: number
  #queue: Promise<unknown> = Promise.resolve()
  #lock: WriterLock | undefined
  #closing: Promise<void> | undefined

  constructor(pathOf: (id: string) => string, log: LoadedLog, now: () => Date) {
    this.meta = log.meta
    this.#path = pathOf(log.meta.id)
    this.#now = now
    this.#events = log.events
    this.#size = log.size
    this.#tornBytes = log.tornBytes
  }

  append(body: SessionEventBody): Promise<SessionEvent> {
    return this.#enqueue(() => this.#write(body))
  }

  claim(): Promise<void> {
    return this.#enqueue(() => this.#claim())
  }

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    if (this.#closing !== undefined) {
      return Promise.reject(
        new HarnessError(
          'session_closed',
          `Session "${this.meta.id}" was closed; open it again to append.`,
        ),
      )
    }
    const result = this.#queue.then(work)
    // The caller receives the rejection through `result`; the queue itself must survive it.
    this.#queue = result.catch(() => undefined)
    return result
  }

  events(): readonly SessionEvent[] {
    return this.#events
  }

  messages(): Message[] {
    return projectMessages(this.#events)
  }

  close(): Promise<void> {
    // Appends made before the close still finish; the lock goes after the last of them.
    this.#closing ??= this.#queue.then(() => this.#release())
    return this.#closing
  }

  async #release(): Promise<void> {
    const lock = this.#lock
    this.#lock = undefined
    await lock?.release()
  }

  async #takeLock(): Promise<void> {
    if (this.#lock === undefined) {
      this.#lock = await acquireWriterLock(
        this.#path + LOCK_SUFFIX,
        `session "${this.meta.id}"`,
        this.#now,
      )
    } else {
      await this.#lock.verify()
    }
  }

  async #conflict(): Promise<HarnessError> {
    // This view of the log is out of date for good; a reopened session must be able to take the lock.
    await this.#release()
    return new HarnessError(
      'session_conflict',
      `Session file ${this.#path} was changed by another writer; reopen the session.`,
    )
  }

  async #claim(): Promise<void> {
    await this.#takeLock()
    const { size } = await stat(this.#path)
    if (size !== this.#size && size !== this.#size + this.#tornBytes) throw await this.#conflict()
  }

  async #write(body: SessionEventBody): Promise<SessionEvent> {
    await this.#takeLock()
    const seq = (this.#events.at(-1)?.seq ?? 0) + 1
    const line = JSON.stringify({ ...body, seq, ts: this.#now().toISOString() })
    const data = Buffer.from(line + '\n', 'utf8')

    // Windows refuses to truncate through an append-only handle (EPERM), so the
    // file is opened for writing there and the line is placed at its end by offset.
    const appendOnly = process.platform !== 'win32'
    const handle = await open(this.#path, appendOnly ? 'a' : 'r+')
    try {
      const { size } = await handle.stat()
      if (this.#tornBytes > 0 && size === this.#size + this.#tornBytes) {
        await handle.truncate(this.#size)
      } else if (size !== this.#size) {
        throw await this.#conflict()
      }
      this.#tornBytes = 0
      try {
        if (appendOnly) await handle.appendFile(data)
        else await writeAt(handle, data, this.#size)
        await handle.sync()
      } catch (error) {
        // Best effort: if removing the partial line fails too, the size check
        // above rejects the next append instead of gluing a line onto it.
        await handle.truncate(this.#size).catch(() => undefined)
        throw error
      }
    } finally {
      await handle.close()
    }

    // Parsed back from the written text so memory always equals what a reopen yields.
    const event = JSON.parse(line) as SessionEvent
    this.#size += data.length
    this.#events.push(event)
    return event
  }
}

/**
 * Largest cut `<= uptoSeq` that does not end between an assistant tool call
 * and the tool messages answering it.
 */
export function safeForkPoint(events: readonly SessionEvent[], uptoSeq: number): number {
  let cut = Math.min(uptoSeq, events.at(-1)?.seq ?? 0)
  const pending = new Set<string>()
  let pendingStart = 0
  for (const event of events) {
    if (event.seq > cut) break
    if (event.type !== 'message') continue
    const message = event.message
    if (message.role === 'tool') {
      pending.delete(message.toolCallId)
    } else {
      pending.clear()
      if (message.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0) {
        for (const call of message.toolCalls ?? []) pending.add(call.id)
        pendingStart = event.seq
      }
    }
  }
  if (pending.size > 0) cut = pendingStart - 1
  return cut
}

function parseLog(data: Buffer, path: string): LoadedLog {
  const size = data.lastIndexOf(NEWLINE) + 1
  const lines = data.subarray(0, size).toString('utf8').split('\n')
  lines.pop()
  const header = lines[0]
  if (header === undefined) throw corrupt(path, 1, 'the header line is missing or incomplete')
  const meta = parseHeader(header, path)

  const events: SessionEvent[] = []
  for (let index = 1; index < lines.length; index += 1) {
    const lineNumber = index + 1
    let value: unknown
    try {
      value = JSON.parse(lines[index] ?? '')
    } catch (error) {
      throw corrupt(path, lineNumber, `invalid JSON (${errorMessage(error)})`)
    }
    const problem = eventProblem(value, index)
    if (problem !== undefined) throw corrupt(path, lineNumber, problem)
    events.push(value as SessionEvent)
  }
  // Every write ends with a newline, so bytes after the last one are a crashed append.
  return { meta, events, size, tornBytes: data.length - size }
}

function parseHeader(line: string, path: string): SessionMeta {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch (error) {
    throw corrupt(path, 1, `invalid JSON in header (${errorMessage(error)})`)
  }
  if (!isRecord(value) || value.format !== FORMAT) {
    throw corrupt(path, 1, 'not a wanli session header')
  }
  if (value.version !== SESSION_FORMAT_VERSION) {
    throw new HarnessError(
      'session_version',
      `Session file ${path} has format version ${JSON.stringify(value.version)}; this build reads version ${SESSION_FORMAT_VERSION}.`,
    )
  }
  const meta = value.meta
  if (
    !isRecord(meta) ||
    typeof meta.id !== 'string' ||
    typeof meta.cwd !== 'string' ||
    typeof meta.createdAt !== 'string' ||
    (meta.parentId !== undefined && typeof meta.parentId !== 'string') ||
    (meta.kind !== undefined && meta.kind !== 'subagent')
  ) {
    throw corrupt(path, 1, 'header has no valid session meta')
  }
  return {
    id: meta.id,
    cwd: meta.cwd,
    createdAt: meta.createdAt,
    ...(meta.parentId !== undefined ? { parentId: meta.parentId } : {}),
    ...(meta.kind !== undefined ? { kind: meta.kind } : {}),
  }
}

function eventProblem(value: unknown, expectedSeq: number): string | undefined {
  if (!isRecord(value)) return 'event is not a JSON object'
  if (value.seq !== expectedSeq) {
    return `expected seq ${expectedSeq}, found ${JSON.stringify(value.seq)}`
  }
  if (typeof value.ts !== 'string') return 'event has no "ts"'
  switch (value.type) {
    case 'message':
      return messageProblem(value.message)
    case 'usage':
      if (!isRecord(value.usage) || typeof value.model !== 'string') return 'malformed usage event'
      return undefined
    case 'permission':
      if (!isRecord(value.request) || !isRecord(value.verdict)) return 'malformed permission event'
      return undefined
    case 'compaction':
      if (typeof value.summary !== 'string' || !Number.isInteger(value.firstKeptSeq)) {
        return 'malformed compaction event'
      }
      return undefined
    case 'compaction_part':
      if (typeof value.summary !== 'string' || !Number.isInteger(value.throughSeq)) {
        return 'malformed compaction_part event'
      }
      return undefined
    case 'tools':
      if (
        !Array.isArray(value.added) ||
        !value.added.every(
          (spec) =>
            isRecord(spec) &&
            typeof spec.name === 'string' &&
            typeof spec.description === 'string' &&
            isRecord(spec.parameters),
        ) ||
        !Array.isArray(value.removed) ||
        !value.removed.every((name) => typeof name === 'string')
      ) {
        return 'malformed tools event'
      }
      return undefined
    case 'checkpoint':
      if (typeof value.id !== 'string') return 'malformed checkpoint event'
      return undefined
    case 'restore':
      if (
        !Number.isInteger(value.checkpointSeq) ||
        !Array.isArray(value.files) ||
        !value.files.every((file) => typeof file === 'string')
      ) {
        return 'malformed restore event'
      }
      return undefined
    case 'hook':
      if (
        !isRecord(value.run) ||
        !HOOK_EVENTS.includes(value.run.event as HookEvent) ||
        typeof value.run.command !== 'string' ||
        typeof value.run.durationMs !== 'number' ||
        !['ok', 'deny', 'failed'].includes(value.run.outcome as string) ||
        (value.run.tool !== undefined && typeof value.run.tool !== 'string') ||
        (value.run.exitCode !== undefined && typeof value.run.exitCode !== 'number') ||
        (value.run.reason !== undefined && typeof value.run.reason !== 'string') ||
        (value.run.feedback !== undefined && typeof value.run.feedback !== 'string') ||
        (value.toolCallId !== undefined && typeof value.toolCallId !== 'string')
      ) {
        return 'malformed hook event'
      }
      return undefined
    case 'diagnostics':
      if (
        !isRecord(value.run) ||
        typeof value.run.server !== 'string' ||
        typeof value.run.file !== 'string' ||
        !['ok', 'timeout', 'unavailable'].includes(value.run.outcome as string) ||
        typeof value.run.durationMs !== 'number' ||
        typeof value.run.errors !== 'number' ||
        typeof value.run.warnings !== 'number' ||
        !Array.isArray(value.run.shown) ||
        !value.run.shown.every(
          (entry) =>
            isRecord(entry) &&
            (entry.severity === 'error' || entry.severity === 'warning') &&
            typeof entry.line === 'number' &&
            typeof entry.column === 'number' &&
            typeof entry.message === 'string' &&
            (entry.code === undefined || typeof entry.code === 'string'),
        ) ||
        (value.run.reason !== undefined && typeof value.run.reason !== 'string') ||
        (value.run.feedback !== undefined && typeof value.run.feedback !== 'string') ||
        typeof value.toolCallId !== 'string'
      ) {
        return 'malformed diagnostics event'
      }
      return undefined
    default:
      // Guessing what an unknown event means could change what the model sees, so it is refused.
      return `unknown event type ${JSON.stringify(value.type)} (written by a newer wanli version?)`
  }
}

function messageProblem(message: unknown): string | undefined {
  if (!isRecord(message) || typeof message.content !== 'string') return 'malformed message event'
  switch (message.role) {
    case 'system':
    case 'user':
      return undefined
    case 'assistant':
      if (message.toolCalls === undefined) return undefined
      if (!Array.isArray(message.toolCalls) || !message.toolCalls.every(isToolCall)) {
        return 'assistant message has malformed "toolCalls"'
      }
      return undefined
    case 'tool':
      if (typeof message.toolCallId !== 'string' || typeof message.name !== 'string') {
        return 'tool message has no "toolCallId" or "name"'
      }
      return undefined
    default:
      return `unknown message role ${JSON.stringify(message.role)}`
  }
}

async function readFirstLine(path: string): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const chunks: Buffer[] = []
    let total = 0
    while (total < MAX_HEADER_BYTES) {
      const chunk = Buffer.alloc(4096)
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, total)
      if (bytesRead === 0) break
      const end = chunk.subarray(0, bytesRead).indexOf(NEWLINE)
      if (end !== -1) {
        chunks.push(chunk.subarray(0, end))
        return Buffer.concat(chunks).toString('utf8')
      }
      chunks.push(chunk.subarray(0, bytesRead))
      total += bytesRead
    }
    throw corrupt(path, 1, 'the header line is missing or incomplete')
  } finally {
    await handle.close()
  }
}

async function writeAt(handle: FileHandle, data: Buffer, position: number): Promise<void> {
  for (let done = 0; done < data.length;) {
    const { bytesWritten } = await handle.write(data, done, data.length - done, position + done)
    done += bytesWritten
  }
}

/** Makes a newly created file name survive a crash; Windows cannot fsync a directory. */
async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(dir, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

function newSessionId(at: Date): string {
  const stamp = at.toISOString().replace(/[-:.]/g, '')
  return `${stamp}-${randomBytes(4).toString('hex')}`
}

function notFound(id: string): HarnessError {
  return new HarnessError('session_not_found', `Session "${id}" does not exist.`)
}

function corrupt(path: string, line: number, detail: string): HarnessError {
  return new HarnessError(
    'session_corrupt',
    `Session file ${path} is corrupt at line ${line}: ${detail}.`,
  )
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function errnoCode(error: unknown): string | undefined {
  if (error instanceof HarnessError || !isRecord(error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

function isToolCall(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.arguments === 'string'
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
