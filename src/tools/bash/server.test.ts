import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { defaultMcpSandbox, type McpSandboxConfig } from '../../core/config.ts'
import type { SandboxBackend, SandboxRequest } from './backend.ts'
import {
  SERVER_DATA_ENV,
  createServerLauncher,
  type ServerLaunch,
  type ServerLauncherOptions,
  type ServerStart,
} from './server.ts'
import { removeTempDirs, tempDir } from './testing.ts'

afterAll(removeTempDirs)

const bwrapWorks =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', 'true'], { stdio: 'ignore' }).status === 0

/**
 * A stand-in for a server: tries what `argv[1]` lists, then answers the first line on its
 * stdin with one line of JSON saying how each attempt went, and exits.
 */
const PROGRAM = `
const fs = require('node:fs')
const http = require('node:http')
const plan = JSON.parse(process.argv[1])
const out = { data: process.env.${SERVER_DATA_ENV}, secret: process.env.WANLI_KEY ?? null, loader: process.env.LD_LIBRARY_PATH ?? null }
for (const [key, path] of Object.entries(plan.write ?? {})) {
  try { fs.writeFileSync(path, 'written'); out[key] = 'written' } catch (error) { out[key] = error.code }
}
for (const [key, path] of Object.entries(plan.read ?? {})) {
  try { out[key] = fs.readFileSync(path, 'utf8') } catch (error) { out[key] = error.code }
}
const fetches = Object.entries(plan.fetch ?? {}).map(([key, url]) => new Promise((done) => {
  const proxy = process.env.HTTP_PROXY
  const target = new URL(proxy ?? url)
  const request = http.request({
    host: target.hostname, port: target.port,
    path: proxy === undefined ? new URL(url).pathname : url,
    headers: { host: new URL(url).host, connection: 'close' },
  }, (response) => {
    let body = ''
    response.on('data', (chunk) => (body += chunk))
    response.on('end', () => { out[key] = response.statusCode + ' ' + body; done() })
  })
  request.on('error', (error) => { out[key] = 'unreachable ' + (error.code ?? error.message); done() })
  request.end()
}))
process.stdin.once('data', async (line) => {
  await Promise.all(fetches)
  process.stdout.write(JSON.stringify({ ...out, heard: String(line).trim() }) + '\\n')
  process.exit(0)
})
`

interface Plan {
  write?: Record<string, string>
  read?: Record<string, string>
  fetch?: Record<string, string>
}

interface Places {
  project: string
  home: string
  userHome: string
  outside: string
}

function places(): Places {
  const made = {
    project: tempDir('wanli-project-'),
    // Not under /tmp, which every sandboxed process gets a private copy of.
    home: tempDir('wanli-home-', process.cwd()),
    userHome: tempDir('wanli-user-'),
    outside: tempDir('wanli-outside-', process.cwd()),
  }
  writeFileSync(join(made.project, 'readme.txt'), 'project file')
  return made
}

function launcherOptions(at: Places, extra: Partial<ServerLauncherOptions> = {}) {
  return {
    sandbox: {},
    projectRoot: at.project,
    home: at.home,
    userHome: at.userHome,
    env: { PATH: process.env.PATH },
    hiddenEnv: ['WANLI_KEY'],
    ...extra,
  } satisfies ServerLauncherOptions
}

function start(at: Places, plan: Plan, sandbox: Partial<McpSandboxConfig> = {}): ServerStart {
  return {
    name: 'files',
    command: process.execPath,
    args: ['-e', PROGRAM, JSON.stringify(plan)],
    env: { PATH: process.env.PATH ?? '', NODE_NO_WARNINGS: '1' },
    cwd: at.project,
    sandbox: { ...defaultMcpSandbox(), ...sandbox },
  }
}

/** Starts what the launcher hands out, says `hello` to it, and returns the line it answers. */
async function converse(launch: ServerLaunch): Promise<Record<string, string | null>> {
  if (!launch.ok) throw new Error(`refused: ${launch.reason}`)
  if (!('command' in launch)) throw new Error('expected a command to start')
  const { command } = launch
  const child = spawn(command.file, command.args, {
    cwd: command.cwd,
    env: command.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += String(chunk)))
  child.stderr.on('data', (chunk) => (stderr += String(chunk)))
  child.stdin.write('hello\n')
  await new Promise((done) => child.on('close', done))
  await launch.release()
  try {
    return JSON.parse(stdout) as Record<string, string | null>
  } catch {
    throw new Error(`the program answered ${JSON.stringify(stdout)}; stderr: ${stderr}`)
  }
}

