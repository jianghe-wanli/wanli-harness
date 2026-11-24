// End-to-end check of the built `wanli serve` binary against a fake
// OpenAI-compatible server on localhost. Not part of `npm test`.
// Run: npm run build && node src/server/e2e.script.mjs
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const bin = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist/bin.js')
const root = mkdtempSync(join(tmpdir(), 'wanli-serve-e2e-'))
const home = join(root, 'home')
const project = join(root, 'project')
const MARKER = 'e2e-marker-73519'

function check(condition, what) {
  if (!condition) throw new Error(`FAILED: ${what}`)
  console.log(`ok - ${what}`)
}

function sse(response, chunks) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`)
  response.end('data: [DONE]\n\n')
}

const chunk = (delta, finish = null) => ({
  id: 'c1',
  object: 'chat.completion.chunk',
  model: 'fake',
  choices: [{ index: 0, delta, finish_reason: finish }],
})
const usage = {
  ...chunk({}),
  choices: [],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
}
const toolCall = (name, args) => [
  chunk({
    role: 'assistant',
    tool_calls: [
      {
        index: 0,
        id: `call_${name}`,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  }),
  chunk({}, 'tool_calls'),
  usage,
]
const text = (content) => [chunk({ role: 'assistant', content }), chunk({}, 'stop'), usage]

const hanging = []
let onHang = () => {}
const llm = createServer((request, response) => {
  let body = ''
  request.on('data', (part) => (body += part))
  request.on('end', () => {
    const messages = JSON.parse(body).messages
    const last = messages[messages.length - 1]
    if (last.role === 'tool') return sse(response, text('finished'))
    const input = typeof last.content === 'string' ? last.content : JSON.stringify(last.content)
    if (input.includes('write')) {
      return sse(response, toolCall('write', { path: 'hello.txt', content: 'hello\n' }))
    }
    if (input.includes('sleep')) {
      return sse(response, toolCall('bash', { command: `sleep 300 # ${MARKER}` }))
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.write(': waiting\n\n')
    hanging.push(response)
    onHang()
  })
})

function findLocks(dir) {
  const found = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...findLocks(path))
    else if (entry.name.includes('lock')) found.push(path)
  }
  return found
}

