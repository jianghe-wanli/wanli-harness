import { readFile } from 'node:fs/promises'
import { basename, extname, relative, resolve, sep } from 'node:path'
import type { LspConfig, LspServerConfig, McpSandboxConfig } from '../core/config.ts'
import { errorMessage } from '../core/errors.ts'
import { isPathUnder, realpathExisting, samePath } from '../core/paths.ts'
import type { DiagnosticsRun, LspServerStatus, Tool, ToolContext } from '../core/types.ts'
import { Connection } from './connection.ts'
import { notAvailable, oneLine, report } from './format.ts'
import { adopt, spawnLocal, type Running, type ServerLaunch } from './process.ts'

export type { ServerLaunch, ServerProcess } from './process.ts'

export interface LspOptions {
  config: LspConfig
  /** Environment the servers inherit and `${NAME}` references are read from. */
  env: Record<string, string | undefined>
  /** Variables never handed to a server, such as the model API key. */
  hiddenEnv: string[]
  /** The workspace the servers are told about and run in. Only files inside it are shown to them. */
  projectRoot: string
  /** Name and version the client reports to servers. */
  client: { name: string; version: string }
  /**
   * Starts a server confined to what its `sandbox` settings allow, or says why that cannot be
   * done. Without it only servers marked `sandbox.enabled: false` are started.
   */
  launch?: (start: ServerStart) => Promise<ServerLaunch>
  /** How long a server gets to exit after SIGTERM before it is killed. Defaults to 2000. */
  killGraceMs?: number
  /**
   * Wait after the first failed start before the next may begin; it doubles with each failure
   * up to 60 times this. Defaults to 1000.
   */
  restartDelayMs?: number
}

/** A language server about to be started. */
export interface ServerStart {
  name: string
  command: string
  args: string[]
  /** The complete environment of the server process. */
  env: Record<string, string>
  cwd: string
  sandbox: McpSandboxConfig
  kind: 'lsp'
}

export interface Lsp {
  /**
   * `read`, `write` and `edit` come back wrapped; any other tool as it is. After a `write` or
   * `edit` that worked, the servers for the file are asked about it and what they say is
   * returned as `ToolResult.diagnostics`. A `read` only makes sure the servers are starting.
   */
  wrapTool(tool: Tool): Tool
  /** One entry per configured server, in configuration order. */
  status(): LspServerStatus[]
  /**
   * Stops every server (only the one called `server`, when given) and starts again those that
   * were running or had failed. Resolves with the status afterwards; never rejects because a
   * server failed.
   */
  restart(server?: string): Promise<LspServerStatus[]>
  /** `listener` runs after the state of a server changed. Returns a function that removes it. */
  onChange(listener: () => void): () => void
  /** Stops every server process. Safe to call twice. */
  close(): Promise<void>
}

/** Larger files are not sent to a server. */
const MAX_FILE_BYTES = 1024 * 1024
const STDIN_GRACE_MS = 300
const SHUTDOWN_WAIT_MS = 1000
const DEFAULT_KILL_GRACE_MS = 2000
const DEFAULT_RESTART_DELAY_MS = 1000
const MAX_RESTART_DELAY_FACTOR = 60
const MAX_REASON_CHARS = 500
const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g
const MIN_SECRET_CHARS = 8
const WATCHED = ['read', 'write', 'edit']

/** Reasons the model is given. Fixed words: what a server printed is for the user only. */
const NOT_RUNNING = 'the server is not running'
const STILL_STARTING = 'the server is still starting'
const INTERRUPTED = 'the wait was interrupted'

class Server {
  readonly name: string
  readonly #config: LspServerConfig
  readonly #options: LspOptions
  readonly #changed: () => void
  #state: LspServerStatus['state']
  #error: string | undefined
  #connection: Connection | undefined
  #starting: Promise<Connection> | undefined
  /** The server of a start still under way, so that stopping need not wait for its answer. */
  #opening: Connection | undefined
  /** Every server process not yet known to be gone, so that closing waits for all of them. */
  readonly #live = new Set<Connection>()
  /** Checks take their turn: a server is told about one change at a time. */
  #turn: Promise<unknown> = Promise.resolve()
  #failures = 0
  #retryAt = 0
  #closed = false
  /** Counts starts, so that one overtaken by a restart knows. */
  #generation = 0

  constructor(name: string, config: LspServerConfig, options: LspOptions, changed: () => void) {
    this.name = name
    this.#config = config
    this.#options = options
    this.#changed = changed
    this.#state = config.enabled ? 'idle' : 'disabled'
  }

  handles(path: string): boolean {
    // By ending, not by `extname`: a server may be given `.d.ts`.
    const name = basename(path).toLowerCase()
    return this.#config.enabled && this.#config.extensions.some((ending) => name.endsWith(ending))
  }