describe.runIf(bwrapWorks)('a server started in bubblewrap', () => {
  const origins: Server[] = []
  afterEach(() => {
    for (const origin of origins.splice(0)) origin.close()
  })

  async function origin(): Promise<number> {
    const server = createServer((request, response) => {
      response.end(`origin saw ${request.headers.host}`)
    })
    origins.push(server)
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    return (server.address() as { port: number }).port
  }

  it('speaks over stdin and stdout, reads the project, and writes only its own data directory', async () => {
    const at = places()
    const launch = createServerLauncher(launcherOptions(at))
    const dataDir = join(at.home, 'mcp', 'files')

    const answer = await converse(
      await launch(
        start(at, {
          read: { readme: join(at.project, 'readme.txt') },
          write: {
            project: join(at.project, 'made.txt'),
            outside: join(at.outside, 'made.txt'),
            home: join(at.home, 'made.txt'),
            state: join(dataDir, 'state.json'),
            tmp: '/tmp/scratch.txt',
          },
        }),
      ),
    )

    expect(answer).toMatchObject({
      heard: 'hello',
      data: dataDir,
      readme: 'project file',
      project: 'EROFS',
      outside: 'EROFS',
      state: 'written',
      tmp: 'written',
    })
    expect(existsSync(join(at.project, 'made.txt'))).toBe(false)
    expect(existsSync(join(at.outside, 'made.txt'))).toBe(false)
    // Whatever the attempt says, nothing lands in the harness home outside the data directory.
    expect(existsSync(join(at.home, 'made.txt'))).toBe(false)
    expect(existsSync('/tmp/scratch.txt')).toBe(false)
    expect(readFileSync(join(dataDir, 'state.json'), 'utf8')).toBe('written')
  })

  it('finds what it wrote to its data directory when it is started again', async () => {
    const at = places()
    const launch = createServerLauncher(launcherOptions(at))
    const state = join(at.home, 'mcp', 'files', 'state.json')

    await converse(await launch(start(at, { write: { state } })))
    const again = await converse(await launch(start(at, { read: { state } })))

    expect(again.state).toBe('written')
  })

  it('keeps the data directories of two servers apart', async () => {
    const at = places()
    const launch = createServerLauncher(launcherOptions(at))
    const other = join(at.home, 'mcp', 'other')
    mkdirSync(other, { recursive: true })

    const answer = await converse(
      await launch(start(at, { write: { other: join(other, 'made.txt') } })),
    )

    expect(answer.other).not.toBe('written')
    expect(existsSync(join(other, 'made.txt'))).toBe(false)
  })

  it('writes the directories of sandbox.writableRoots, and the project only when it is made writable', async () => {
    const at = places()
    const launch = createServerLauncher(launcherOptions(at))
    const plan: Plan = {
      write: { project: join(at.project, 'made.txt'), outside: join(at.outside, 'made.txt') },
    }

    const rooted = await converse(await launch(start(at, plan, { writableRoots: [at.outside] })))
    expect(rooted).toMatchObject({ project: 'EROFS', outside: 'written' })

    const open = await converse(await launch(start(at, plan, { projectWritable: true })))
    expect(open).toMatchObject({ project: 'written', outside: 'EROFS' })
  })

  it('hides credential paths of the user unless sandbox.readableRoots names them', async () => {
    const at = places()
    mkdirSync(join(at.userHome, '.ssh'))
    writeFileSync(join(at.userHome, '.ssh', 'id_test'), 'ssh-secret')
    const launch = createServerLauncher(launcherOptions(at))
    const plan: Plan = { read: { key: join(at.userHome, '.ssh', 'id_test') } }

    expect((await converse(await launch(start(at, plan)))).key).not.toBe('ssh-secret')
    const shown = await converse(
      await launch(start(at, plan, { readableRoots: [join(at.userHome, '.ssh')] })),
    )
    expect(shown.key).toBe('ssh-secret')
  })

  it('has no network by default and the host network with sandbox.network', async () => {
    const at = places()
    const port = await origin()
    const launch = createServerLauncher(launcherOptions(at))
    const plan: Plan = { fetch: { local: `http://127.0.0.1:${port}/` } }

    expect((await converse(await launch(start(at, plan)))).local).toMatch(/^unreachable/)
    const online = await converse(await launch(start(at, plan, { network: true })))
    expect(online.local).toBe(`200 origin saw 127.0.0.1:${port}`)
  })

  it('reaches only the hosts of sandbox.allowedDomains, through the proxy, for as long as it runs', async () => {
    const at = places()
    const port = await origin()
    let closed = 0
    const launch = createServerLauncher(
      launcherOptions(at, {
        egress: {
          lookup: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
          dial: () =>
            new Promise((done, fail) => {
              const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true })
              socket.once('connect', () => done(socket))
              socket.once('error', fail)
              socket.once('close', () => (closed += 1))
            }),
        },
      }),
    )

    const answer = await converse(
      await launch(
        start(
          at,
          {
            fetch: {
              allowed: 'http://ok.example/',
              denied: 'http://evil.test/',
              direct: `http://127.0.0.1:${port}/`,
            },
          },
          { allowedDomains: ['ok.example'] },
        ),
      ),
    )

    expect(answer.allowed).toBe('200 origin saw ok.example')
    expect(answer.denied).toMatch(/^403 /)
    // NO_PROXY keeps loopback off the proxy, and loopback in the sandbox is not the host's.
    expect(closed).toBe(1)
  })

  it('refuses an entry of sandbox.allowedDomains it cannot filter by', async () => {
    const at = places()
    const launch = createServerLauncher(launcherOptions(at))

    const refused = await launch(start(at, {}, { allowedDomains: ['http://not a host/'] }))

    expect(refused).toEqual({
      ok: false,
      reason: expect.stringContaining('sandbox.allowedDomains cannot be applied'),
    })
  })

  it('does not hand the server the variables the harness hides', async () => {
    const at = places()
    const launch = createServerLauncher(
      launcherOptions(at, { env: { PATH: process.env.PATH, WANLI_KEY: 'secret' } }),
    )

    expect((await converse(await launch(start(at, {})))).secret).toBeNull()
  })
  it('starts a server whose own PATH has none of the programs the sandbox is checked with', async () => {
    const at = places()
    const launch = createServerLauncher(launcherOptions(at))
    const request = { ...start(at, {}), env: { PATH: join(at.project, 'bin') } }

    expect((await converse(await launch(request))).heard).toBe('hello')
  })

  it('sets what steers the loader for the server only, not for the sandbox program on the host', async () => {
    const at = places()
    const launch = createServerLauncher(launcherOptions(at))
    const request = start(at, {})
    request.env.LD_LIBRARY_PATH = './lib'

    const launched = await launch(request)

    if (!launched.ok || !('command' in launched)) throw new Error('expected a command to start')
    expect(launched.command.env).not.toHaveProperty('LD_LIBRARY_PATH')
    expect((await converse(launched)).loader).toBe('./lib')
  })

  it.skipIf(process.platform === 'win32')(
    'keeps the data directory closed to other users of the machine',
    async () => {
      const at = places()
      await createServerLauncher(launcherOptions(at))(start(at, {}))
      expect(statSync(join(at.home, 'mcp', 'files')).mode & 0o077).toBe(0)
    },
  )
})

