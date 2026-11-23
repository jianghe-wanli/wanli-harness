#!/usr/bin/env node
// Manual end-to-end check of the main process on Linux; not part of `npm run check`.
//   npm run build && node src/main/testing/e2e.mjs        (needs an X display, bwrap, rg)
// Starts the built app on a stub page that calls every DesktopApi method,
// with fake-serve.mjs in place of `wanli serve`, and prints what happened.
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const desktop = join(here, '..', '..', '..')
const electron = createRequire(join(desktop, 'package.json'))('electron')
const temp = mkdtempSync(join(tmpdir(), 'wanli-e2e-'))
const project = join(temp, 'project one')
const home = join(temp, 'home')
const userData = join(temp, 'user-data')
for (const dir of [project, home, userData]) mkdirSync(dir)
// Not a real key: only its absence from files, arguments and output is checked.
const key = `e2e-placeholder-${Date.now()}`

const fakeServes = () => {
  try {
    return execFileSync('pgrep', ['-f', `${join(here, 'fake-serve.mjs')} serve --mode`], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter((line) => line !== '')
  } catch {
    return []
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let report
let aliveBeforeClose
let finished
const done = new Promise((resolve) => (finished = resolve))
const server = createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = Buffer.concat(chunks).toString()
  if (request.method === 'GET' && request.url === '/key') {
    response.setHeader('cache-control', 'no-store')
    response.end(key)
    return
  }
  if (request.method === 'GET') {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(readFileSync(join(here, 'e2e-page.html')))
    return
  }
  if (request.url === '/progress') {
    if (process.env.E2E_VERBOSE === '1') console.error(body)
  } else if (request.url === '/result') {
    report = JSON.parse(body)
    if (report.fatal !== undefined) finished()
  } else if (request.url === '/go') {
    aliveBeforeClose = fakeServes().length
  }
  response.end('ok')
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const env = {
  ...process.env,
  HOME: home,
  XAUTHORITY: process.env.XAUTHORITY ?? join(process.env.HOME ?? '', '.Xauthority'),
  ELECTRON_RENDERER_URL: `http://127.0.0.1:${port}/`,
  WANLI_DESKTOP_HARNESS_ENTRY: join(here, 'fake-serve.mjs'),
  WANLI_DESKTOP_NODE: process.execPath,
  E2E_PICK_FOLDER: project,
}
const app = spawn(
  electron,
  [join(here, 'e2e-main.mjs'), `--user-data-dir=${userData}`, ...process.argv.slice(2)],
  {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)
let output = ''
app.stdout.on('data', (chunk) => (output += chunk))
app.stderr.on('data', (chunk) => (output += chunk))
const exited = new Promise((resolve) => app.on('exit', (code, signal) => resolve({ code, signal })))
const timeout = sleep(120_000).then(() => 'timeout')
const outcome = await Promise.race([exited, done, timeout])
if (outcome === 'timeout' || outcome === undefined) app.kill('SIGKILL')
await sleep(500)
server.close()

const failures = []
// Without a keyring the key must be refused; with one it must be stored. Both are right.
const expectRefused = /refused|invalid/
for (const entry of report?.steps ?? []) {
  const shouldFail = expectRefused.test(entry.name)
  const mark = entry.ok === !shouldFail || entry.name === 'setApiKey' ? 'PASS' : 'FAIL'
  if (mark === 'FAIL') failures.push(entry.name)
  const shown = entry.ok ? JSON.stringify(entry.value) : entry.error
  console.log(`${mark} ${entry.name}: ${String(shown).slice(0, 300)}`)
}
const check = (name, ok, detail = '') => {
  if (!ok) failures.push(name)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : `: ${detail}`}`)
}
const files = (dir) =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
const leaks = [...files(userData), ...files(home)].filter((file) => {
  try {
    return readFileSync(file).includes(key)
  } catch {
    return false
  }
})
const step = (name) => report?.steps?.find((entry) => entry.name === name)
const warnings = step('connect')?.value?.info?.warnings ?? []
const keyStored = step('setApiKey')?.ok === true
check(
  keyStored
    ? 'harness got the key through its environment'
    : 'harness got no key (none could be stored)',
  warnings.includes(keyStored ? `key=present:${key.length}` : 'key=absent'),
  warnings.join(' | '),
)
const argvLine = warnings.find((warning) => warning.startsWith('argv=')) ?? ''
check(
  'provider address and key variable name are arguments of the harness',
  argvLine.includes('--base-url http://127.0.0.1:9/v1') &&
    argvLine.includes('--api-key-env WANLI_DESKTOP_API_KEY') === keyStored &&
    !argvLine.includes(key),
  argvLine,
)
check('page finished', report !== undefined && report.fatal === undefined, report?.fatal ?? '')
check('unsubscribed listener got nothing', report?.ignored === 0)
check('messages', (report?.messages?.length ?? 0) > 0, `${report?.messages?.length} received`)
check(
  'one harness process alive before the window closed',
  aliveBeforeClose === 1,
  String(aliveBeforeClose),
)
check('app exited by itself', typeof outcome === 'object', JSON.stringify(outcome))
check('no harness process left after exit', fakeServes().length === 0)
check('key not in any file of user data or home', leaks.length === 0, leaks.join(', '))
check(
  'key not in app output or page results',
  !output.includes(key) && !JSON.stringify(report ?? {}).includes(key),
)
if (output.trim() !== '') console.log(`--- app output ---\n${output.trim()}`)
rmSync(temp, { recursive: true, force: true })
console.log(failures.length === 0 ? 'ALL PASSED' : `FAILED: ${failures.join('; ')}`)
process.exit(failures.length === 0 ? 0 : 1)
