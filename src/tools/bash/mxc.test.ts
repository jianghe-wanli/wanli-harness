import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { SandboxConfig } from '../../core/config.ts'
import { createBashTool, sandboxStatus } from './index.ts'
import {
  buildMxcPolicy,
  buildMxcRequest,
  mxcEnvironment,
  leadingUsings,
  powershellScript,
  resolveNative,
  supportsMxcSpawn,
  type MxcProcess,
  type MxcRequest,
  type MxcSdk,
} from './mxc.ts'
import {
  NATIVE_SANDBOX_NOTICE,
  NATIVE_SANDBOX_NOTICE_VERSION,
  acknowledgeNativeSandbox,
  nativeSandboxAckFile,
  readNativeSandboxAck,
  revokeNativeSandboxAck,
} from './mxc-ack.ts'
import { baseOptions, context, removeTempDirs, run, tempDir } from './testing.ts'

afterAll(removeTempDirs)

// Long names, as the backend resolves them: the temp directory of a Windows runner is a short (8.3) path.
const dir = (prefix?: string): string => resolveNative(tempDir(prefix))

const native: SandboxConfig = {
  mode: 'workspace-write',
  network: false,
  writableRoots: [],
  readableRoots: [],
  allowedDomains: [],
  windows: 'mxc',
}

/** What a fake container does with the script it is asked to run. */
type Behaviour = (
  script: string,
  request: MxcRequest,
) => { output?: string; exitCode?: number; hang?: boolean }

interface Fake extends MxcSdk {
  requests: MxcRequest[]
  kills: number
  /** Containers whose output was read to its end. */
  drained: number
}

/** An SDK whose containers pass the start-up check and then do what `behaviour` says. */
function fakeSdk(
  behaviour: Behaviour = () => ({ output: 'ran\n' }),
  extra: {
    tier?: string
    probeOutput?: string
    probeHangs?: boolean
    onProbe?: () => void
    /** Called with every spawn; a container exists only once the promise it returns settles. */
    starting?: () => Promise<void>
  } = {},
): Fake {
  const fake: Fake = {
    requests: [],
    kills: 0,
    drained: 0,
    probe: () => ({
      tier: extra.tier ?? 'base-container',
      warnings: [],
      probes: { baseContainerSupportsDenyPaths: true },
    }),
    spawn(request) {
      fake.requests.push(request)
      const file = /-File "([^"]+)"/.exec(request.command)?.[1] as string
      const script = readFileSync(file, 'utf8')
      const nonce = /WANLI-PROBE-DONE ([0-9a-f]+)/.exec(script)?.[1]
      if (nonce !== undefined) extra.onProbe?.()
      const plan =
        nonce !== undefined
          ? extra.probeHangs === true
            ? { hang: true }
            : { output: `${extra.probeOutput ?? ''}WANLI-PROBE-DONE ${nonce}\n` }
          : script.includes('WANLI-READY')
            ? { output: 'WANLI-READY\n', hang: true }
            : behaviour(script, request)
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      stdout.once('end', () => {
        fake.drained += 1
      })
      let finish: (result: { exitCode: number; timedOut: boolean }) => void = () => undefined
      const done = new Promise<{ exitCode: number; timedOut: boolean }>((resolve) => {
        finish = resolve
      })
      const end = (exitCode: number): void => {
        stdout.end()
        stderr.end()
        finish({ exitCode, timedOut: false })
      }
      if (plan.output !== undefined) stdout.write(plan.output)
      if (plan.hang !== true) setImmediate(() => end(plan.exitCode ?? 0))
      const process: MxcProcess = {
        standardOutput: stdout,
        standardError: stderr,
        wait: () => done,
        kill: () => {
          fake.kills += 1
          end(-1)
        },
      }
      return extra.starting === undefined
        ? Promise.resolve(process)
        : extra.starting().then(() => process)
    },
  }
  return fake
}