describe('a server that cannot be confined', () => {
  const request = (): ServerStart => start(places(), {})

  it('is refused where bubblewrap is missing', async () => {
    const at = places()
    const launch = createServerLauncher(
      launcherOptions(at, { platform: 'linux', bwrapPath: join(at.project, 'no-bwrap-here') }),
    )
    expect(await launch(start(at, {}))).toEqual({
      ok: false,
      reason: expect.stringMatching(/not installed/),
    })
  })

  it.each(['darwin', 'win32', 'freebsd'])(
    'is refused on %s without a sandbox',
    async (platform) => {
      const at = places()
      const launch = createServerLauncher(launcherOptions(at, { platform }))
      const refused = await launch(start(at, {}))
      expect(refused.ok).toBe(false)
    },
  )

  function backend(extra: Partial<SandboxBackend>): SandboxBackend & { wrapped: number } {
    const fake = {
      name: 'fake',
      wrapped: 0,
      probe: () => Promise.resolve({ ok: true as const }),
      wrap: () => {
        fake.wrapped += 1
        return Promise.resolve({ ok: true as const, file: '/bin/true', args: [], env: {} })
      },
      ...extra,
    }
    return fake
  }

  it('is refused when the start-up check of the sandbox fails, without starting anything', async () => {
    const fake = backend({ probe: () => Promise.resolve({ ok: false, reason: 'no namespaces' }) })
    const launch = createServerLauncher(launcherOptions(places(), { backend: fake }))
    expect(await launch(request())).toEqual({ ok: false, reason: 'no namespaces' })
    expect(fake.wrapped).toBe(0)
  })

  it('is refused rather than started without the network it was promised', async () => {
    const probed = backend({
      probe: () => Promise.resolve({ ok: true, networkOff: 'the proxy is out of reach' }),
    })
    const launch = createServerLauncher(launcherOptions(places(), { backend: probed }))
    expect(await launch(request())).toEqual({
      ok: false,
      reason: 'sandbox.allowedDomains cannot be applied: the proxy is out of reach',
    })
    expect(probed.wrapped).toBe(0)

    let finished = 0
    const late = backend({
      wrap: () =>
        Promise.resolve({
          ok: true,
          file: '/bin/true',
          args: [],
          env: {},
          networkOff: 'the proxy could not start',
          network: {
            finish: () => {
              finished += 1
              return Promise.resolve([])
            },
          },
        }),
    })
    const second = createServerLauncher(launcherOptions(places(), { backend: late }))
    expect(await second(request())).toEqual({
      ok: false,
      reason: 'sandbox.allowedDomains cannot be applied: the proxy could not start',
    })
    expect(finished).toBe(1)
  })

  it('is refused when the sandbox fails while it is set up', async () => {
    const throwing = backend({ wrap: () => Promise.reject(new Error('boom')) })
    const launch = createServerLauncher(launcherOptions(places(), { backend: throwing }))
    expect(await launch(request())).toEqual({
      ok: false,
      reason: 'the sandbox could not be set up (boom)',
    })
  })

  it('is refused under a name that could leave the data directory', async () => {
    const fake = backend({})
    const at = places()
    const launch = createServerLauncher(launcherOptions(at, { backend: fake }))
    expect((await launch({ ...start(at, {}), name: '../escape' })).ok).toBe(false)
    expect(fake.wrapped).toBe(0)
    expect(existsSync(join(at.home, 'escape'))).toBe(false)
  })

  it('is refused with a relative writable or readable root', async () => {
    const fake = backend({})
    const at = places()
    const launch = createServerLauncher(launcherOptions(at, { backend: fake }))
    expect(await launch(start(at, {}, { writableRoots: ['relative/dir'] }))).toEqual({
      ok: false,
      reason: 'sandbox.writableRoots entry "relative/dir" is not an absolute path',
    })
    expect(fake.wrapped).toBe(0)
  })
})

