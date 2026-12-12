/**
 * A fake language server over stdio, for tests: `node src/lsp/testing.ts '<scenario>'`, where
 * the argument is a JSON scenario (see `Scenario`). It reports a line of a file that contains
 * `ERROR text`, `WARN text` or `HINT text` as an error, a warning or a hint with that text.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

interface Scenario {
  /** Every message received is appended here, one JSON document per line. */
  log?: string
  /** The server writes its pid here once it runs. */
  pidFile?: string
  /** A line is appended here each time the server starts. */
  startsFile?: string
  /** The environment of the server is written here as JSON. */
  envFile?: string
  initialize?: 'hang' | 'error' | 'exit'
  /** Starts, counted from 1, that exit when asked to initialize; needs `startsFile`. */
  failStarts?: number[]
  /** Answers `textDocument/diagnostic` and publishes nothing. */
  pull?: boolean
  /**
   * Like rust-analyzer: on each save reports work in progress, and when it ends after this long
   * publishes the `BUILD text` lines as errors. Use with `pull`.
   */
  buildMs?: number
  /** Reports work in progress for this long after it started, and answers with nothing until it ends. */
  loadingMs?: number
  /** Never says anything about a file. */
  silent?: boolean
  /** Wait before publishing. */
  delayMs?: number
  /** Publishes an empty list at once and the real one after this long. */
  secondAfterMs?: number
  /** Also publishes an error for this URI, which nobody opened. */
  alsoPublishFor?: string
  /** Publishes first for the version before the current one. */
  staleFirst?: boolean
  /** Exits when it is given a file that contains this text. */
  crashOn?: string
  /** After `initialized`, asks the client for this configuration section and to apply an edit. */
  ask?: string
  /** Sends a header announcing a message of this many bytes instead of the first publication. */
  announceBytes?: number
  /** Like vscode-languageserver: looks this often for the process named in `initialize` and exits with 1 once it is not there. */
  watchParentMs?: number
  stderr?: string
  ignoreSigterm?: boolean
}

const scenario = JSON.parse(process.argv[2] ?? '{}') as Scenario
const send = (message: unknown): void => {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]))
}
const reply = (id: unknown, result: unknown): void => send({ jsonrpc: '2.0', id, result })

if (scenario.pidFile !== undefined) writeFileSync(scenario.pidFile, String(process.pid))
if (scenario.envFile !== undefined) writeFileSync(scenario.envFile, JSON.stringify(process.env))
if (scenario.stderr !== undefined) process.stderr.write(scenario.stderr)
if (scenario.ignoreSigterm === true) {
  process.on('SIGTERM', () => undefined)
  setInterval(() => undefined, 1000)
}
let start = 1
if (scenario.startsFile !== undefined) {
  appendFileSync(scenario.startsFile, `${process.pid}\n`)
  start = readFileSync(scenario.startsFile, 'utf8').split('\n').filter(Boolean).length
}

const texts = new Map<string, { text: string; version: number }>()
const SEVERITY: Record<string, number> = { ERROR: 1, WARN: 2, HINT: 4 }

function diagnosticsOf(text: string): unknown[] {
  return text.split('\n').flatMap((line, index) => {
    const match = /(ERROR|WARN|HINT) (.*)$/.exec(line)
    if (match === null) return []
    return [
      {
        range: {
          start: { line: index, character: match.index },
          end: { line: index, character: line.length },
        },
        severity: SEVERITY[match[1] ?? ''],
        code: `T${index + 1}`,
        source: 'fake',
        message: match[2],
      },
    ]
  })
}

function publish(uri: string): void {
  const file = texts.get(uri)
  if (file === undefined || scenario.silent === true || scenario.pull === true) return
  if (scenario.crashOn !== undefined && file.text.includes(scenario.crashOn)) process.exit(3)
  const now = (diagnostics: unknown[], version = file.version): void =>
    send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: { uri, version, diagnostics },
    })
  const real = (): void => {
    if (scenario.announceBytes !== undefined) {
      process.stdout.write(`Content-Length: ${scenario.announceBytes}\r\n\r\n`)
      return
    }
    if (scenario.alsoPublishFor !== undefined) {
      send({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: scenario.alsoPublishFor, diagnostics: diagnosticsOf('ERROR elsewhere') },
      })
    }
    if (scenario.staleFirst === true) now(diagnosticsOf('ERROR stale'), file.version - 1)
    now(diagnosticsOf(file.text))
  }
  if (scenario.secondAfterMs !== undefined) {
    now([])
    setTimeout(real, scenario.secondAfterMs)
  } else if (scenario.delayMs !== undefined) {
    setTimeout(real, scenario.delayMs)
  } else {
    real()
  }
}

