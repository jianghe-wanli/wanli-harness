#!/usr/bin/env node
// A stand-in for `wanli serve`, for the tests of the desktop main process
// only: it speaks the serve protocol with canned data and no model. What it
// does on `turn/run` is chosen by the input text.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const argv = process.argv.slice(2)
const option = (name) => {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}
if (argv[0] !== 'serve') {
  process.stderr.write('fake-serve: expected "serve"\n')
  process.exit(2)
}
if (process.env.FAKE_SERVE_FAIL === 'start') {
  process.stderr.write('fake-serve: refusing to start\n')
  process.exit(3)
}

const send = (line) => process.stdout.write(`${JSON.stringify(line)}\n`)
const usage = { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }
const now = () => new Date().toISOString()

let initialized = false
let answersQuestions = false
let session
let seq = 0
let nextRequestId = 1
let turn
const waiting = new Map()

let background = []
const changed = () => send({ method: 'background/changed', params: { background } })

const info = () => ({
  protocolVersion: 1,
  version: '0.0.0-fake',
  cwd: process.cwd(),
  projectRoot: process.cwd(),
  provider: { id: 'fake', model: option('--model') ?? 'fake-model', contextWindow: 1000 },
  permissionMode: option('--mode') ?? 'default',
  sandbox: { active: true, backend: 'fake', mode: 'workspace-write', network: false },
  mcp: [],
  lsp: [{ name: 'ts', state: 'idle', extensions: ['.ts'], sandbox: 'sandboxed' }],
  background,
  pricing: { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0, currency: 'USD' },
  checkpoints: false,
  // Lets a test see what reached the process without ever echoing the key itself.
  warnings: [
    `home=${process.env.WANLI_HOME ?? ''}`,
    `key=${process.env.WANLI_DESKTOP_API_KEY === undefined ? 'absent' : `present:${process.env.WANLI_DESKTOP_API_KEY.length}`}`,
    `argv=${argv.join(' ')}`,
  ],
})

const summary = (id) => ({
  meta: { id, cwd: process.cwd(), createdAt: '2026-01-01T00:00:00.000Z' },
  title: id === 'existing' ? 'An earlier session' : '',
  updatedAt: '2026-01-01T00:00:00.000Z',
})

const append = (body) => {
  const event = { ...body, seq: ++seq, ts: now() }
  send({ method: 'session/appended', params: { events: [event] } })
  return event
}

async function runTurn(input) {
  append({ type: 'message', message: { role: 'user', content: input } })
  if (input === 'crash') process.exit(7)
  if (input === 'garbage') {
    process.stdout.write('this is not json\n')
    return new Promise(() => {})
  }
  if (input === 'serve') {
    background = [
      {
        id: 'bg-1',
        sessionId: session.meta.id,
        command: 'npm run dev',
        state: 'running',
        startedAt: now(),
      },
    ]
    changed()
  }
  if (input === 'bad background') {
    send({ method: 'background/changed', params: { background: [{ id: '../x', state: 'odd' }] } })
  }
  send({ method: 'turn/event', params: { event: { type: 'text_delta', text: 'Hello' } } })
  if (input === 'ask' || input === 'hang') {
    const request = { kind: 'write', tool: 'write', path: `${process.cwd()}/a.txt`, preview: 'x' }
    const verdict = { decision: 'ask', reason: 'writes ask in default mode' }
    const id = nextRequestId++
    const answer = await new Promise((resolve) => {
      waiting.set(id, resolve)
      turn.cancel = () => {
        waiting.delete(id)
        send({ method: 'approval/cancelled', params: { id } })
        resolve(undefined)
      }
      send({ id, method: 'approval/ask', params: { request, verdict } })
    })
    turn.cancel = undefined
    if (answer === undefined) {
      send({ method: 'turn/event', params: { event: { type: 'turn_end', reason: 'aborted' } } })
      return { reason: 'aborted', text: '', steps: 1, usage }
    }
    append({ type: 'permission', request, verdict, answer })
    send({
      method: 'turn/event',
      params: { event: { type: 'permission', request, verdict, answer } },
    })
  }
  let said = input
  if (input === 'question') {
    if (!answersQuestions) said = 'nobody to ask'
    else {
      const id = nextRequestId++
      const reply = await new Promise((resolve) => {
        waiting.set(id, resolve)
        turn.cancel = () => {
          waiting.delete(id)
          send({ method: 'question/cancelled', params: { id } })
          resolve(undefined)
        }
        send({
          id,
          method: 'question/ask',
          params: { question: 'Which one?', options: ['a', 'b'], toolCallId: 'q1' },
        })
      })
      turn.cancel = undefined
      if (reply === undefined) {
        send({ method: 'turn/event', params: { event: { type: 'turn_end', reason: 'aborted' } } })
        return { reason: 'aborted', text: '', steps: 1, usage }
      }
      said = JSON.stringify(reply)
    }
  }
  const text = `Hello, you said: ${said}`
  append({ type: 'message', message: { role: 'assistant', content: text } })
  send({ method: 'turn/event', params: { event: { type: 'turn_end', reason: 'done' } } })
  return { reason: 'done', text, steps: 1, usage }
}

// Memory outlives the process, as the real files do: one JSON file under WANLI_HOME.
const memoryFile = join(process.env.WANLI_HOME ?? '.', 'fake-memory.json')
const loadMemory = () =>
  existsSync(memoryFile) ? JSON.parse(readFileSync(memoryFile, 'utf8')) : {}
