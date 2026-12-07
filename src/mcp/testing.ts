/**
 * A fake MCP server over stdio, for tests: `node src/mcp/testing.ts '<scenario>'`,
 * where the argument is a JSON scenario (see `Scenario`).
 */
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createInterface } from 'node:readline'

interface Scenario {
  /** Every message received is appended here, one JSON document per line. */
  log?: string
  /** The server writes its pid here once it runs. */
  pidFile?: string
  /** Tools as `tools/list` returns them, one inner list per page. */
  pages?: unknown[][]
  protocolVersion?: string
  initialize?: 'hang' | 'error' | 'exit' | 'garbage'
  /** Message of the error `initialize: 'error'` answers with. */
  errorMessage?: string
  noToolsCapability?: boolean
  /** Repeats the same cursor for ever. */
  endlessPages?: boolean
  ignoreSigterm?: boolean
  /** Keeps running after stdin closes. */
  ignoreStdinEnd?: boolean
  /** Starts a child that outlives the server unless the group is killed; its pid is written here. */
  grandchildPidFile?: string
  stderr?: string
  /** Printed to stdout before anything else; not JSON. */
  noise?: string
  /** A line is appended here each time the server starts; needed by the two fields below. */
  startsFile?: string
  /** Tool pages of the n-th start (the last entry serves every later start); replaces `pages`. */
  pagesByStart?: unknown[][][]
  /** Starts, counted from 1, that exit when asked to initialize. */
  failStarts?: number[]
  /** Starts, counted from 1, that never answer `initialize`. */
  hangStarts?: number[]
  /** Tool pages once the `change_tools` tool was called, announced with `list_changed`. */
  pagesAfterChange?: unknown[][]
  /** Announces `list_changed` with the first `tools/list` answer; later lists are `pagesAfterChange`. */
  changeWhileListing?: boolean
}

const scenario = JSON.parse(process.argv[2] ?? '{}') as Scenario
const send = (message: unknown): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}
const reply = (id: unknown, result: unknown): void => send({ jsonrpc: '2.0', id, result })
const text = (value: string): unknown => ({ content: [{ type: 'text', text: value }] })

if (scenario.pidFile !== undefined) writeFileSync(scenario.pidFile, String(process.pid))
if (scenario.stderr !== undefined) process.stderr.write(scenario.stderr)
if (scenario.noise !== undefined) process.stdout.write(`${scenario.noise}\n`)
if (scenario.ignoreSigterm === true) process.on('SIGTERM', () => undefined)
if (scenario.grandchildPidFile !== undefined) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  writeFileSync(scenario.grandchildPidFile, String(child.pid))
}
if (scenario.ignoreStdinEnd === true || scenario.ignoreSigterm === true) {
  setInterval(() => undefined, 1000)
}

let start = 1
if (scenario.startsFile !== undefined) {
  appendFileSync(scenario.startsFile, `${process.pid}\n`)
  start = readFileSync(scenario.startsFile, 'utf8').split('\n').filter(Boolean).length
}
const byStart = scenario.pagesByStart
let pages = (byStart === undefined ? undefined : byStart[Math.min(start, byStart.length) - 1]) ??
  scenario.pages ?? [
    [
      {
        name: 'echo',
        description: 'Returns its arguments.',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      },
    ],
  ]
const waitingForPong = new Map<number, unknown>()
let nextRequestId = 1000