  status(): LspServerStatus {
    return {
      name: this.name,
      state: this.#state,
      extensions: [...this.#config.extensions],
      ...(this.#state === 'failed' && this.#error !== undefined ? { error: this.#error } : {}),
      sandbox: this.#config.sandbox.enabled ? 'sandboxed' : 'unconfined',
    }
  }

  /** Makes sure the server is starting and, once it runs, has the file open. Never waits, never rejects. */
  touch(path: string): void {
    void this.#ready()
      .then((connection) =>
        this.#inTurn(async () => {
          if (connection.closed !== undefined || connection.has(path)) return
          const text = await readText(path)
          if (text !== undefined) connection.sync(path, extname(path).toLowerCase(), text)
        }),
      )
      .catch(() => undefined)
  }

  /** Asks the server about `path` as it is on disk now. Never rejects. */
  async check(path: string, signal: AbortSignal): Promise<DiagnosticsRun> {
    const startedAt = Date.now()
    const deadline = startedAt + this.#config.diagnosticsTimeoutMs
    const shownPath = relative(this.#options.projectRoot, path).split(sep).join('/')
    const without = (outcome: 'timeout' | 'unavailable', reason: string): DiagnosticsRun => ({
      server: this.name,
      file: path,
      outcome,
      reason,
      durationMs: Date.now() - startedAt,
      errors: 0,
      warnings: 0,
      shown: [],
      feedback: notAvailable(this.name, shownPath, reason),
    })

    let connection: Connection
    try {
      const found = await within(this.#ready(), deadline, signal)
      if (found === 'aborted') return without('unavailable', INTERRUPTED)
      if (found === 'late') return without('unavailable', STILL_STARTING)
      connection = found
    } catch {
      return without('unavailable', NOT_RUNNING)
    }

    return this.#inTurn(async () => {
      try {
        if (connection.closed !== undefined) return without('unavailable', NOT_RUNNING)
        const text = await readText(path)
        if (text === undefined) {
          connection.forget(path)
          return without('unavailable', 'the file is too large or cannot be read as text')
        }
        await this.#refresh(connection, path)
        const changed = connection.sync(path, extname(path).toLowerCase(), text)
        const found = await connection.diagnostics(path, changed, deadline, signal)
        if (found === undefined) {
          return without(
            'timeout',
            `no answer within ${this.#config.diagnosticsTimeoutMs} ms; it may still be reading the project`,
          )
        }
        this.#failures = 0
        return {
          server: this.name,
          file: path,
          outcome: 'ok',
          durationMs: Date.now() - startedAt,
          ...report({
            server: this.name,
            shownPath,
            diagnostics: found,
            severity: this.#config.severity,
          }),
        }
      } catch {
        if (signal.aborted) return without('unavailable', INTERRUPTED)
        return without('unavailable', NOT_RUNNING)
      }
    })
  }