function options(root: string, sdk: MxcSdk, extra: Partial<SandboxConfig> = {}, more = {}) {
  const base = baseOptions(root, { sandbox: { ...native, ...extra }, platform: 'win32', ...more })
  return {
    ...base,
    env: { ...base.env, LOCALAPPDATA: join(root, 'appdata'), WANLI_KEY: 'secret' },
    hiddenEnv: ['WANLI_KEY'],
    home: dir('wanli-home-'),
    mxc: {
      load: () => Promise.resolve(sdk),
      nodeVersion: '24.23.0',
      powershell: process.execPath,
      tmpDir: dir('wanli-mxc-test-'),
    },
  }
}

describe('Node versions the native sandbox runs on', () => {
  it.each([
    ['22.18.0', false],
    ['24.20.9', false],
    ['24.21.0', true],
    ['24.23.0', true],
    ['25.9.0', false],
    ['26.7.0', false],
    ['26.8.0', true],
    ['27.0.0', true],
    ['nonsense', false],
  ])('%s -> %s', (version, supported) => {
    expect(supportsMxcSpawn(version)).toBe(supported)
  })
})

describe('the acknowledgement of the native sandbox notice', () => {
  it('names every exposure the person agrees to', () => {
    expect(NATIVE_SANDBOX_NOTICE).toMatch(/capture the screen/)
    expect(NATIVE_SANDBOX_NOTICE).toMatch(/clear the clipboard/)
    expect(NATIVE_SANDBOX_NOTICE).toMatch(/window with a given title/)
    expect(NATIVE_SANDBOX_NOTICE).toMatch(/diagnostic data to Microsoft/)
  })

  it('is absent until recorded, and gone again once revoked', () => {
    const home = dir('wanli-home-')
    expect(readNativeSandboxAck(home)).toBeUndefined()
    const ack = acknowledgeNativeSandbox(home, new Date('2026-01-02T03:04:05Z'))
    expect(ack).toEqual({
      notice: NATIVE_SANDBOX_NOTICE_VERSION,
      acknowledgedAt: '2026-01-02T03:04:05.000Z',
    })
    expect(readNativeSandboxAck(home)).toEqual(ack)
    expect(revokeNativeSandboxAck(home)).toBe(true)
    expect(readNativeSandboxAck(home)).toBeUndefined()
    expect(revokeNativeSandboxAck(home)).toBe(false)
  })

  it('does not count an acknowledgement of another notice, or a damaged file', () => {
    const home = dir('wanli-home-')
    const file = nativeSandboxAckFile(home)
    writeFileSync(
      file,
      JSON.stringify({ mxc: { notice: NATIVE_SANDBOX_NOTICE_VERSION + 1, acknowledgedAt: 'x' } }),
    )
    expect(readNativeSandboxAck(home)).toBeUndefined()
    writeFileSync(file, '{"mxc": tru')
    expect(readNativeSandboxAck(home)).toBeUndefined()
    writeFileSync(file, 'true')
    expect(readNativeSandboxAck(home)).toBeUndefined()
  })
})