function pgrep(args) {
  try {
    return execFileSync('pgrep', args, { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms).unref())

let child

async function main() {
  await new Promise((done) => llm.listen(0, '127.0.0.1', done))
  const port = llm.address().port
  execFileSync('mkdir', ['-p', home, project])
  execFileSync('git', ['init', '-q', project])
  writeFileSync(
    join(home, 'config.yaml'),
    `provider:\n  baseUrl: http://127.0.0.1:${port}/v1\n  apiKeyEnv: E2E_FAKE_KEY\n  model: fake\n  maxRetries: 0\n`,
  )

  child = spawn(process.execPath, [bin, 'serve'], {
    cwd: project,
    env: { PATH: process.env.PATH, HOME: root, WANLI_HOME: home, E2E_FAKE_KEY: 'not-a-real-key' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (part) => (stderr += part))
  const exited = new Promise((done) => child.on('exit', (code, signal) => done({ code, signal })))

  const log = []
  const waiters = []
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line)
    log.push(message)
    for (const waiter of [...waiters]) {
      if (waiter.match(message)) {
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.done(message)
      }
    }
  })
  const waitFor = (match, what) =>
    new Promise((done, fail) => {
      const seen = log.find(match)
      if (seen) return done(seen)
      const timer = setTimeout(
        () => fail(new Error(`timed out waiting for ${what}\n${stderr}`)),
        15000,
      )
      waiters.push({ match, done: (m) => (clearTimeout(timer), done(m)) })
    })
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n')
  let nextId = 1
  const start = (method, params = {}) => {
    const id = nextId++
    send({ id, method, params })
    return {
      id,
      response: waitFor((m) => m.id === id && !('method' in m), `response to ${method}`),
    }
  }
  const call = async (method, params) => {
    const response = await start(method, params).response
    if (response.error) throw new Error(`${method}: ${JSON.stringify(response.error)}`)
    return response.result
  }
  const nextAsk = (after) =>
    waitFor((m) => m.method === 'approval/ask' && log.indexOf(m) >= after, 'approval/ask')

  send('not json at all {')
  const init = await call('initialize', {
    protocolVersion: 1,
    client: { name: 'e2e', version: '0' },
  })
  check(
    init.protocolVersion === 1 && init.provider.model === 'fake',
    'initialize returns ServerInfo',
  )
  check(
    log[0].error !== undefined && log[0].id === null,
    'bad line gets an error and the process goes on',
  )

  const opened = await call('session/open', {})
  const sessionId = opened.session.meta.id
  check(
    typeof sessionId === 'string',
    `session/open creates a session (${JSON.stringify(opened).slice(0, 400)})`,
  )

  // Turn 1: a write that needs approval.
  let mark = log.length
  const turn1 = start('turn/run', { input: 'please write the file' })
  const ask1 = await nextAsk(mark)
  check(
    ask1.params.request.tool === 'write' || JSON.stringify(ask1.params).includes('hello.txt'),
    'approval/ask for the write',
  )
  check(!existsSync(join(project, 'hello.txt')), 'nothing is written before the answer')
  send({ id: ask1.id, result: { decision: 'allow' } })
  const result1 = (await turn1.response).result
  check(
    result1?.reason === 'done' && result1.text === 'finished',
    'turn/run finishes after approval',
  )
  check(existsSync(join(project, 'hello.txt')), 'the approved write happened')

  const undone = await call('session/undo')
  check(
    Array.isArray(undone.files),
    `session/undo restores a checkpoint (${JSON.stringify(undone.files)})`,
  )
  check(!existsSync(join(project, 'hello.txt')), 'the undone write is gone from disk')

  // Turn 2: a long bash command, aborted while it runs.
  mark = log.length
  const turn2 = start('turn/run', { input: 'please sleep' })
  const ask2 = await nextAsk(mark)
  send({ id: ask2.id, result: { decision: 'allow' } })
  await waitFor(
    (m) =>
      m.method === 'turn/event' && m.params.event.type === 'tool_start' && log.indexOf(m) >= mark,
    'tool_start',
  )
  for (let i = 0; i < 50 && pgrep(['-f', MARKER]).length === 0; i += 1) await sleep(100)
  check(pgrep(['-f', MARKER]).length > 0, 'the bash command is running')
  await call('turn/abort')
  const result2 = (await turn2.response).result
  check(result2?.reason === 'aborted', 'turn/abort ends a running tool as aborted')

  // Turn 3: abort while the model request hangs.
  const hung = new Promise((done) => (onHang = done))
  const turn3 = start('turn/run', { input: 'think forever' })
  await hung
  const busy = await start('session/undo').response
  check(busy.error !== undefined, `undo during a turn is refused (${busy.error?.code})`)
  await call('turn/abort')
  const result3 = (await turn3.response).result
  check(result3?.reason === 'aborted', 'turn/abort ends a hanging model request as aborted')

  // Turn 4: abort while an approval is pending.
  mark = log.length
  const turn4 = start('turn/run', { input: 'write again' })
  const ask4 = await nextAsk(mark)
  await call('turn/abort')
  const result4 = (await turn4.response).result
  check(result4?.reason === 'aborted', 'turn/abort ends a pending approval as aborted')
  check(
    log.some((m) => m.method === 'approval/cancelled' && m.params.id === ask4.id),
    'approval/cancelled was sent',
  )

  const listed = await call('session/list', {})
  const mine = listed.sessions.find((s) => s.meta.id === sessionId)
  check(mine?.title === 'please write the file', 'session/list has the session with its title')

  // Ordering of session/appended over the whole run.
  const seqs = []
  let ordered = true
  const seenAt = new Map()
  log.forEach((m, index) => {
    if (m.method !== 'session/appended') return
    for (const event of m.params.events) {
      seqs.push(event.seq)
      seenAt.set(event.seq, index)
    }
  })
  for (let i = 1; i < seqs.length; i += 1) if (seqs[i] !== seqs[i - 1] + 1) ordered = false
  check(
    seqs.length > 8 && ordered,
    `session/appended: ${seqs.length} events, contiguous seq, no repeats`,
  )
  const reopenedEvents = log
    .filter((m) => m.method === 'session/appended')
    .flatMap((m) => m.params.events)
  const responseIndex = log.findIndex((m) => m.id === turn1.id && !('method' in m))
  const before = reopenedEvents.filter((e) => seenAt.get(e.seq) < responseIndex)
  check(
    before.some((e) => JSON.stringify(e).includes('finished')) && before.length >= 4,
    'the events of a turn arrive before its response',
  )
  const askIndex = log.indexOf(ask1)
  check(seenAt.get(seqs[0]) < askIndex, 'the user message arrives before approval/ask')

  const lockWhileOpen = findLocks(home)
  check(
    lockWhileOpen.length === 1,
    `one lock file while the session is open (${lockWhileOpen.length})`,
  )
  const childrenBefore = pgrep(['-P', String(child.pid)])

  child.stdin.end()
  const exit = await Promise.race([exited, sleep(15000).then(() => 'timeout')])
  check(exit !== 'timeout' && exit.code === 0, `stdin close exits with 0 (${JSON.stringify(exit)})`)
  await sleep(300)
  check(findLocks(home).length === 0, 'no session lock file is left')
  const alive = childrenBefore.filter((pid) => existsSync(`/proc/${pid}`))
  check(alive.length === 0 && pgrep(['-f', MARKER]).length === 0, 'no child process is left')
  check(
    log.every((m) => typeof m === 'object'),
    `stdout held only protocol JSON (${log.length} lines)`,
  )
  if (stderr.trim() !== '') console.log(`stderr of the server:\n${stderr}`)
}

try {
  await main()
  console.log('E2E PASSED')
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  child?.kill('SIGKILL')
  for (const response of hanging) response.destroy()
  llm.close()
  llm.closeAllConnections()
  rmSync(root, { recursive: true, force: true })
}