  /** Tells the server what bash or the user did to the other files it has open. */
  async #refresh(connection: Connection, except: string): Promise<void> {
    for (const path of connection.openPaths()) {
      if (path === except) continue
      const text = await readText(path)
      if (text === undefined) connection.forget(path)
      else connection.sync(path, extname(path).toLowerCase(), text)
    }
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#turn.then(work, work)
    this.#turn = result.catch(() => undefined)
    return result
  }

  /** The running server, started when need be. Rejects when it cannot be started, or not yet again. */
  #ready(): Promise<Connection> {
    if (this.#closed || this.#state === 'disabled') return Promise.reject(new Error(NOT_RUNNING))
    if (this.#connection !== undefined && this.#connection.closed === undefined) {
      return Promise.resolve(this.#connection)
    }
    if (this.#starting !== undefined) return this.#starting
    if (Date.now() < this.#retryAt) return Promise.reject(new Error(NOT_RUNNING))
    return this.#start()
  }

  #start(): Promise<Connection> {
    const generation = ++this.#generation
    this.#set('starting')
    const starting = this.#open(generation).then(
      (connection) => {
        if (generation === this.#generation) {
          this.#starting = undefined
          this.#connection = connection
          this.#set('ready')
        }
        return connection
      },
      (error: unknown) => {
        if (generation === this.#generation) {
          this.#starting = undefined
          this.#failed(errorMessage(error))
        }
        throw error
      },
    )
    // Whoever asked may have stopped waiting.
    starting.catch(() => undefined)
    this.#starting = starting
    return starting
  }

  async #open(generation: number): Promise<Connection> {
    const config = this.#config
    const options = this.#options
    const deadline = Date.now() + config.startupTimeoutMs
    const { env, redact } = this.#environment()
    let running: Running | undefined
    let connection: Connection | undefined
    const onExit = (reason: string): void => connection?.fail(reason)
    // Reported by the process before there is a connection to tell.
    let early: string | undefined
    const exited = (reason: string): void => {
      early ??= reason
      onExit(reason)
    }

    if (config.sandbox.enabled) {
      if (options.launch === undefined) {
        throw new Error(refusal(this.name, 'this session has no sandbox to start it in'))
      }
      const launch = await options.launch({
        name: this.name,
        command: config.command,
        args: config.args,
        env,
        cwd: options.projectRoot,
        sandbox: config.sandbox,
        kind: 'lsp',
      })
      if (!launch.ok) {
        throw new Error(refusal(this.name, `the sandbox cannot be applied (${launch.reason})`))
      }
      if ('process' in launch) {
        running = adopt(launch.process, exited)
      } else {
        try {
          running = spawnLocal(launch.command, launch.release, exited)
        } catch (error) {
          await launch.release?.().catch(() => undefined)
          throw new Error(`the server could not be started: ${errorMessage(error)}`)
        }
      }
    } else {
      try {
        running = spawnLocal(
          { file: config.command, args: config.args, env, cwd: options.projectRoot },
          undefined,
          exited,
        )
      } catch (error) {
        throw new Error(`the server could not be started: ${errorMessage(error)}`)
      }
    }

    connection = new Connection({
      running,
      projectRoot: options.projectRoot,
      // A sandbox may hide our pid: a server that watches for it there finds it gone and exits.
      processId: config.sandbox.enabled ? null : process.pid,
      settings: config.settings,
      graces: {
        stdinMs: STDIN_GRACE_MS,
        termMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      },
      redact,
      onClose: (reason) => {
        const gone = connection
        if (gone === undefined) return
        // Forgotten once its process is gone, so that a server that keeps crashing does not pile up.
        queueMicrotask(() => void gone.close().then(() => this.#live.delete(gone)))
        if (this.#connection !== gone) return
        this.#connection = undefined
        if (!this.#closed) this.#failed(withStderr(reason, gone))
      },
    })
    const opened = connection
    this.#opening = opened
    this.#live.add(opened)
    if (early !== undefined) opened.fail(early)
    try {
      if (this.#closed || generation !== this.#generation) throw new Error('the server was stopped')
      await opened.initialize({
        client: options.client,
        initializationOptions: config.initializationOptions,
        timeoutMs: Math.max(1, deadline - Date.now()),
      })
      if (this.#closed || generation !== this.#generation) throw new Error('the server was stopped')
    } catch (error) {
      const reason = withStderr(
        `the server did not start: ${opened.closed ?? errorMessage(error)}`,
        opened,
      )
      void opened.close()
      throw new Error(reason)
    } finally {
      if (this.#opening === opened) this.#opening = undefined
    }
    return opened
  }

  #environment(): { env: Record<string, string>; redact: (text: string) => string } {
    // Windows reads a variable under any casing, so a hidden name is hidden under all of them.
    const hidden = new Set(this.#options.hiddenEnv.map((name) => name.toUpperCase()))
    const env: Record<string, string> = {}
    for (const [name, value] of Object.entries(this.#options.env)) {
      if (value !== undefined && !hidden.has(name.toUpperCase())) env[name] = value
    }
    const secrets: string[] = []
    for (const [key, raw] of Object.entries(this.#config.env)) {
      const value = raw.replace(REFERENCE, (_, name: string) => {
        const found = this.#options.env[name]
        if (found === undefined) {
          throw new Error(
            `env "${key}" refers to the environment variable ${name}, which is not set`,
          )
        }
        return found
      })
      env[key] = value
      if (value.length >= MIN_SECRET_CHARS) secrets.push(value)
    }
    secrets.sort((a, b) => b.length - a.length)
    return {
      env,
      redact: (text) => secrets.reduce((out, secret) => out.replaceAll(secret, '[redacted]'), text),
    }
  }

  #failed(reason: string): void {
    this.#failures += 1
    const delay = this.#options.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS
    this.#retryAt =
      Date.now() + delay * Math.min(2 ** (this.#failures - 1), MAX_RESTART_DELAY_FACTOR)
    this.#error = oneLine(reason, MAX_REASON_CHARS)
    this.#set('failed')
  }

  #set(state: LspServerStatus['state']): void {
    if (state !== 'failed') this.#error = undefined
    this.#state = state
    this.#changed()
  }

  async #stop(): Promise<void> {
    this.#generation += 1
    const starting = this.#starting
    const connection = this.#connection
    this.#starting = undefined
    this.#connection = undefined
    void this.#opening?.close()
    // A start that was overtaken closes what it opened by itself.
    await starting?.then(
      (opened) => opened.close(),
      () => undefined,
    )
    await connection?.shutdown(SHUTDOWN_WAIT_MS)
    // Also the ones that failed on their own: their processes may still be on their way out.
    await Promise.all(
      [...this.#live].map((left) => left.close().then(() => this.#live.delete(left))),
    )
  }

  async restart(): Promise<void> {
    if (this.#closed || this.#state === 'disabled') return
    const wasUsed = this.#state !== 'idle'
    await this.#stop()
    this.#failures = 0
    this.#retryAt = 0
    if (!wasUsed) return
    // A file tool may have started it again while the old one was shutting down.
    await this.#ready().catch(() => undefined)
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    await this.#stop()
    if (this.#state !== 'disabled') this.#set('idle')
  }
}

function refusal(name: string, reason: string): string {
  return `the server was not started: ${reason}. A server is never started unconfined on its own; if you trust this one, set lsp.servers.${name}.sandbox.enabled to false in the user config`
}

function withStderr(reason: string, connection: Connection): string {
  const tail = connection.stderrTail()
  return tail === '' ? reason : `${reason} (stderr: ${tail})`
}

/** `promise`, or what kept it from being waited for. A rejection of `promise` is passed on. */
function within<T>(
  promise: Promise<T>,
  deadline: number,
  signal: AbortSignal,
): Promise<T | 'late' | 'aborted'> {
  // Whoever stops waiting leaves nobody to hear that it failed.
  promise.catch(() => undefined)
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve('aborted')
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      done()
      resolve('aborted')
    }
    const timer = setTimeout(
      () => {
        done()
        resolve('late')
      },
      Math.max(0, deadline - Date.now()),
    )
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        done()
        resolve(value)
      },
      (error: unknown) => {
        done()
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/**
 * The text of a file, or `undefined` when it is gone, too large, not text, or no longer the file
 * that was allowed: a path that has become a link since leads wherever its author likes.
 */
async function readText(path: string): Promise<string | undefined> {
  try {
    if (!samePath(realpathExisting(path), path)) return undefined
    const bytes = await readFile(path)
    if (bytes.length > MAX_FILE_BYTES || bytes.includes(0)) return undefined
    return bytes.toString('utf8')
  } catch {
    return undefined
  }
}

function withoutLinks(path: string): string {
  try {
    return realpathExisting(path)
  } catch {
    return path
  }
}

export function createLsp(options: LspOptions): Lsp {
  // Spelled the way the paths of granted requests are: without links.
  const projectRoot = withoutLinks(resolve(options.projectRoot))
  const listeners = new Set<() => void>()
  const changed = (): void => {
    for (const listener of [...listeners]) listener()
  }
  const servers = Object.entries(options.config.servers).map(
    ([name, config]) => new Server(name, config, { ...options, projectRoot }, changed),
  )

  /** The files a call was allowed to touch that lie in the project, each once. */
  const filesOf = (ctx: ToolContext, kind: 'read' | 'write'): string[] => {
    const paths = new Set<string>()
    for (const request of ctx.granted ?? []) {
      if (request.kind !== kind) continue
      if (samePath(request.path, projectRoot) || !isPathUnder(request.path, projectRoot)) continue
      paths.add(request.path)
    }
    return [...paths]
  }

  return {
    wrapTool(tool) {
      const name = tool.spec.name
      if (
        !WATCHED.includes(name) ||
        !servers.some((server) => server.status().state !== 'disabled')
      ) {
        return tool
      }
      return {
        spec: tool.spec,
        parse: (raw) => tool.parse(raw),
        permissions: (args, ctx) => tool.permissions(args, ctx),
        ...(tool.refusal !== undefined
          ? { refusal: (args, ctx) => tool.refusal?.(args, ctx) }
          : {}),
        ...(tool.concurrent !== undefined
          ? { concurrent: (args) => tool.concurrent?.(args) === true }
          : {}),
        async execute(args, ctx) {
          const result = await tool.execute(args, ctx)
          if (result.isError === true) return result
          if (name === 'read') {
            for (const path of filesOf(ctx, 'read')) {
              for (const server of servers) if (server.handles(path)) server.touch(path)
            }
            return result
          }
          const runs: DiagnosticsRun[] = []
          for (const path of filesOf(ctx, 'write')) {
            const asked = servers.filter((server) => server.handles(path))
            runs.push(...(await Promise.all(asked.map((server) => server.check(path, ctx.signal)))))
          }
          if (runs.length === 0) return result
          return { ...result, diagnostics: [...(result.diagnostics ?? []), ...runs] }
        },
      }
    },
    status: () => servers.map((server) => server.status()),
    async restart(name) {
      await Promise.all(
        servers
          .filter((server) => name === undefined || server.name === name)
          .map((server) => server.restart()),
      )
      return servers.map((server) => server.status())
    },
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async close() {
      await Promise.all(servers.map((server) => server.close()))
    },
  }
}
