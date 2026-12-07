import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, describe, expect, it } from 'vitest'
import { defaultMcpSandbox, type McpSandboxConfig } from '../../core/config.ts'
import {
  quoteWindowsArg,
  resolveNative,
  type MxcProcess,
  type MxcRequest,
  type MxcSdk,
} from './mxc.ts'
import { acknowledgeNativeSandbox } from './mxc-ack.ts'
import { SERVER_DATA_ENV, createServerLauncher, type ServerLaunch } from './server.ts'
import { removeTempDirs, tempDir } from './testing.ts'

afterAll(removeTempDirs)

const dir = (prefix?: string): string => resolveNative(tempDir(prefix))

interface Fake extends MxcSdk {
  /** Requests that were not part of the start-up check. */
  servers: MxcRequest[]
  kills: number
}

/** An SDK whose containers pass the start-up check; any other container echoes its input until killed. */
function fakeSdk(extra: { noInput?: boolean } = {}): Fake {
  const fake: Fake = {
    servers: [],
    kills: 0,
    probe: () => ({
      tier: 'base-container',
      warnings: [],
      probes: { baseContainerSupportsDenyPaths: true },
    }),
    spawn(request) {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      let finish: (result: { exitCode: number; timedOut: boolean }) => void = () => undefined
      const done = new Promise<{ exitCode: number; timedOut: boolean }>((resolve) => {
        finish = resolve
      })
      const end = (exitCode: number): void => {
        stdout.end()
        stderr.end()
        finish({ exitCode, timedOut: false })
      }
      const kill = (): void => {
        fake.kills += 1
        end(-1)
      }
      const file = /-File "([^"]+)"/.exec(request.command)?.[1]
      if (file !== undefined) {
        const script = readFileSync(file, 'utf8')
        const nonce = /WANLI-PROBE-DONE ([0-9a-f]+)/.exec(script)?.[1]
        if (nonce !== undefined) {
          stdout.write(`WANLI-PROBE-DONE ${nonce}\n`)
          setImmediate(() => end(0))
        } else {
          stdout.write('WANLI-READY\n')
        }
        return Promise.resolve({
          standardOutput: stdout,
          standardError: stderr,
          wait: () => done,
          kill,
        })
      }
      fake.servers.push(request)
      const stdin = new PassThrough()
      stdin.on('data', (chunk: Buffer) => {
        const text = String(chunk)
        if (text.startsWith('exit')) return end(7)
        stdout.write(`heard ${text}`)
      })
      const process: MxcProcess = {
        standardInput: extra.noInput === true ? null : stdin,
        standardOutput: stdout,
        standardError: stderr,
        wait: () => done,
        kill,
      }
      return Promise.resolve(process)
    },
  }
  return fake
}

function setup(sdk: MxcSdk, acknowledged = true) {
  const project = dir('wanli-project-')
  const home = dir('wanli-home-')
  const tools = dir('wanli-tools-')
  writeFileSync(join(tools, 'server.exe'), '')
  writeFileSync(join(tools, 'script.cmd'), '')
  if (acknowledged) acknowledgeNativeSandbox(home)
  const launch = createServerLauncher({
    sandbox: { windows: 'mxc' },
    platform: 'win32',
    projectRoot: project,
    home,
    userHome: dir('wanli-user-'),
    env: { LOCALAPPDATA: join(project, 'appdata') },
    hiddenEnv: ['WANLI_KEY'],
    mxc: {
      load: () => Promise.resolve(sdk),
      nodeVersion: '24.23.0',
      powershell: process.execPath,
      tmpDir: dir('wanli-mxc-test-'),
    },
  })
  const start = (
    command: string,
    sandbox: Partial<McpSandboxConfig> = {},
    args: string[] = [],
    path?: string,
    given: Record<string, string> = {},
  ) =>
    launch({
      name: 'files',
      command,
      args,
      env: {
        LOCALAPPDATA: join(project, 'appdata'),
        ...(path !== undefined ? { PATH: path } : {}),
        ...given,
      },
      cwd: project,
      sandbox: { ...defaultMcpSandbox(), ...sandbox },
    })
  return { project, home, tools, start }
}

function confined(launch: ServerLaunch) {
  if (!launch.ok) throw new Error(`refused: ${launch.reason}`)
  if (!('process' in launch)) throw new Error('expected a started process')
  return launch.process
}

const line = (stream: NodeJS.ReadableStream): Promise<string> =>
  new Promise((done) => stream.once('data', (chunk: Buffer) => done(String(chunk))))