describe('what the sandbox is asked for', () => {
  function recording(): { backend: SandboxBackend; requests: SandboxRequest[]; envs: object[] } {
    const requests: SandboxRequest[] = []
    const envs: object[] = []
    return {
      requests,
      envs,
      backend: {
        name: 'fake',
        probe: () => Promise.resolve({ ok: true }),
        wrap: (request, _cwd, command) => {
          requests.push(request)
          envs.push(command.env)
          return Promise.resolve({ ok: true, file: '/bin/true', args: [], env: command.env })
        },
      },
    }
  }

  it('is a read-only project, no network and the data directory of the server, by default', async () => {
    const at = places()
    const seen = recording()
    const launch = createServerLauncher(launcherOptions(at, { backend: seen.backend }))

    await launch(start(at, {}))

    const dataDir = join(at.home, 'mcp', 'files')
    expect(seen.requests[0]?.layout).toMatchObject({
      sandbox: {
        mode: 'workspace-write',
        network: false,
        allowedDomains: [],
        writableRoots: [],
        readableRoots: [],
      },
      projectRoot: at.project,
      projectReadOnly: true,
      privateDir: dataDir,
    })
    expect(seen.requests[0]?.hiddenEnv).toEqual(['WANLI_KEY'])
    expect(seen.envs[0]).toMatchObject({ [SERVER_DATA_ENV]: dataDir })
    expect(existsSync(dataDir)).toBe(true)
  })

  it('leaves the allowlist out when the server has the full network', async () => {
    const at = places()
    const seen = recording()
    const launch = createServerLauncher(launcherOptions(at, { backend: seen.backend }))

    await launch(start(at, {}, { network: true, allowedDomains: ['ok.example'] }))

    expect(seen.requests[0]?.layout.sandbox).toMatchObject({ network: true, allowedDomains: [] })
  })

  it('uses the process a backend starts itself, where it does not hand out a command', async () => {
    const at = places()
    const process_ = {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: null,
      exited: new Promise<string>(() => undefined),
      kill: () => undefined,
    }
    const launch = createServerLauncher(
      launcherOptions(at, {
        backend: {
          name: 'fake',
          probe: () => Promise.resolve({ ok: true }),
          wrap: () => Promise.reject(new Error('must not be asked for a command')),
          serve: () => Promise.resolve({ ok: true, process: process_ }),
        },
      }),
    )

    expect(await launch(start(at, {}))).toEqual({ ok: true, process: process_ })
  })
})
