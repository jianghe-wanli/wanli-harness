import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SandboxConfig } from '../../core/config.ts'
import { createBubblewrapBackend, type SandboxBackend } from './backend.ts'
import { sandboxStatus, type BashToolOptions } from './index.ts'
import { baseOptions, removeTempDirs, run, tempDir } from './testing.ts'
import { backendStatus, bashTool } from './tool.ts'
import type { WslHost } from './wsl.ts'

afterAll(removeTempDirs)

const workspaceWrite: SandboxConfig = {
  mode: 'workspace-write',
  network: false,
  writableRoots: [],
  readableRoots: [],
  allowedDomains: [],
}

const status = await sandboxStatus(baseOptions(tempDir(), { sandbox: workspaceWrite }))
const probe = { ...status, active: status.active && status.backend === 'bubblewrap' }
// The stand-in for bubblewrap answers a check that reads Linux's /proc.
const linux = process.platform === 'linux'
removeTempDirs()

/** Outside the project and outside /tmp, which the sandbox replaces with a private one. */
function visibleOutsideDir(): string {
  const nodeModules = join(process.cwd(), 'node_modules')
  return tempDir('.wsl-', existsSync(nodeModules) ? nodeModules : process.cwd())
}

/**
 * A stand-in for WSL interop, built from the same parts: a unix socket in an
 * interop directory, served from outside the sandbox (the "Windows side"), and
 * a `cmd.exe` that, like WSL's /init, connects to `$WSL_INTEROP` or else to
 * the socket it finds in that directory, and succeeds only if it gets through.
 */
interface FakeWsl {
  host: WslHost
  socket: string
  /** How many times the "Windows side" was reached. */
  launches(): number
  close(): Promise<void>
}