describe('a server started in the native sandbox', () => {
  it('runs in a container that can read the project and write only its data directory', async () => {
    const sdk = fakeSdk()
    const { project, home, tools, start } = setup(sdk)
    const program = join(tools, 'server.exe')

    const server = confined(await start(program, {}, ['--root', 'a b', 'say "hi"']))

    server.stdin.write('hello\n')
    expect(await line(server.stdout)).toBe('heard hello\n')
    const request = sdk.servers[0] as MxcRequest
    const data = join(home, 'mcp', 'files')
    expect(request.command).toBe(`${program} --root "a b" "say \\"hi\\""`)
    expect(request.timeoutMs).toBeUndefined()
    expect(request.environment[SERVER_DATA_ENV]).toBe(data)
    expect(request.filesystem.readwritePaths).toContain(data)
    expect(request.filesystem.readwritePaths).not.toContain(project)
    expect(request.filesystem.readonlyPaths).toContain(project)
    expect(request.filesystem.readonlyPaths).toContain(tools)
    expect(request.filesystem.deniedPaths).toContain(home)
    expect(request.network.egress.default).toBe('deny')
    expect(existsSync(data)).toBe(true)

    server.kill()
    expect(await server.exited).toMatch(/exited with code -1/)
    expect(sdk.kills).toBeGreaterThan(0)
  })

  it('opens the project and the network only where the server is configured so', async () => {
    const sdk = fakeSdk()
    const { project, tools, start } = setup(sdk)
    const extra = dir('wanli-extra-')

    confined(
      await start(join(tools, 'server.exe'), {
        projectWritable: true,
        network: true,
        writableRoots: [extra],
      }),
    ).kill()

    const request = sdk.servers[0] as MxcRequest
    expect(request.filesystem.readwritePaths).toEqual(expect.arrayContaining([project, extra]))
    expect(request.network.egress.default).toBe('allow')
  })

  it('leaves a program inside a writable project writable around it', async () => {
    const sdk = fakeSdk()
    const { project, start } = setup(sdk)
    mkdirSync(join(project, 'bin'))
    writeFileSync(join(project, 'bin', 'server.exe'), '')

    confined(await start(join(project, 'bin', 'server.exe'), { projectWritable: true })).kill()

    const request = sdk.servers[0] as MxcRequest
    expect(request.filesystem.readwritePaths).toContain(project)
    expect(request.filesystem.readonlyPaths).not.toContain(join(project, 'bin'))
  })

  it('finds a bare name in the first directory of PATH that has it, whatever its extension', async () => {
    const sdk = fakeSdk()
    const { start } = setup(sdk)
    const first = dir('wanli-first-')
    const later = dir('wanli-later-')
    // PATHEXT tries .COM before .EXE; the directory still decides.
    writeFileSync(join(first, 'server.EXE'), '')
    writeFileSync(join(later, 'server.COM'), '')

    confined(await start('server', {}, [], `${first};${later}`)).kill()

    expect((sdk.servers[0] as MxcRequest).command).toBe(join(first, 'server.EXE'))
  })

  it('hands the server a variable the harness hides when its own env sets it', async () => {
    const sdk = fakeSdk()
    const { tools, start } = setup(sdk)

    confined(
      await start(join(tools, 'server.exe'), {}, [], undefined, { wanli_key: 'for this server' }),
    ).kill()

    expect((sdk.servers[0] as MxcRequest).environment.wanli_key).toBe('for this server')
  })

  it('says how the container ended when the server exits by itself', async () => {
    const { tools, start } = setup(fakeSdk())
    const server = confined(await start(join(tools, 'server.exe')))
    server.stdin.write('exit\n')
    expect(await server.exited).toBe('the server process exited with code 7')
  })

  it('is refused, and nothing is started, when anything it needs is missing', async () => {
    const cases: [RegExp, (made: ReturnType<typeof setup>) => Promise<ServerLaunch>, boolean?][] = [
      [/not been acknowledged/, ({ tools, start }) => start(join(tools, 'server.exe')), false],
      [/was not found/, ({ tools, start }) => start(join(tools, 'missing.exe'))],
      [/was not found/, ({ start }) => start('no-such-program')],
      [/is a script/, ({ tools, start }) => start(join(tools, 'script.cmd'))],
      [
        /allowedDomains cannot be applied/,
        ({ tools, start }) => start(join(tools, 'server.exe'), { allowedDomains: ['example.com'] }),
      ],
      [
        /must stay read-only/,
        ({ tools, home, start }) => start(join(tools, 'server.exe'), { writableRoots: [home] }),
      ],
    ]
    for (const [reason, attempt, acknowledged] of cases) {
      const sdk = fakeSdk()
      const launch = await attempt(setup(sdk, acknowledged ?? true))
      expect(launch).toMatchObject({ ok: false, reason: expect.stringMatching(reason) })
      expect(sdk.servers).toEqual([])
    }
  })

  it('is refused and killed when the container gives it no input to be spoken to over', async () => {
    const sdk = fakeSdk({ noInput: true })
    const { tools, start } = setup(sdk)
    const launch = await start(join(tools, 'server.exe'))
    expect(launch).toMatchObject({ ok: false, reason: expect.stringMatching(/no input or output/) })
    expect(sdk.kills).toBeGreaterThan(0)
  })
})

