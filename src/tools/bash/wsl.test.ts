import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { selectSandboxBackend } from './backend.ts'
import { buildBwrapArgs, type SandboxLayout } from './sandbox.ts'
import { removeTempDirs, tempDir } from './testing.ts'
import { detectWsl, windowsMounts, withoutInteropEnv, type WslSources } from './wsl.ts'

afterAll(removeTempDirs)

/** A host with none of the WSL signs; each test adds the one it is about. */
function plainHost(extra: WslSources = {}): WslSources {
  const dir = tempDir()
  mkdirSync(join(dir, 'binfmt_misc'))
  writeFileSync(join(dir, 'binfmt_misc', 'python3.10'), 'enabled\n')
  writeFileSync(join(dir, 'mounts'), '/dev/root / ext4 rw,relatime 0 0\n')
  return {
    binfmtDir: join(dir, 'binfmt_misc'),
    kernel: ['6.8.0-1060-aws', 'Linux version 6.8.0-1060-aws (buildd@lcy02) #1 SMP'],
    interopDir: join(dir, 'run', 'WSL'),
    mountsFile: join(dir, 'mounts'),
    ...extra,
  }
}

describe('WSL detection', () => {
  it('says a plain Linux host is not WSL', () => {
    expect(detectWsl(plainHost())).toBeUndefined()
  })

  it('does not take a missing binfmt_misc mount for WSL', () => {
    expect(detectWsl(plainHost({ binfmtDir: join(tempDir(), 'absent') }))).toBeUndefined()
  })

  it.each(['WSLInterop', 'WSLInterop-late'])('detects the %s binfmt handler', (name) => {
    const host = plainHost()
    writeFileSync(join(host.binfmtDir!, name), 'enabled\ninterpreter /init\nflags: PF\n')
    expect(detectWsl(host)).toEqual({ interopDir: host.interopDir, windowsExecutables: [] })
  })

  it.each([
    '5.15.153.1-microsoft-standard-WSL2',
    '4.4.0-19041-Microsoft',
    'Linux version 6.6.87.2-microsoft-standard-WSL2 (root@439a258ad544)',
  ])('detects the kernel version %s', (version) => {
    expect(detectWsl(plainHost({ kernel: ['', version] }))).toBeDefined()
  })

  it('detects an existing interop socket directory even with a custom kernel and no binfmt mount', () => {
    const host = plainHost()
    mkdirSync(host.interopDir!, { recursive: true })
    expect(detectWsl(host)).toBeDefined()
  })

  it('finds Windows programs on mounted Windows drives only', () => {
    const dir = tempDir()
    const drive = join(dir, 'my drive')
    const script = join(dir, 'd')
    const linux = join(dir, 'c')
    for (const [mount, content] of [
      [drive, 'MZ\x90\x00'],
      [script, '#!/bin/sh\necho run by the probe\n'],
      [linux, 'MZ\x90\x00'],
    ] as const) {
      mkdirSync(join(mount, 'Windows', 'System32'), { recursive: true })
      writeFileSync(join(mount, 'Windows', 'System32', 'cmd.exe'), content, 'latin1')
    }
    mkdirSync(join(dir, 'empty'))
    const mountsFile = join(dir, 'mounts')
    writeFileSync(
      mountsFile,
      [
        '/dev/sdc / ext4 rw,relatime 0 0',
        `drvfs ${join(dir, 'empty')} 9p rw,noatime,aname=drvfs;path=D:\\ 0 0`,
        `E:\\134 ${drive.replace(' ', '\\040')} 9p rw,noatime 0 0`,
        `D:\\134 ${script} 9p rw,noatime 0 0`,
        `/dev/sdd ${linux} ext4 rw 0 0`,
        '',
      ].join('\n'),
    )
    const host = detectWsl(
      plainHost({ kernel: ['5.15.153.1-microsoft-standard-WSL2'], mountsFile }),
    )
    expect(host?.windowsExecutables).toEqual([join(drive, 'Windows', 'System32', 'cmd.exe')])
  })
})

