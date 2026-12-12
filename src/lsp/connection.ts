import { pathToFileURL } from 'node:url'
import type { Diagnostic } from '../core/types.ts'
import { FrameReader, frame } from './framing.ts'
import { oneLine, readDiagnostics } from './format.ts'
import { stop, type Running } from './process.ts'

/** Files kept open in one server; the one touched longest ago is closed first. */
export const MAX_OPEN_FILES = 100
/** How long a server must stay quiet about a file before what it published last counts as its answer. */
export const SETTLE_MS = 200
const MAX_WORKING = 100
const STDERR_TAIL_CHARS = 2000
const STDERR_SHOWN_CHARS = 300
const OUTPUT_END_WAIT_MS = 200
const RETRY_PULL_MS = 100
/** `ServerCancelled` and `ContentModified`: the server asks for the request again. */
const RETRY_CODES = [-32802, -32801]

const LANGUAGE_IDS: Record<string, string> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescriptreact',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascriptreact',
  '.py': 'python',
  '.pyi': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hh': 'cpp',
  '.hpp': 'cpp',
  '.hxx': 'cpp',
  '.md': 'markdown',
  '.yml': 'yaml',
  '.sh': 'shellscript',
  '.rb': 'ruby',
  '.cs': 'csharp',
  '.kt': 'kotlin',
}

/** The language identifier sent with a file: the well-known one, else the extension without its dot. */
export function languageId(extension: string): string {
  return LANGUAGE_IDS[extension] ?? extension.slice(1)
}