describe('what a command in the native sandbox may reach', () => {
  function layout(extra: Partial<SandboxConfig> = {}) {
    const projectRoot = dir()
    const home = dir('wanli-home-')
    const userHome = dir('wanli-user-')
    const places = { scriptDir: dir('s-'), tempDir: dir('t-'), toolDirs: [] }
    return { layout: { sandbox: { ...native, ...extra }, projectRoot, home, userHome }, places }
  }
  const built = (input: ReturnType<typeof layout>) => {
    const policy = buildMxcPolicy(input.layout, input.layout.projectRoot, input.places)
    if (!policy.ok) throw new Error(policy.reason)
    return policy
  }

  it('lets it write the project and its temp directory and nothing else', () => {
    const input = layout()
    const { filesystem } = built(input)
    expect(filesystem.readwritePaths).toEqual([input.layout.projectRoot, input.places.tempDir])
    expect(filesystem.readonlyPaths).toContain(input.places.scriptDir)
  })

  it('makes the project read-only in read-only mode', () => {
    const input = layout({ mode: 'read-only' })
    const { filesystem, guarded } = built(input)
    expect(filesystem.readwritePaths).toEqual([input.places.tempDir])
    expect(filesystem.readonlyPaths).toContain(input.layout.projectRoot)
    expect(guarded).toEqual([])
  })

  it('keeps existing git hooks and config read-only and denies the ones that are missing', () => {
    const input = layout()
    const git = join(input.layout.projectRoot, '.git')
    mkdirSync(join(git, 'hooks'), { recursive: true })
    writeFileSync(join(git, 'config'), '')
    mkdirSync(join(git, 'modules', 'sub'), { recursive: true })
    writeFileSync(join(git, 'modules', 'sub', 'HEAD'), '')
    const { filesystem, guarded } = built(input)
    expect(filesystem.readonlyPaths).toEqual(
      expect.arrayContaining([join(git, 'hooks'), join(git, 'config')]),
    )
    // A read-only grant on a missing path would let the command create it.
    expect(filesystem.deniedPaths).toEqual(
      expect.arrayContaining([
        join(input.layout.projectRoot, '.wanli'),
        join(git, 'modules', 'sub', 'hooks'),
      ]),
    )
    expect(filesystem.readonlyPaths).not.toContain(join(input.layout.projectRoot, '.wanli'))
    expect(guarded).toContainEqual({ path: join(git, 'config'), kind: 'file' })
    expect(guarded).toContainEqual({
      path: join(input.layout.projectRoot, '.wanli'),
      kind: 'missing',
    })
  })

  it('denies a git config that is missing and refuses one that is a link', () => {
    const input = layout()
    const git = join(input.layout.projectRoot, '.git')
    mkdirSync(join(git, 'hooks'), { recursive: true })
    expect(built(input).filesystem.deniedPaths).toContain(join(git, 'config'))

    symlinkSync(join(input.layout.projectRoot, 'elsewhere'), join(git, 'config'))
    expect(buildMxcPolicy(input.layout, input.layout.projectRoot, input.places)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/is a link inside a writable/),
    })
  })

  it('leaves a working directory below the project root writable', () => {
    const input = layout({ readableRoots: [] })
    const sub = join(input.layout.projectRoot, 'packages', 'app')
    mkdirSync(sub, { recursive: true })
    input.layout.sandbox.readableRoots = [sub]
    const policy = buildMxcPolicy(input.layout, sub, input.places)
    if (!policy.ok) throw new Error(policy.reason)
    expect(policy.filesystem.readonlyPaths).not.toContain(sub)
    expect(policy.filesystem.readwritePaths).toContain(input.layout.projectRoot)
  })

  it('keeps a tool directory inside the project read-only', () => {
    const input = layout()
    const tools = join(input.layout.projectRoot, 'node')
    mkdirSync(tools, { recursive: true })
    const policy = buildMxcPolicy(input.layout, input.layout.projectRoot, {
      ...input.places,
      toolDirs: [tools],
    })
    if (!policy.ok) throw new Error(policy.reason)
    expect(policy.filesystem.readonlyPaths).toContain(tools)
  })

  it('keeps an existing project .wanli read-only', () => {
    const input = layout()
    const dir = join(input.layout.projectRoot, '.wanli')
    mkdirSync(dir)
    const { filesystem } = built(input)
    expect(filesystem.readonlyPaths).toContain(dir)
    expect(filesystem.deniedPaths).not.toContain(dir)
  })

  it('denies the harness home and the credential paths of the user home, also where the home is readable', () => {
    const input = layout()
    const { userHome, home } = input.layout
    mkdirSync(join(userHome, '.ssh'))
    input.layout.sandbox.readableRoots = [userHome]
    const { filesystem, hidden } = built(input)
    expect(filesystem.readonlyPaths).toContain(userHome)
    expect(filesystem.deniedPaths).toEqual(
      expect.arrayContaining([home, join(userHome, '.ssh'), join(userHome, '.aws')]),
    )
    // `.config/gh` is missing along with `.config`: the shallowest missing part is what gets denied.
    expect(filesystem.deniedPaths).toContain(join(userHome, '.config'))
    expect(hidden).toEqual(expect.arrayContaining([home, join(userHome, '.ssh')]))
    expect(hidden).not.toContain(join(userHome, '.aws'))
  })

  it('keeps skills readable inside the denied harness home', () => {
    const input = layout()
    mkdirSync(join(input.layout.home, 'skills'))
    expect(built(input).filesystem.readonlyPaths).toContain(join(input.layout.home, 'skills'))
  })

  it('refuses a writable root inside a protected directory, and a relative root', () => {
    const input = layout()
    input.layout.sandbox.writableRoots = [join(input.layout.home, 'x')]
    mkdirSync(join(input.layout.home, 'x'))
    const policy = buildMxcPolicy(input.layout, input.layout.projectRoot, input.places)
    expect(policy).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/must stay read-only/),
    })

    const relative = layout({ readableRoots: ['some/dir'] })
    expect(
      buildMxcPolicy(relative.layout, relative.layout.projectRoot, relative.places),
    ).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/not an absolute path/),
    })
  })
})