describe('Windows drives of a WSL host', () => {
  const table = [
    '/dev/sdc / ext4 rw,relatime 0 0',
    'none /usr/lib/wsl/drivers 9p ro,nosuid,nodev,noatime,aname=drivers;fmask=222;dmask=222 0 0',
    'none /usr/lib/wsl/lib 9p ro,nosuid,nodev,noatime,aname=lib 0 0',
    'C:\\134 /mnt/c 9p rw,noatime,aname=drvfs;path=C:\\;uid=1000;gid=1000 0 0',
    'drvfs /mnt/my\\040drive 9p rw,noatime,aname=drvfs;path=D:\\ 0 0',
    'drvfsa /mnt/e virtiofs rw,noatime 0 0',
    'E: /mnt/f drvfs rw,noatime 0 0',
    'none /mnt/wslg tmpfs rw,relatime 0 0',
    'C:\\134 /mnt/c 9p rw,noatime 0 0',
    '',
  ].join('\n')

  it('lists drive mounts and leaves out the 9p mounts of the WSL system directory', () => {
    expect(windowsMounts(table)).toEqual(['/mnt/c', '/mnt/my drive', '/mnt/e', '/mnt/f'])
  })

  it('reports the drives of the host, and that they are unknown when the mount table cannot be read', () => {
    const dir = tempDir()
    const mountsFile = join(dir, 'mounts')
    writeFileSync(mountsFile, table)
    const kernel = ['5.15.153.1-microsoft-standard-WSL2']
    expect(detectWsl(plainHost({ kernel, mountsFile }))?.drives).toEqual([
      '/mnt/c',
      '/mnt/my drive',
      '/mnt/e',
      '/mnt/f',
    ])
    const unknown = detectWsl(plainHost({ kernel, mountsFile: join(dir, 'missing') }))
    expect(unknown?.drivesUnknown).toContain(join(dir, 'missing'))
  })

  it('refuses to build a sandbox when the drives are unknown', () => {
    const projectRoot = tempDir()
    const built = buildBwrapArgs(
      {
        sandbox: {
          mode: 'workspace-write',
          network: true,
          writableRoots: [],
          readableRoots: [],
          allowedDomains: [],
        },
        projectRoot,
        home: tempDir('wanli-home-'),
      },
      projectRoot,
      { interopDir: join(projectRoot, 'no-interop'), windowsExecutables: [], drivesUnknown: 'x' },
    )
    expect(built).toEqual({ ok: false, reason: expect.stringContaining('could not be listed') })
  })
})

describe('an unreadable Windows program', () => {
  it.skipIf(process.getuid?.() === 0)('is reported as uninspected, not as absent', () => {
    const dir = tempDir()
    const exe = join(dir, 'Windows', 'System32', 'cmd.exe')
    mkdirSync(join(dir, 'Windows', 'System32'), { recursive: true })
    writeFileSync(exe, 'MZ')
    chmodSync(exe, 0o000)
    const mountsFile = join(dir, 'mounts')
    writeFileSync(mountsFile, `C:\\134 ${dir} 9p rw 0 0\n`)
    const host = detectWsl(
      plainHost({ kernel: ['5.15.153.1-microsoft-standard-WSL2'], mountsFile }),
    )
    expect(host).toMatchObject({ windowsExecutables: [], uninspected: [exe] })
  })
})

describe('WSL interop environment', () => {
  it('removes the variables that lead to the interop channel and keeps the rest', () => {
    const env = { PATH: '/usr/bin', WSL_INTEROP: '/run/WSL/8_interop', WSLENV: 'A/p', HOME: '/h' }
    expect(withoutInteropEnv(env)).toEqual({ PATH: '/usr/bin', HOME: '/h' })
    expect(env.WSL_INTEROP).toBe('/run/WSL/8_interop')
  })
})