const saveMemory = (files) => {
  mkdirSync(process.env.WANLI_HOME ?? '.', { recursive: true })
  writeFileSync(memoryFile, JSON.stringify(files))
}
const revisionOf = (text) => createHash('sha256').update(text).digest('hex')

function memory(method, params) {
  if (process.env.FAKE_SERVE_OLD === '1') {
    throw { code: 'unknown_method', message: `unknown method ${method}` }
  }
  const files = loadMemory()
  const key = `${params.scope}:${params.topic ?? ''}`
  const current = files[key]
  const stale =
    'ifRevision' in params &&
    params.ifRevision !== (current === undefined ? null : revisionOf(current))
  switch (method) {
    case 'mcp/reconnect':
      return { mcp: [], warnings: [] }
    case 'memory/list':
      return {
        scopes: ['user', 'project'].map((scope) => ({
          scope,
          dir: `/home/me/.wanli/${scope}/memory`,
          index: files[`${scope}:`] !== undefined,
          indexLines: (files[`${scope}:`] ?? '').split('\n').length - 1,
          indexTokens: 0,
          budget: { lines: 60, tokens: 1000 },
          topics: Object.keys(files)
            .filter((name) => name.startsWith(`${scope}:`) && name !== `${scope}:`)
            .map((name) => ({
              slug: name.split(':')[1],
              description: '',
              bytes: files[name].length,
            })),
          problems: [],
        })),
      }
    case 'memory/read':
      if (current === undefined) return { content: null, revision: null }
      return { content: current, revision: revisionOf(current) }
    case 'memory/write': {
      if (params.content.includes('sk-')) {
        throw { code: 'memory_error', message: 'The content looks like a credential.' }
      }
      if (stale) throw { code: 'memory_conflict', message: 'changed' }
      files[key] = params.content
      saveMemory(files)
      return { revision: revisionOf(params.content) }
    }
    default:
      if (stale) throw { code: 'memory_conflict', message: 'changed' }
      delete files[key]
      saveMemory(files)
      return { deleted: current !== undefined }
  }
}

async function handle(method, params) {
  if (method === 'initialize') {
    if (params?.protocolVersion !== 1)
      throw { code: 'not_initialized', message: 'version mismatch' }
    initialized = true
    answersQuestions = params?.capabilities?.questions === true
    return info()
  }
  if (!initialized) throw { code: 'not_initialized', message: 'initialize first' }
  switch (method) {
    case 'session/list':
      return { sessions: [summary('existing')] }
    case 'session/open':
      if (session !== undefined) throw { code: 'busy', message: 'a session is already open' }
      if (params?.id === 'locked') {
        throw { code: 'session_locked', message: 'Session locked is being written by process 1.' }
      }
      session = summary(params?.id ?? 'new-session')
      if (params?.id === 'existing') {
        seq = 1
        return {
          session,
          events: [
            { type: 'message', message: { role: 'user', content: 'earlier' }, seq: 1, ts: now() },
          ],
        }
      }
      return { session, events: [] }
    case 'turn/run': {
      if (session === undefined) throw { code: 'no_session', message: 'open a session first' }
      if (turn !== undefined) throw { code: 'busy', message: 'a turn is running' }
      turn = {}
      try {
        return await runTurn(String(params?.input))
      } finally {
        turn = undefined
      }
    }
    case 'turn/abort':
      turn?.cancel?.()
      return {}
    case 'session/undo':
      return { files: null }
    case 'session/compact':
      return { compacted: false }
    case 'status/get':
      return { sandbox: info().sandbox, mcp: [], lsp: info().lsp, background, warnings: [] }
    case 'background/stop': {
      const found = background.find((job) => job.id === params?.id && job.state === 'running')
      if (found === undefined) return { stopped: false, background }
      background = background.map((job) =>
        job === found ? { ...job, state: 'stopped', stoppedBy: 'user', endedAt: now() } : job,
      )
      changed()
      return { stopped: true, background }
    }
    case 'lsp/restart': {
      const lsp = [{ name: 'ts', state: 'ready', extensions: ['.ts'], sandbox: 'sandboxed' }]
      send({ method: 'lsp/changed', params: { lsp } })
      send({ method: 'lsp/changed', params: { lsp: [{ name: 'ts', state: 'odd' }] } })
      return { lsp, warnings: [] }
    }
    case 'memory/list':
    case 'memory/read':
    case 'memory/write':
    case 'memory/delete':
      return memory(method, params ?? {})
    default:
      throw { code: 'unknown_method', message: `unknown method ${method}` }
  }
}

const lines = createInterface({ input: process.stdin })
lines.on('line', (text) => {
  let line
  try {
    line = JSON.parse(text)
  } catch {
    send({ id: null, error: { code: 'invalid_message', message: 'not JSON' } })
    return
  }
  if (typeof line.method === 'string' && typeof line.id === 'number') {
    handle(line.method, line.params).then(
      (result) => send({ id: line.id, result }),
      (error) =>
        send({
          id: line.id,
          error: { code: error?.code ?? 'internal', message: error?.message ?? String(error) },
        }),
    )
  } else if (typeof line.id === 'number') {
    const resolve = waiting.get(line.id)
    waiting.delete(line.id)
    resolve?.('error' in line ? { decision: 'deny' } : line.result)
  }
})
lines.on('close', () => {
  if (process.env.FAKE_SERVE_IGNORE_EOF === '1') return
  turn?.cancel?.()
  setTimeout(() => process.exit(0), 10)
})
if (process.env.FAKE_SERVE_IGNORE_EOF === '1') {
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
}