let loading = false
const progress = (token: string, kind: 'begin' | 'end'): void =>
  send({ jsonrpc: '2.0', method: '$/progress', params: { token, value: { kind, title: token } } })

function build(uri: string): void {
  if (scenario.buildMs === undefined) return
  const token = `build-${uri}-${Date.now()}`
  progress(token, 'begin')
  setTimeout(() => {
    const file = texts.get(uri)
    send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: { uri, diagnostics: diagnosticsOf((file?.text ?? '').replaceAll('BUILD', 'ERROR')) },
    })
    progress(token, 'end')
  }, scenario.buildMs)
}

// Messages are whatever the client sent: the fake reads them loosely.
function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null
}

function receive(message: unknown): void {
  if (scenario.log !== undefined) appendFileSync(scenario.log, `${JSON.stringify(message)}\n`)
  if (!isObject(message) || typeof message.method !== 'string') return
  const { id, method, params } = message
  switch (method) {
    case 'initialize':
      if (scenario.initialize === 'hang') return
      if (scenario.initialize === 'exit' || scenario.failStarts?.includes(start) === true) {
        process.exit(7)
      }
      if (scenario.initialize === 'error') {
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'no thanks' } })
        return
      }
      if (scenario.watchParentMs !== undefined && typeof params?.processId === 'number') {
        setInterval(() => {
          try {
            process.kill(params.processId, 0)
          } catch {
            process.exit(1)
          }
        }, scenario.watchParentMs)
      }
      reply(id, {
        capabilities: {
          textDocumentSync: 1,
          ...(scenario.pull === true
            ? { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } }
            : {}),
        },
        serverInfo: { name: 'fake' },
      })
      return
    case 'initialized':
      if (scenario.loadingMs !== undefined) {
        loading = true
        progress('load', 'begin')
        setTimeout(() => {
          loading = false
          progress('load', 'end')
        }, scenario.loadingMs)
      }
      if (scenario.ask !== undefined) {
        send({
          jsonrpc: '2.0',
          id: 'config',
          method: 'workspace/configuration',
          params: { items: [{ section: scenario.ask }, { section: 'missing.key' }] },
        })
        send({ jsonrpc: '2.0', id: 'edit', method: 'workspace/applyEdit', params: { edit: {} } })
        send({ jsonrpc: '2.0', id: 'other', method: 'workspace/somethingElse', params: {} })
      }
      return
    case 'textDocument/didOpen':
      texts.set(params.textDocument.uri, { text: params.textDocument.text, version: 1 })
      publish(params.textDocument.uri)
      return
    case 'textDocument/didChange':
      texts.set(params.textDocument.uri, {
        text: params.contentChanges[0].text,
        version: params.textDocument.version,
      })
      publish(params.textDocument.uri)
      return
    case 'textDocument/didSave':
      build(params.textDocument.uri)
      return
    case 'textDocument/didClose':
      texts.delete(params.textDocument.uri)
      return
    case 'textDocument/diagnostic': {
      const file = texts.get(params.textDocument.uri)
      if (scenario.silent === true) return
      reply(id, { kind: 'full', items: loading ? [] : diagnosticsOf(file?.text ?? '') })
      return
    }
    case 'shutdown':
      reply(id, null)
      return
    case 'exit':
      process.exit(0)
  }
}

let buffered = Buffer.alloc(0)
process.stdin.on('data', (chunk: Buffer) => {
  buffered = Buffer.concat([buffered, chunk])
  for (;;) {
    const end = buffered.indexOf('\r\n\r\n')
    if (end === -1) return
    const length = Number(/content-length: *(\d+)/i.exec(buffered.subarray(0, end).toString())?.[1])
    if (buffered.length < end + 4 + length) return
    const body = buffered.subarray(end + 4, end + 4 + length).toString('utf8')
    buffered = buffered.subarray(end + 4 + length)
    receive(JSON.parse(body))
  }
})
process.stdin.on('end', () => {
  if (scenario.ignoreSigterm !== true) process.exit(0)
})