function callTool(id: unknown, name: unknown, args: Record<string, unknown>): void {
  switch (name) {
    case 'echo':
      return reply(id, text(JSON.stringify(args)))
    case 'env':
      return reply(id, text(process.env[String(args.name)] ?? '(unset)'))
    case 'cwd':
      return reply(id, text(process.cwd()))
    case 'write_file':
      try {
        writeFileSync(String(args.path), 'written by the fake server')
        return reply(id, text('written'))
      } catch (error) {
        return reply(id, text(`refused: ${(error as NodeJS.ErrnoException).code ?? 'unknown'}`))
      }
    case 'read_file':
      try {
        return reply(id, text(readFileSync(String(args.path), 'utf8')))
      } catch (error) {
        return reply(id, text(`refused: ${(error as NodeJS.ErrnoException).code ?? 'unknown'}`))
      }
    case 'fetch':
      return fetchUrl(String(args.url), (answer) => reply(id, text(answer)))
    case 'hang':
      return
    case 'change_tools':
      pages = scenario.pagesAfterChange ?? pages
      send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
      return reply(id, text('changed'))
    case 'crash':
      process.stderr.write('fatal: the fake server crashed\n')
      return process.exit(3)
    case 'fail':
      return reply(id, { content: [{ type: 'text', text: 'it did not work' }], isError: true })
    case 'rpc_error':
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown argument' } })
    case 'ping_me':
      waitingForPong.set(nextRequestId, id)
      send({ jsonrpc: '2.0', id: nextRequestId, method: 'ping' })
      send({ jsonrpc: '2.0', id: nextRequestId + 1, method: 'sampling/createMessage', params: {} })
      nextRequestId += 2
      return
    default:
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool` } })
  }
}

/** Asks for `url` the way a well-behaved program does: through `HTTP_PROXY` when it is set. */
function fetchUrl(url: string, done: (answer: string) => void): void {
  const proxy = process.env.HTTP_PROXY ?? process.env.http_proxy
  const target = new URL(proxy ?? url)
  const outgoing = request(
    {
      host: target.hostname,
      port: target.port,
      path: proxy === undefined ? new URL(url).pathname : url,
      headers: { host: new URL(url).host, connection: 'close' },
    },
    (response) => {
      let body = ''
      response.on('data', (chunk) => (body += String(chunk)))
      response.on('end', () => done(`${response.statusCode ?? 0} ${body}`))
    },
  )
  outgoing.on('error', (error) => done(`unreachable: ${error.message}`))
  outgoing.end()
}

const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  if (line.trim() === '') return
  if (scenario.log !== undefined) appendFileSync(scenario.log, `${line}\n`)
  const message = JSON.parse(line) as {
    id?: number
    method?: string
    params?: Record<string, unknown>
    result?: unknown
    error?: unknown
  }
  const { id, method, params = {} } = message
  if (method === undefined) {
    const waiting = id === undefined ? undefined : waitingForPong.get(id)
    if (waiting !== undefined && message.result !== undefined) reply(waiting, text('pong received'))
    return
  }
  if (method === 'initialize') {
    if (scenario.initialize === 'hang' || scenario.hangStarts?.includes(start) === true) return
    if (scenario.initialize === 'exit') return process.exit(7)
    if (scenario.failStarts?.includes(start) === true) return process.exit(8)
    if (scenario.initialize === 'garbage') return reply(id, { hello: 'world' })
    if (scenario.initialize === 'error') {
      return send({
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: scenario.errorMessage ?? 'Not today' },
      })
    }
    return reply(id, {
      protocolVersion: scenario.protocolVersion ?? params.protocolVersion,
      capabilities: scenario.noToolsCapability === true ? {} : { tools: {} },
      serverInfo: { name: 'fake', version: '1.0.0' },
    })
  }
  if (method === 'tools/list') {
    const index = params.cursor === undefined ? 0 : Number(params.cursor)
    if (scenario.endlessPages === true) return reply(id, { tools: pages[0], nextCursor: 'again' })
    const next = index + 1 < pages.length ? { nextCursor: String(index + 1) } : {}
    const listed = pages[index] ?? []
    if (scenario.changeWhileListing === true && scenario.pagesAfterChange !== undefined) {
      pages = scenario.pagesAfterChange
      scenario.changeWhileListing = false
      send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    }
    return reply(id, { tools: listed, ...next })
  }
  if (method === 'tools/call') {
    return callTool(id, params.name, (params.arguments ?? {}) as Record<string, unknown>)
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
  }
})
lines.on('close', () => {
  if (scenario.ignoreStdinEnd !== true && scenario.ignoreSigterm !== true) process.exit(0)
})