describe('the environment of a command in the native sandbox', () => {
  it('drops hidden names whatever their case and replaces the temp directory', () => {
    const env = mxcEnvironment(
      { Path: 'C:\\bin', deepseek_api_key: 'k', Temp: 'C:\\old', tmp: 'C:\\old', KEEP: '1' },
      ['DEEPSEEK_API_KEY'],
      'C:\\private',
      {},
    )
    expect(env).toEqual({ Path: 'C:\\bin', KEEP: '1', TEMP: 'C:\\private', TMP: 'C:\\private' })
  })

  it('adds what Windows programs cannot start without, and never a hidden name', () => {
    const host = {
      SYSTEMROOT: 'C:\\Windows',
      LocalAppData: 'C:\\l',
      USERPROFILE: 'C:\\u',
      OTHER: 'x',
    }
    const env = mxcEnvironment({}, ['USERPROFILE'], 'C:\\t', host)
    expect(env).toMatchObject({ SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\l' })
    expect(env).not.toHaveProperty('USERPROFILE')
    expect(env).not.toHaveProperty('OTHER')
  })
})

describe('the request sent to MXC', () => {
  const request = (fullNetwork: boolean) =>
    buildMxcRequest({
      powershell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      script: 'C:\\t\\command.ps1',
      filesystem: { readwritePaths: [], readonlyPaths: [], deniedPaths: [] },
      fullNetwork,
      cwd: 'C:\\p',
      environment: {},
      timeoutMs: 1000,
    })

  it('always has the one shape that was probed: UI on, no clipboard, no input, container isolation', () => {
    const built = request(false)
    expect(built.ui).toEqual({ disable: false, clipboard: 'none', allowInputInjection: false })
    expect(built.containment).toEqual({
      type: 'processcontainer',
      config: {
        ui: {
          isolation: 'container',
          desktopSystemControl: false,
          systemSettings: 'none',
          ime: false,
        },
      },
    })
    expect(built.inheritDefaultEnvironment).toBe(false)
    expect(built.command).toContain('-NonInteractive')
  })

  it('never opens the loopback address of the host, with or without the network', () => {
    expect(request(false).network).toEqual({
      egress: { default: 'deny' },
      ingress: { default: 'deny', hostLoopback: 'deny' },
    })
    expect(request(true).network).toEqual({
      egress: { default: 'allow' },
      ingress: { default: 'deny', hostLoopback: 'deny' },
    })
  })

  it('runs the command from a script that ends with the status of its last statement', () => {
    const script = powershellScript('git status')
    expect(script.startsWith('\ufeff')).toBe(true)
    expect(script).toMatch(/Import-Module Microsoft\.PowerShell\.Utility/)
    expect(script).toMatch(/\ngit status\n\$wanliOk = \$\?\n/)
  })

  it.each([
    ['using namespace System.IO\n[Path]::GetFileName("a")', 'using namespace System.IO'],
    [
      "# first\r\nusing namespace System.IO; using module 'C:\\my mods\\a;b.psm1'\n<# x #>\nUSING Assembly System.Web\nGet-Date",
      "# first\r\nusing namespace System.IO; using module 'C:\\my mods\\a;b.psm1'\n<# x #>\nUSING Assembly System.Web",
    ],
    ['Get-Date\nusing namespace System.IO', ''],
    ['using-thing namespace X', ''],
    ["using module 'a.psm1'#x\nGet-Date", "using module 'a.psm1'"],
    ['using module "a.psm1"#x;Get-Date', 'using module "a.psm1"'],
    ['using module .\\a#b.psm1\nGet-Date', 'using module .\\a#b.psm1'],
    ['$using = 1', ''],
    ['"using namespace System.IO"', ''],
  ])(
    'keeps the using statements a command opens with ahead of its own first lines: %j',
    (command, head) => {
      expect(command.slice(0, leadingUsings(command))).toBe(head)
      const script = powershellScript(command)
      expect(
        script.startsWith(`\ufeff${head === '' ? 'Import-Module' : `${head}\nImport-Module`}`),
      ).toBe(true)
      expect(script).toContain(`\n${command.slice(head.length)}\n$wanliOk = $?\n`)
    },
  )
})

describe('using statements that name a file', () => {
  const cwd = 'C:\\work\\my proj'
  const head = (command: string): string => {
    const script = powershellScript(command, cwd)
    return script.slice(1, script.indexOf('\nImport-Module'))
  }

  it.each([
    ['using module .\\tools.psm1', "using module 'C:\\work\\my proj\\tools.psm1'"],
    ['using module sub\\tools.psm1', "using module 'C:\\work\\my proj\\sub\\tools.psm1'"],
    ['using module ..\\shared\\tools.psm1', "using module 'C:\\work\\shared\\tools.psm1'"],
    ["using module '.\\my tools.psm1'", "using module 'C:\\work\\my proj\\my tools.psm1'"],
    ['using module ".\\my tools.psm1"', "using module 'C:\\work\\my proj\\my tools.psm1'"],
    ['USING  Module\t.\\dir  ', "USING  Module\t'C:\\work\\my proj\\dir'  "],
    ['using module ".\\it\'s.psm1"', "using module 'C:\\work\\my proj\\it''s.psm1'"],
    ['using assembly .\\a.dll', "using assembly 'C:\\work\\my proj\\a.dll'"],
    ['using assembly a.dll', "using assembly 'C:\\work\\my proj\\a.dll'"],
    ['using module .\\a#b.psm1', "using module 'C:\\work\\my proj\\a#b.psm1'"],
    ["using module '.\\a.psm1'#b", "using module 'C:\\work\\my proj\\a.psm1'"],
    ['using module .\\a.psm1 #b', "using module 'C:\\work\\my proj\\a.psm1' "],
    ['using assembly Tools.EXE', "using assembly 'C:\\work\\my proj\\Tools.EXE'"],
    ['using assembly lib/a.dll', "using assembly 'C:\\work\\my proj\\lib\\a.dll'"],
  ])('resolves %j against the working directory', (statement, expected) => {
    expect(head(`${statement}\nGet-Date`)).toBe(expected)
  })

  it.each([
    // Already resolved against the working directory, or looked up by name, by PowerShell itself.
    'using module ./tools.psm1',
    'using module sub/tools.psm1',
    'using module Pester',
    'using module tools.psm1',
    'using namespace System.IO',
    // Installed on the machine and found by name.
    'using assembly System.Web',
    'using assembly System.Windows.Forms',
    // Rooted.
    'using module C:\\mods\\tools.psm1',
    'using module \\\\server\\share\\tools.psm1',
    'using module \\mods\\tools.psm1',
    'using module C:tools.psm1',
    'using assembly D:\\lib\\a.dll',
    'using assembly /lib/a.dll',
    // Not plain text: left to fail as PowerShell decides.
    'using module ".\\$name.psm1"',
    'using module .\\to`ols.psm1',
    'using module ""',
  ])('keeps %j as it is', (statement) => {
    expect(head(`${statement}\nGet-Date`)).toBe(statement)
  })

  it('touches only the statements a command opens with, and keeps what lies between them', () => {
    const command =
      "# mods\r\nusing namespace System.IO; using module .\\a.psm1 # first\n<# x #>\nusing module '.\\b.psm1'\nWrite-Output 'using module .\\c.psm1'\nusing module .\\d.psm1"
    const script = powershellScript(command, cwd)
    expect(script).toBe(
      "\ufeff# mods\r\nusing namespace System.IO; using module 'C:\\work\\my proj\\a.psm1' # first\n<# x #>\nusing module 'C:\\work\\my proj\\b.psm1'\n" +
        powershellScript("\nWrite-Output 'using module .\\c.psm1'\nusing module .\\d.psm1").slice(
          1,
        ),
    )
  })

  it('writes the script of a command with the statement resolved against its working directory', async () => {
    const root = dir()
    const sub = join(root, 'pkg')
    mkdirSync(sub)
    const scripts: string[] = []
    const sdk = fakeSdk((script) => {
      scripts.push(script)
      return { output: 'ran\n' }
    })
    const opts = options(root, sdk)
    acknowledgeNativeSandbox(opts.home as string)
    await run(createBashTool(opts), sub, { command: 'using module .\\tools.psm1\nGet-Date' })
    expect(scripts).toHaveLength(1)
    expect(scripts[0]).toContain(
      `using module '${win32.resolve(sub, 'tools.psm1')}'\nImport-Module`,
    )
  })
})

describe('bash on native Windows with the MXC sandbox asked for', () => {
  it('refuses, naming WSL2, until the notice is acknowledged', async () => {
    const root = dir()
    const sdk = fakeSdk()
    const opts = options(root, sdk)
    const status = await sandboxStatus(opts)
    expect(status).toMatchObject({
      active: false,
      native: { requested: true, acknowledged: false, active: false, fallback: 'wsl2' },
    })
    expect(status.native?.reason).toMatch(/not been acknowledged/)
    const result = await run(createBashTool(opts), root, { command: 'Get-Date' })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/The command was not run/)
    expect(result.content).toMatch(/WSL2/)
    expect(sdk.requests).toEqual([])
  })

  it('stays off without the setting even when the notice was acknowledged', async () => {
    const root = dir()
    const sdk = fakeSdk()
    const opts = options(root, sdk, { windows: 'wsl2' })
    acknowledgeNativeSandbox(opts.home as string)
    expect(await sandboxStatus(opts)).toMatchObject({
      active: false,
      native: { requested: false, acknowledged: true, active: false },
    })
    const result = await run(createBashTool(opts), root, { command: 'echo hi' })
    expect(result.content).toMatch(/The command was not run/)
    expect(sdk.requests).toEqual([])
  })

  it.each([
    ['an old Node', { nodeVersion: '22.18.0' }, /Node\.js 24\.21/],
    [
      'a missing SDK',
      { load: () => Promise.reject(new Error('Cannot find package')) },
      /could not be loaded/,
    ],
    ['a missing PowerShell', { powershell: join(dir(), 'nope.exe') }, /PowerShell was not found/],
  ])('refuses on %s and names WSL2', async (_name, mxc, reason) => {
    const root = dir()
    const base = options(root, fakeSdk())
    const opts = { ...base, mxc: { ...base.mxc, ...mxc } }
    acknowledgeNativeSandbox(opts.home as string)
    const result = await run(createBashTool(opts), root, { command: 'Get-Date' })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(reason)
    expect(result.content).toMatch(/WSL2/)
    expect(result.content).toMatch(/not run unconfined/)
  })

  it('refuses a host whose isolation tier is not the process container', async () => {
    const root = dir()
    const sdk = fakeSdk(undefined, { tier: 'appcontainer-dacl' })
    const opts = options(root, sdk)
    acknowledgeNativeSandbox(opts.home as string)
    const status = await sandboxStatus(opts)
    expect(status.active).toBe(false)
    expect(status.reason).toMatch(/isolation tier: appcontainer-dacl/)
    expect(status.reason).toMatch(/WSL2/)
    expect(sdk.requests).toEqual([])
  })

  it('refuses when the check inside the container finds something not held', async () => {
    const root = dir()
    const sdk = fakeSdk(undefined, {
      probeOutput: 'FAIL a directory outside the project can be written\n',
    })
    const opts = options(root, sdk)
    acknowledgeNativeSandbox(opts.home as string)
    const result = await run(createBashTool(opts), root, { command: 'Get-Date' })
    expect(result.content).toMatch(/outside the project can be written/)
    expect(result.content).toMatch(/WSL2/)
    // Only the check ran; the command never did.
    expect(sdk.requests).toHaveLength(1)
  })

  it('runs the command as PowerShell in the container once everything is in place', async () => {
    const root = dir()
    const sdk = fakeSdk((script) => ({
      output: script.includes('Get-Date') ? 'today\n' : '?',
      exitCode: 3,
    }))
    const opts = options(root, sdk)
    acknowledgeNativeSandbox(opts.home as string)
    const tool = createBashTool(opts)
    expect(tool.spec.description).toMatch(/PowerShell/)
    expect(tool.permissions(tool.parse({ command: 'Get-Date' }), context(root))).toEqual([
      { kind: 'exec', tool: 'bash', command: 'Get-Date', cwd: root, shell: 'powershell' },
    ])
    const result = await run(tool, root, { command: 'Get-Date' })
    expect(result.content).toMatch(/^today/)
    expect(result.content).toMatch(/Exit code: 3/)
    expect(result.isError).toBe(true)

    const last = sdk.requests.at(-1) as MxcRequest
    expect(last.environment).not.toHaveProperty('WANLI_KEY')
    expect(last.environment.TEMP).toBe(last.environment.TMP)
    expect(last.filesystem.readwritePaths).toContain(last.environment.TEMP)
    expect(last.filesystem.deniedPaths).toContain(opts.home)
    expect(last.network.egress.default).toBe('deny')
    expect(await sandboxStatus(opts)).toMatchObject({
      active: true,
      backend: 'mxc',
      native: { requested: true, acknowledged: true, active: true },
    })
  })

  it('stops as soon as the acknowledgement is withdrawn', async () => {
    const root = dir()
    const sdk = fakeSdk()
    const opts = options(root, sdk)
    acknowledgeNativeSandbox(opts.home as string)
    const tool = createBashTool(opts)
    expect((await run(tool, root, { command: 'Get-Date' })).isError).toBeUndefined()
    revokeNativeSandboxAck(opts.home as string)
    const result = await run(tool, root, { command: 'Get-Date' })
    expect(result.content).toMatch(/not been acknowledged/)
  })

  it('kills the container on abort and on timeout', async () => {
    const root = dir()
    const sdk = fakeSdk(() => ({ output: 'started\n', hang: true }))
    const opts = options(root, sdk)
    acknowledgeNativeSandbox(opts.home as string)
    const tool = createBashTool(opts)
    const timedOut = await run(tool, root, { command: 'Start-Sleep 99', timeout_ms: 200 })
    expect(timedOut.content).toMatch(/Timed out after 200 ms/)
    const before = sdk.kills

    const abort = new AbortController()
    const pending = run(tool, root, { command: 'Start-Sleep 99' }, abort.signal)
    setTimeout(() => abort.abort(), 100)
    expect((await pending).content).toMatch(/Interrupted by the user/)
    expect(sdk.kills).toBe(before + 1)
  })

  it('stops the start-up check on abort, and checks again for the next command', async () => {
    const root = dir()
    const extra = { probeHangs: true }
    const sdk = fakeSdk(undefined, extra)
    const opts = options(root, sdk)
    acknowledgeNativeSandbox(opts.home as string)
    const tool = createBashTool(opts)

    const abort = new AbortController()
    const started = Date.now()
    const pending = run(tool, root, { command: 'Get-Date' }, abort.signal)
    setTimeout(() => abort.abort(), 100)
    const interrupted = await pending
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(interrupted.isError).toBe(true)
    expect(interrupted.content).toMatch(/Interrupted while the sandbox was being checked/)
    expect(interrupted.content).toMatch(/The command was not run/)
    expect(sdk.kills).toBe(1)
    expect(sdk.requests).toHaveLength(1)
    // Not remembered as a refusal either: the command is still put to the user.
    const asked = tool.permissions?.(tool.parse({ command: 'Get-Date' }), {
      ...context(root),
      decide: () => 'ask',
    })
    expect(asked).toHaveLength(1)

    extra.probeHangs = false
    const result = await run(tool, root, { command: 'Get-Date' })
    expect(result.content).toMatch(/ran/)
    // The check, the kill check, then the command.
    expect(sdk.requests).toHaveLength(4)
  })

  it('does not wait on abort for a container that is still starting, and kills it once it exists', async () => {
    const root = dir()
    // The container exists when the test says so: a result that waited for it would never come.
    let exists: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      exists = resolve
    })
    let spawned: () => void = () => undefined
    const spawning = new Promise<void>((resolve) => {
      spawned = resolve
    })
    const sdk = fakeSdk(undefined, {
      starting: () => {
        spawned()
        return gate
      },
    })
    const opts = options(root, sdk)
    acknowledgeNativeSandbox(opts.home as string)
    const tool = createBashTool(opts)

    const abort = new AbortController()
    const pending = run(tool, root, { command: 'Get-Date' }, abort.signal)
    await spawning
    abort.abort()
    expect((await pending).content).toMatch(/Interrupted while the sandbox was being checked/)
    expect(sdk.requests).toHaveLength(1)
    expect(sdk.kills).toBe(0)

    exists()
    await vi.waitFor(() => {
      expect(sdk.kills).toBe(1)
      expect(sdk.drained).toBe(1)
    })
  })

  it('does not take a check that was aborted for passed, whatever the container printed', async () => {
    const root = dir()
    const abort = new AbortController()
    const extra: { onProbe?: () => void } = { onProbe: () => abort.abort() }
    const sdk = fakeSdk(undefined, extra)
    const opts = options(root, sdk)
    acknowledgeNativeSandbox(opts.home as string)
    const tool = createBashTool(opts)

    const interrupted = await run(tool, root, { command: 'Get-Date' }, abort.signal)
    expect(interrupted.content).toMatch(/Interrupted while the sandbox was being checked/)
    const seen = sdk.requests.length

    delete extra.onProbe
    const result = await run(tool, root, { command: 'Get-Date' })
    expect(result.content).toMatch(/ran/)
    // The whole check ran again before the command did.
    expect(sdk.requests.length - seen).toBe(3)
  })

  it('gives no network, and says why, where the allowlist is asked for', async () => {
    const root = dir()
    const sdk = fakeSdk()
    const opts = options(root, sdk, { allowedDomains: ['example.com'] })
    acknowledgeNativeSandbox(opts.home as string)
    const status = await sandboxStatus(opts)
    expect(status.active).toBe(true)
    expect(status.networkUnavailable).toMatch(/WSL2/)
    const result = await run(createBashTool(opts), root, { command: 'Get-Date' })
    expect(result.content).toMatch(/This command had no network/)
    expect((sdk.requests.at(-1) as MxcRequest).network.egress.default).toBe('deny')
  })

  it('caps long output as on Linux', async () => {
    const root = dir()
    const sdk = fakeSdk(() => ({ output: 'x'.repeat(100_000) }))
    const opts = options(root, sdk)
    acknowledgeNativeSandbox(opts.home as string)
    const result = await run(createBashTool(opts), root, { command: 'Write-Output big' })
    expect(result.content).toMatch(/Output truncated: 100000 characters/)
    expect(result.content.length).toBeLessThan(40_000)
  })
})