export class RpcError extends Error {
  readonly code: number | undefined
  constructor(message: string, code?: number) {
    super(message)
    this.name = 'RpcError'
    this.code = code
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface OpenFile {
  uri: string
  version: number
  text: string
  /** What the server published last for the text it has now. */
  pushed?: Diagnostic[]
  /** What the server answered last when asked. */
  pulled?: Diagnostic[]
  /** Counts what the server published for the file. */
  published: number
}

export interface ConnectionOptions {
  running: Running
  projectRoot: string
  /** The process the server may watch to end itself when it is gone, or `null` where it cannot see ours. */
  processId: number | null
  settings: Record<string, unknown> | undefined
  graces: { stdinMs: number; termMs: number }
  redact: (text: string) => string
  /** Called once, when the server can no longer be spoken to. */
  onClose: (reason: string) => void
}

/** One running language server: requests, the files open in it and what it said about them. */
export class Connection {
  readonly #options: ConnectionOptions
  readonly #pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  /** By absolute path, least recently touched first. */
  readonly #files = new Map<string, OpenFile>()
  readonly #byUri = new Map<string, OpenFile>()
  readonly #waiting = new Set<() => void>()
  #nextId = 1
  #closed: string | undefined
  #stderr = ''
  #stopping: Promise<void> | undefined
  #pull = false
  /** Work the server said it began and has not ended: indexing, a build. Its answers before that are not final. */
  readonly #working = new Set<string | number>()

  constructor(options: ConnectionOptions) {
    this.#options = options
    const { running } = options
    // A dead server makes writes fail; the exit reports it.
    running.stdin?.on('error', () => undefined)
    running.stderr?.on('error', () => undefined)
    running.stdout?.on('error', () => undefined)
    running.stderr?.setEncoding('utf8')
    running.stderr?.on('data', (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-STDERR_TAIL_CHARS)
    })
    const reader = new FrameReader(
      (message) => this.#receive(message),
      (reason) => this.fail(reason),
    )
    running.stdout?.on('data', (chunk: Buffer) => {
      if (this.#closed === undefined) reader.push(chunk)
    })
    // The exit event usually follows at once and says more.
    running.stdout?.on('end', () => {
      setTimeout(() => this.fail('the server closed its output'), OUTPUT_END_WAIT_MS).unref()
    })
  }

  get closed(): string | undefined {
    return this.#closed
  }

  /** The end of what the server wrote to stderr, on one line, with secrets blanked out. */
  stderrTail(): string {
    const text = this.#options.redact(this.#stderr)
    return oneLine(text.slice(-STDERR_SHOWN_CHARS * 2), STDERR_SHOWN_CHARS)
  }

  /** Says hello. Rejects when the server does not answer in time or answers with an error. */
  async initialize(input: {
    client: { name: string; version: string }
    initializationOptions: Record<string, unknown> | undefined
    timeoutMs: number
  }): Promise<void> {
    const root = pathToFileURL(this.#options.projectRoot).href
    const result = await this.request(
      'initialize',
      {
        processId: this.#options.processId,
        clientInfo: input.client,
        rootUri: root,
        rootPath: this.#options.projectRoot,
        workspaceFolders: [{ uri: root, name: 'project' }],
        ...(input.initializationOptions !== undefined
          ? { initializationOptions: input.initializationOptions }
          : {}),
        capabilities: {
          general: { positionEncodings: ['utf-16'] },
          textDocument: {
            synchronization: { dynamicRegistration: false, didSave: true },
            publishDiagnostics: { relatedInformation: false, versionSupport: true },
            diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
          },
          workspace: { configuration: true, workspaceFolders: true },
          window: { workDoneProgress: true },
        },
      },
      input.timeoutMs,
    )
    const capabilities =
      isObject(result) && isObject(result.capabilities) ? result.capabilities : {}
    const provider = capabilities.diagnosticProvider
    this.#pull = provider === true || isObject(provider)
    this.notify('initialized', {})
    if (this.#options.settings !== undefined) {
      this.notify('workspace/didChangeConfiguration', { settings: this.#options.settings })
    }
  }

  request(
    method: string,
    params: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      if (this.#closed !== undefined) return reject(new RpcError(this.#closed))
      if (signal?.aborted === true) return reject(new RpcError('interrupted'))
      const id = this.#nextId++
      const done = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.#pending.delete(id)
      }
      const giveUp = (why: string): void => {
        done()
        this.notify('$/cancelRequest', { id })
        reject(new RpcError(why))
      }
      const timer = setTimeout(() => giveUp(`no answer within ${timeoutMs} ms`), timeoutMs)
      const onAbort = (): void => giveUp('interrupted')
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#pending.set(id, {
        resolve: (value) => {
          done()
          resolve(value)
        },
        reject: (error) => {
          done()
          reject(error)
        },
      })
      this.#write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    this.#write({ jsonrpc: '2.0', method, params })
  }

  /** True when the file is open in the server. */
  has(path: string): boolean {
    return this.#files.has(path)
  }

  /** The paths open in the server. */
  openPaths(): string[] {
    return [...this.#files.keys()]
  }

  /** Opens the file in the server, or tells it the new text. Returns false when the server already has this text. */
  sync(path: string, extension: string, text: string): boolean {
    const open = this.#files.get(path)
    if (open !== undefined) {
      // Moves it to the recently touched end.
      this.#files.delete(path)
      this.#files.set(path, open)
      if (open.text === text) return false
      open.version += 1
      open.text = text
      this.notify('textDocument/didChange', {
        textDocument: { uri: open.uri, version: open.version },
        contentChanges: [{ text }],
      })
      delete open.pushed
      this.#saved(open)
      return true
    }
    for (const oldest of this.#files.keys()) {
      if (this.#files.size < MAX_OPEN_FILES) break
      this.forget(oldest)
    }
    const file: OpenFile = { uri: pathToFileURL(path).href, version: 1, text, published: 0 }
    this.#files.set(path, file)
    this.#byUri.set(file.uri, file)
    this.notify('textDocument/didOpen', {
      textDocument: { uri: file.uri, languageId: languageId(extension), version: 1, text },
    })
    this.#saved(file)
    return true
  }

  /** The text given is always what is on disk: servers that check by building (cargo check) start on this. */
  #saved(file: OpenFile): void {
    this.notify('textDocument/didSave', { textDocument: { uri: file.uri } })
  }

  /** Closes the file in the server. */
  forget(path: string): void {
    const open = this.#files.get(path)
    if (open === undefined) return
    this.#files.delete(path)
    this.#byUri.delete(open.uri)
    this.notify('textDocument/didClose', { textDocument: { uri: open.uri } })
  }

  /**
   * What the server says about an open file whose text it was just given (`changed`) or already
   * had. `undefined` when it did not say in time. Rejects when the server went away or `signal` aborted.
   */
  async diagnostics(
    path: string,
    changed: boolean,
    deadline: number,
    signal: AbortSignal,
  ): Promise<Diagnostic[] | undefined> {
    const file = this.#files.get(path)
    if (file === undefined) return undefined
    // After a change only what is published from now on counts. `sync` wrote the change before
    // this runs, and nothing is read from the server in between.
    const before = file.published
    for (;;) {
      // Neither an answer nor silence means "no problems" while the server is still loading or building.
      while (this.#working.size > 0) {
        if (!(await this.#wait(deadline - Date.now(), signal))) return undefined
      }
      if (this.#pull) {
        // What it answers may not be all: a build started by the save publishes later.
        if ((await this.#pullDiagnostics(file, deadline, signal)) === undefined) return undefined
      } else if (changed || file.pushed === undefined) {
        while (file.published === before) {
          if (!(await this.#wait(deadline - Date.now(), signal))) return undefined
        }
      }
      const seen = file.published
      // Quiet for a while: a first answer is often followed by a fuller one, or by work beginning.
      while (deadline > Date.now()) {
        if (!(await this.#wait(Math.min(SETTLE_MS, deadline - Date.now()), signal))) break
      }
      if (this.#working.size > 0) continue
      if (this.#pull && file.published !== seen && deadline > Date.now()) continue
      break
    }
    // The same problem may come both ways.
    const seen = new Set<string>()
    return [...(file.pulled ?? []), ...(file.pushed ?? [])].filter((entry) => {
      const key = JSON.stringify([
        entry.severity,
        entry.line,
        entry.column,
        entry.code,
        entry.message,
      ])
      return !seen.has(key) && seen.add(key) !== undefined
    })
  }

  async #pullDiagnostics(
    file: OpenFile,
    deadline: number,
    signal: AbortSignal,
  ): Promise<Diagnostic[] | undefined> {
    for (;;) {
      const left = deadline - Date.now()
      if (left <= 0) return undefined
      let result: unknown
      try {
        result = await this.request(
          'textDocument/diagnostic',
          { textDocument: { uri: file.uri } },
          left,
          signal,
        )
      } catch (error) {
        if (this.#closed !== undefined || signal.aborted) throw error
        if (error instanceof RpcError && RETRY_CODES.includes(error.code ?? 0)) {
          await this.#wait(Math.min(RETRY_PULL_MS, deadline - Date.now()), signal)
          continue
        }
        if (error instanceof RpcError && error.code === undefined) return undefined
        throw error
      }
      if (isObject(result) && result.kind === 'unchanged' && file.pulled !== undefined) {
        return file.pulled
      }
      if (!isObject(result) || !Array.isArray(result.items)) {
        throw new RpcError('the server answered a diagnostics request with something else')
      }
      file.pulled = readDiagnostics(result.items)
      return file.pulled
    }
  }

  /** Resolves true when the server published something, false when `ms` passed. Rejects when the server is gone or `signal` aborted. */
  #wait(ms: number, signal: AbortSignal): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      if (this.#closed !== undefined) return reject(new RpcError(this.#closed))
      if (signal.aborted) return reject(new RpcError('interrupted'))
      if (ms <= 0) return resolve(false)
      const done = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        this.#waiting.delete(wake)
      }
      const wake = (): void => {
        done()
        if (this.#closed !== undefined) reject(new RpcError(this.#closed))
        else resolve(true)
      }
      const onAbort = (): void => {
        done()
        reject(new RpcError('interrupted'))
      }
      const timer = setTimeout(() => {
        done()
        resolve(false)
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
      this.#waiting.add(wake)
    })
  }

  /** Marks the server unreachable, tells the owner once, and makes sure the process goes away. */
  fail(reason: string): void {
    if (this.#closed !== undefined) return
    this.#closed = reason
    for (const pending of [...this.#pending.values()]) pending.reject(new RpcError(reason))
    for (const wake of [...this.#waiting]) wake()
    this.#options.onClose(reason)
    void this.close()
  }

  /** Ends the server process. Safe to call twice. */
  close(): Promise<void> {
    this.fail('the connection was closed')
    this.#stopping ??= stop(this.#options.running, this.#options.graces)
    return this.#stopping
  }

  /** Asks the server to shut down the way the protocol wants, then ends the process. */
  async shutdown(timeoutMs: number): Promise<void> {
    if (this.#closed === undefined) {
      try {
        await this.request('shutdown', null, timeoutMs)
        this.notify('exit', null)
      } catch {
        // It is stopped below whatever it answered.
      }
    }
    await this.close()
  }

  #write(message: unknown): void {
    const stdin = this.#options.running.stdin
    if (this.#closed !== undefined) return
    if (stdin === null || !stdin.writable) return this.fail('the server closed its input')
    stdin.write(frame(message), (error) => {
      if (error !== null && error !== undefined) this.fail('the server closed its input')
    })
  }

  #receive(message: unknown): void {
    if (!isObject(message)) return
    const { id, method } = message
    if (typeof method === 'string') {
      if (id === undefined || id === null) return this.#notified(method, message.params)
      if (typeof id !== 'string' && typeof id !== 'number') return
      const answer = this.#asked(method, message.params)
      this.#write({ jsonrpc: '2.0', id, ...answer })
      return
    }
    if (typeof id !== 'number') return
    const pending = this.#pending.get(id)
    if (pending === undefined) return
    if (isObject(message.error)) {
      const text = typeof message.error.message === 'string' ? message.error.message : 'error'
      const code = typeof message.error.code === 'number' ? message.error.code : -32603
      pending.reject(new RpcError(oneLine(this.#options.redact(text), 300), code))
    } else {
      pending.resolve(message.result)
    }
  }

  #notified(method: string, params: unknown): void {
    if (method === '$/progress') return this.#progress(params)
    if (method !== 'textDocument/publishDiagnostics') return
    if (!isObject(params) || typeof params.uri !== 'string') return
    // Only files this client opened are listened for: a server cannot bring up another path.
    const file = this.#byUri.get(params.uri)
    if (file === undefined) return
    // About an older text than the one the server has now.
    if (typeof params.version === 'number' && params.version < file.version) return
    file.pushed = readDiagnostics(params.diagnostics)
    file.published += 1
    for (const wake of [...this.#waiting]) wake()
  }

  #progress(params: unknown): void {
    if (!isObject(params) || !isObject(params.value)) return
    const { token } = params
    if (typeof token !== 'string' && typeof token !== 'number') return
    const { kind } = params.value
    if (kind === 'begin' && this.#working.size < MAX_WORKING) this.#working.add(token)
    else if (kind === 'end') this.#working.delete(token)
    else return
    for (const wake of [...this.#waiting]) wake()
  }

  /** The answer to a request of the server: little is offered, and nothing that changes a file. */
  #asked(method: string, params: unknown): { result: unknown } | { error: unknown } {
    switch (method) {
      case 'workspace/configuration': {
        const items = isObject(params) && Array.isArray(params.items) ? params.items : []
        return { result: items.map((item) => this.#setting(item)) }
      }
      case 'workspace/workspaceFolders':
        return {
          result: [{ uri: pathToFileURL(this.#options.projectRoot).href, name: 'project' }],
        }
      case 'client/registerCapability':
      case 'client/unregisterCapability':
      case 'window/workDoneProgress/create':
      case 'window/showMessageRequest':
        return { result: null }
      case 'workspace/applyEdit':
        return { result: { applied: false, failureReason: 'This client does not apply edits.' } }
      default:
        return { error: { code: -32601, message: `Method not found: ${oneLine(method, 100)}` } }
    }
  }

  #setting(item: unknown): unknown {
    const settings = this.#options.settings
    if (settings === undefined) return null
    const section = isObject(item) && typeof item.section === 'string' ? item.section : ''
    if (section === '') return settings
    let value: unknown = settings
    for (const part of section.split('.')) {
      if (!isObject(value) || !Object.hasOwn(value, part)) return null
      value = value[part]
    }
    return value
  }
}