describe('bubblewrap arguments on a WSL host', () => {
  function layout(network: boolean): SandboxLayout & { interopDir: string } {
    // Not under /tmp: the sandbox empties that anyway.
    const interopDir = join(tempDir('.wsl-', join(process.cwd(), 'node_modules')), 'WSL')
    mkdirSync(interopDir)
    return {
      sandbox: {
        mode: 'workspace-write',
        network,
        writableRoots: [],
        readableRoots: [],
        allowedDomains: [],
      },
      projectRoot: tempDir(),
      home: tempDir('wanli-home-'),
      interopDir,
    }
  }

  it.each([true, false])('hides the interop directory when sandbox.network is %s', (network) => {
    const { interopDir, ...rest } = layout(network)
    const built = buildBwrapArgs(rest, rest.projectRoot, { interopDir, windowsExecutables: [] })
    const args = built.ok ? built.args.join(' ') : ''
    expect(args).toContain(`--tmpfs ${interopDir} `)
    expect(args).toContain(`--remount-ro ${interopDir} `)
  })

  // On macOS the temp directory is behind a link (/var), which this comparison of names does not follow.
  it.runIf(process.platform === 'linux')(
    'adds nothing for an interop directory that an emptied directory already hides',
    () => {
      const interopDir = join(tempDir(), 'WSL')
      mkdirSync(interopDir)
      const { interopDir: unused, ...rest } = layout(true)
      const built = buildBwrapArgs(rest, rest.projectRoot, { interopDir, windowsExecutables: [] })
      expect(unused).not.toBe(interopDir)
      expect(built.ok && built.args.join(' ')).not.toContain(interopDir)
    },
  )

  it('leaves the arguments of a host that is not WSL untouched', () => {
    const { interopDir, ...rest } = layout(true)
    const built = buildBwrapArgs(rest, rest.projectRoot)
    expect(built.ok && built.args.join(' ')).not.toContain(interopDir)
  })

  it('refuses a project inside the interop directory', () => {
    const { interopDir, ...rest } = layout(true)
    const projectRoot = join(interopDir, 'project')
    mkdirSync(projectRoot)
    const built = buildBwrapArgs({ ...rest, projectRoot }, projectRoot, {
      interopDir,
      windowsExecutables: [],
    })
    expect(built).toEqual({
      ok: false,
      reason: expect.stringContaining(`${projectRoot} lies under ${interopDir}`),
    })
  })

  it('refuses a writable root inside the interop directory', () => {
    const { interopDir, ...rest } = layout(false)
    const sandbox = { ...rest.sandbox, writableRoots: [interopDir] }
    const built = buildBwrapArgs({ ...rest, sandbox }, rest.projectRoot, {
      interopDir,
      windowsExecutables: [],
    })
    expect(built.ok).toBe(false)
  })
})

describe('platforms without a sandbox backend', () => {
  const request = {
    layout: {
      sandbox: {
        mode: 'workspace-write' as const,
        network: false,
        writableRoots: [],
        readableRoots: [],
        allowedDomains: [],
      },
      projectRoot: '/project',
      home: '/home',
    },
    env: {},
  }

  it('tells a Windows user to use the desktop app or WSL2', async () => {
    const backend = selectSandboxBackend('win32')
    const probe = await backend.probe(request)
    expect(probe).toEqual({
      ok: false,
      reason: expect.stringMatching(/needs Linux and this host is win32\..*desktop app.*WSL2/),
    })
    expect((await backend.wrap(request, '/project', { file: 'bash', args: [], env: {} })).ok).toBe(
      false,
    )
  })

  it('keeps the message for other platforms as it was', async () => {
    const probe = await selectSandboxBackend('freebsd').probe(request)
    expect(probe).toEqual({
      ok: false,
      reason:
        'the bubblewrap sandbox needs Linux and this host is freebsd. To run commands unconfined instead, set `sandbox.mode: off` in the user config (~/.wanli/config.yaml).',
    })
  })
})