async function fakeWsl(): Promise<FakeWsl> {
  const outside = visibleOutsideDir()
  const interopDir = join(outside, 'WSL')
  mkdirSync(interopDir)
  const socket = join(interopDir, '8_interop')
  let launches = 0
  const server: Server = createServer((connection) => {
    launches += 1
    connection.end('started on windows\n')
  })
  await new Promise<void>((done) => server.listen(socket, done))

  const client = `
    const fs = require('node:fs'), net = require('node:net'), path = require('node:path')
    const dir = ${JSON.stringify(interopDir)}
    let target = process.env.WSL_INTEROP
    if (!target) {
      try { target = fs.readdirSync(dir).filter((n) => n.endsWith('_interop')).map((n) => path.join(dir, n))[0] } catch {}
    }
    if (!target) { console.error('no interop socket'); process.exit(1) }
    net.connect(target).on('data', (d) => process.stdout.write(d)).on('error', (e) => { console.error(e.code); process.exit(1) })
  `
  const windows = join(outside, 'c', 'Windows', 'System32')
  mkdirSync(windows, { recursive: true })
  const cmd = join(windows, 'cmd.exe')
  writeFileSync(
    cmd,
    `#!/bin/sh\nexec '${process.execPath}' -e '${client.replace(/'/g, `'\\''`)}'\n`,
  )
  chmodSync(cmd, 0o755)

  return {
    host: { interopDir, windowsExecutables: [cmd] },
    socket,
    launches: () => launches,
    close: () => new Promise((done) => server.close(() => done())),
  }
}

describe.skipIf(!probe.active)('WSL interop is out of reach in the sandbox', () => {
  let wsl: FakeWsl
  beforeAll(async () => {
    wsl = await fakeWsl()
  })
  afterAll(() => wsl.close())

  function setup(
    network: boolean,
    host: WslHost = wsl.host,
    mode: SandboxConfig['mode'] = 'workspace-write',
  ): { root: string; options: BashToolOptions; backend: SandboxBackend } {
    const root = tempDir()
    const options = baseOptions(root, {
      sandbox: { mode, network, writableRoots: [], readableRoots: [], allowedDomains: [] },
      env: {
        PATH: process.env.PATH,
        HOME: join(root, 'no-such-home'),
        WSL_INTEROP: wsl.socket,
        WSLENV: 'FOO/p',
      },
    })
    return { root, options, backend: createBubblewrapBackend({ wsl: () => host }) }
  }

  const attempts = (): string =>
    [
      `echo "interop=\${WSL_INTEROP-unset} wslenv=\${WSLENV-unset}"`,
      `echo "entries=$(ls -A '${wsl.host.interopDir}' | wc -l)"`,
      `'${wsl.host.windowsExecutables[0]}' /c echo hi; echo "implicit=$?"`,
      `WSL_INTEROP='${wsl.socket}' '${wsl.host.windowsExecutables[0]}' /c echo hi; echo "explicit=$?"`,
      `touch '${wsl.host.interopDir}/mine' 2>&1; echo "touch=$?"`,
    ].join('\n')

  it('lets an unconfined command reach it, so the stand-in is a real hole', async () => {
    const { root, options } = setup(true, wsl.host, 'off')
    const before = wsl.launches()
    const result = await run(bashTool(options, createBubblewrapBackend()), root, {
      command: attempts(),
    })
    expect(result.content).toContain(`interop=${wsl.socket} wslenv=FOO/p`)
    expect(result.content).toContain('started on windows')
    expect(result.content).toContain('implicit=0')
    expect(wsl.launches()).toBe(before + 2)
  })

  it.each([
    { network: true, mode: 'workspace-write' as const },
    { network: false, mode: 'workspace-write' as const },
    { network: true, mode: 'read-only' as const },
  ])('blocks it with sandbox.network $network in $mode mode', async ({ network, mode }) => {
    const { root, options, backend } = setup(network, wsl.host, mode)
    expect(await backendStatus(options, backend)).toEqual({ active: true, backend: 'bubblewrap' })
    const before = wsl.launches()
    const result = await run(bashTool(options, backend), root, { command: attempts() })
    expect(result.content).toContain('interop=unset wslenv=unset')
    expect(result.content).toContain('entries=0')
    expect(result.content).toContain('implicit=1')
    expect(result.content).toContain('explicit=1')
    expect(result.content).toContain('touch=1')
    expect(result.content).not.toContain('started on windows')
    expect(wsl.launches()).toBe(before)
  })

  it('refuses to run anything when a Windows program still starts inside the sandbox', async () => {
    // The host is described with the wrong directory, so the real sockets stay visible.
    const elsewhere = join(visibleOutsideDir(), 'WSL')
    mkdirSync(elsewhere)
    const { root, options, backend } = setup(true, { ...wsl.host, interopDir: elsewhere })
    const status = await backendStatus(options, backend)
    expect(status.active).toBe(false)
    expect(status.reason).toMatch(/this host is WSL.*cmd\.exe started from inside the sandbox/s)

    const tool = bashTool(options, backend)
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await run(tool, root, { command: 'touch ran; echo ran' })
      expect(result.isError).toBe(true)
      expect(result.content).toMatch(/was not run.*started from inside the sandbox/s)
    }
    expect(existsSync(join(root, 'ran'))).toBe(false)
  })

  it('leaves the interop variables alone on a host that is not WSL', async () => {
    const { root, options } = setup(true)
    const tool = bashTool(options, createBubblewrapBackend({ wsl: () => undefined }))
    const result = await run(tool, root, { command: 'echo "$WSL_INTEROP $WSLENV"' })
    expect(result.content).toContain(`${wsl.socket} FOO/p`)
  })

  it('still works from a project on a mounted drive next to the interop directory', async () => {
    const drive = join(visibleOutsideDir(), 'mnt', 'c', 'project')
    mkdirSync(drive, { recursive: true })
    const options = baseOptions(drive, { sandbox: { ...workspaceWrite, network: true } })
    const tool = bashTool(options, createBubblewrapBackend({ wsl: () => wsl.host }))
    const result = await run(tool, drive, { command: 'echo data > file && cat file' })
    expect(result.isError).toBeUndefined()
    expect(result.content).toContain('data')
  })
})

describe.runIf(linux)('WSL interop check fails closed (no bubblewrap needed)', () => {
  /**
   * Stands in for a bubblewrap that "works" by running the command unconfined. The check of
   * what a command holds cannot pass outside a sandbox, so it is answered instead of run.
   */
  function passthroughBwrap(): string {
    const file = join(tempDir(), 'bwrap')
    writeFileSync(
      file,
      '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\ncase "$3" in *"kernel settings"*) exit 0 ;; esac\nexec "$@"\n',
    )
    chmodSync(file, 0o755)
    return file
  }

  function setup(host: WslHost): {
    root: string
    options: BashToolOptions
    backend: SandboxBackend
  } {
    const root = tempDir()
    const options = baseOptions(root, { sandbox: { ...workspaceWrite } })
    const backend = createBubblewrapBackend({ bwrapPath: passthroughBwrap(), wsl: () => host })
    return { root, options, backend }
  }

  async function expectRefused(host: WslHost, reason: RegExp): Promise<void> {
    const { root, options, backend } = setup(host)
    const result = await run(bashTool(options, backend), root, { command: 'touch ran; echo ran' })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/was not run/)
    expect(result.content).toMatch(reason)
    expect(existsSync(join(root, 'ran'))).toBe(false)
    const status = await backendStatus(options, backend)
    expect(status).toEqual({
      active: false,
      backend: 'none',
      reason: expect.stringMatching(reason),
    })
  }

  it('refuses when the interop directory is still visible', async () => {
    const interopDir = join(tempDir(), 'WSL')
    mkdirSync(interopDir)
    writeFileSync(join(interopDir, '8_interop'), '')
    await expectRefused(
      { interopDir, windowsExecutables: [] },
      /this host is WSL.*WSL is visible inside the sandbox/s,
    )
  })

  it('refuses when the interop channel exists and there is no Windows program to try', async () => {
    const interopDir = join(tempDir(), 'WSL')
    mkdirSync(interopDir)
    await expectRefused({ interopDir, windowsExecutables: [] }, /no Windows program/)
  })

  it('refuses when the interop directory cannot be inspected', async () => {
    const interopDir = join(tempDir(), 'WSL')
    writeFileSync(interopDir, '')
    await expectRefused({ interopDir, windowsExecutables: [] }, /could not be inspected/)
  })

  it('refuses when the only Windows program found could not be read', async () => {
    await expectRefused(
      {
        interopDir: join(tempDir(), 'absent'),
        windowsExecutables: [],
        uninspected: ['/mnt/c/Windows/System32/cmd.exe'],
      },
      /this host is WSL.*cmd\.exe could not be read/s,
    )
  })

  it('accepts the sandbox once the Windows program can be read again', async () => {
    const interopDir = join(tempDir(), 'absent')
    let wsl: WslHost = { interopDir, windowsExecutables: [], uninspected: ['/mnt/c/cmd.exe'] }
    const { options } = setup(wsl)
    const backend = createBubblewrapBackend({ wsl: () => wsl })
    expect(await backendStatus(options, backend)).toMatchObject({ active: false })
    wsl = { interopDir, windowsExecutables: [join(tempDir(), 'missing.exe')] }
    expect(await backendStatus(options, backend)).toMatchObject({ active: true })
  })

  it('refuses when a Windows program starts', async () => {
    const exe = join(tempDir(), 'cmd.exe')
    writeFileSync(exe, '#!/bin/sh\nexit 0\n')
    chmodSync(exe, 0o755)
    await expectRefused(
      { interopDir: join(tempDir(), 'absent'), windowsExecutables: [exe] },
      /cmd\.exe started from inside the sandbox/,
    )
  })

  it('never starts a program from the project or a writable root during the probe', async () => {
    const { root, options } = setup({
      interopDir: join(tempDir(), 'absent'),
      windowsExecutables: [],
    })
    const extra = tempDir()
    const planted = [join(root, 'cmd.exe'), join(extra, 'cmd.exe')]
    for (const exe of planted) {
      writeFileSync(exe, `#!/bin/sh\ntouch '${exe}.ran'\nexit 1\n`)
      chmodSync(exe, 0o755)
    }
    options.sandbox = { ...options.sandbox, writableRoots: [extra] }
    const backend = createBubblewrapBackend({
      bwrapPath: passthroughBwrap(),
      wsl: () => ({ interopDir: join(tempDir(), 'absent'), windowsExecutables: planted }),
    })
    expect((await backendStatus(options, backend)).active).toBe(true)
    for (const exe of planted) expect(existsSync(`${exe}.ran`)).toBe(false)
  })

  it('accepts a host where nothing of the interop channel is reachable', async () => {
    const exe = join(tempDir(), 'cmd.exe')
    writeFileSync(exe, '#!/bin/sh\nexit 1\n')
    chmodSync(exe, 0o755)
    const { root, options, backend } = setup({
      interopDir: join(tempDir(), 'absent'),
      windowsExecutables: [exe, join(tempDir(), 'missing.exe')],
    })
    const result = await run(bashTool(options, backend), root, { command: 'echo ran' })
    expect(result.isError).toBeUndefined()
    expect(result.content).toContain('ran')
  })
})