describe('an argument on a Windows command line', () => {
  it.each([
    ['plain', 'plain'],
    ['', '""'],
    ['a b', '"a b"'],
    ['say "hi"', '"say \\"hi\\""'],
    ['C:\\dir\\', 'C:\\dir\\'],
    ['C:\\my dir\\', '"C:\\my dir\\\\"'],
    ['a\\"b', '"a\\\\\\"b"'],
  ])('%j is written as %s', (arg, quoted) => {
    expect(quoteWindowsArg(arg)).toBe(quoted)
  })
})

/** Runs only where `WANLI_MXC_REAL=1` says the host has a real MXC process container. */
const real = process.env.WANLI_MXC_REAL === '1'
const SLOW = 240_000

const PROGRAM = `
const fs = require('node:fs')
const plan = JSON.parse(process.argv[2])
const out = { data: process.env.${SERVER_DATA_ENV}, secret: process.env.WANLI_TEST_SECRET ?? null }
for (const [key, path] of Object.entries(plan.write)) {
  try { fs.writeFileSync(path, 'written'); out[key] = 'written' } catch (error) { out[key] = 'refused' }
}
for (const [key, path] of Object.entries(plan.read)) {
  try { out[key] = fs.readFileSync(path, 'utf8') } catch (error) { out[key] = 'refused' }
}
process.stdin.on('data', (chunk) => {
  const heard = String(chunk).trim()
  if (heard === 'exit') process.exit(5)
  process.stdout.write(JSON.stringify({ ...out, heard }) + '\\n')
})
`

describe.runIf(real)('a server in the real MXC process container', () => {
  it(
    'is spoken to over stdio, reads the project, writes only its data directory, and is killed',
    async () => {
      const project = dir('wanli-project-')
      const home = dir('wanli-home-')
      const outside = dir('wanli-outside-')
      acknowledgeNativeSandbox(home)
      mkdirSync(join(project, 'server'))
      const script = join(project, 'server', 'main.cjs')
      writeFileSync(script, PROGRAM)
      writeFileSync(join(project, 'readme.txt'), 'project file')
      writeFileSync(join(outside, 'secret.txt'), 'outside-secret')
      const data = join(home, 'mcp', 'files')
      const plan = {
        write: {
          inProject: join(project, 'new.txt'),
          inData: join(data, 'kept.txt'),
          outside: join(outside, 'new.txt'),
        },
        read: {
          readProject: join(project, 'readme.txt'),
          readOutside: join(outside, 'secret.txt'),
        },
      }
      const env: Record<string, string> = {}
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && key.toUpperCase() !== 'WANLI_TEST_SECRET') env[key] = value
      }
      const launch = createServerLauncher({
        sandbox: { windows: 'mxc' },
        projectRoot: project,
        home,
        env: process.env,
        hiddenEnv: ['WANLI_TEST_SECRET'],
      })
      const start = () =>
        launch({
          name: 'files',
          command: 'node',
          // Node resolves the real path of a script from the drive root down, which a container may not look at.
          args: ['--preserve-symlinks', '--preserve-symlinks-main', script, JSON.stringify(plan)],
          env,
          cwd: project,
          sandbox: defaultMcpSandbox(),
        })

      const server = confined(await start())
      let stderr = ''
      server.stderr?.on('data', (chunk: Buffer) => (stderr += String(chunk)))
      server.stdin.write('hello\n')
      const answer = await Promise.race([
        line(server.stdout),
        server.exited.then((how) => {
          throw new Error(`${how}: ${stderr}`)
        }),
      ])
      expect(JSON.parse(answer)).toEqual({
        data,
        secret: null,
        inProject: 'refused',
        inData: 'written',
        outside: 'refused',
        readProject: 'project file',
        readOutside: 'refused',
        heard: 'hello',
      })
      expect(readFileSync(join(data, 'kept.txt'), 'utf8')).toBe('written')
      expect(existsSync(join(project, 'new.txt'))).toBe(false)
      expect(existsSync(join(outside, 'new.txt'))).toBe(false)

      server.stdin.write('exit\n')
      expect(await server.exited).toBe('the server process exited with code 5')

      const again = confined(await start())
      const started = Date.now()
      again.kill()
      expect(await again.exited).toMatch(/the server process/)
      expect(Date.now() - started).toBeLessThan(30_000)
    },
    SLOW,
  )
})
