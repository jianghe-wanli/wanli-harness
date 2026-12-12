import { EventEmitter } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { API_KEY_ENV, Launcher, nodeRunsMxc } from './launcher.ts'
import type { StartInput } from './launcher.ts'
import { nodeProcessRunner } from './process-runner.ts'
import type { ProcessRunner, RunOptions, RunResult } from './process-runner.ts'
import type { HarnessProcess } from './protocol-client.ts'
import type { RuntimeSource } from './runtime.ts'

const SECRET = 'sk-test-abcdef'
const utf16 = (text: string): Buffer => Buffer.from(text, 'utf16le')
const ok = (stdout: string | Buffer): RunResult => ({
  code: 0,
  stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
  stderr: Buffer.alloc(0),
})

interface Call {
  kind: 'run' | 'spawn'
  file: string
  args: string[]
  env: NodeJS.ProcessEnv | undefined
  input?: string
  cwd?: string
}

/** Records every program the launcher starts and answers from a script. */
function fakeRunner(answer: (call: Call) => RunResult): ProcessRunner & { calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    async run(file, args, options: RunOptions = {}) {
      const call: Call = {
        kind: 'run',
        file,
        args: [...args],
        env: options.env,
        input: options.input,
      }
      calls.push(call)
      return answer(call)
    },
    spawn(file, args, options) {
      calls.push({ kind: 'spawn', file, args: [...args], env: options.env, cwd: options.cwd })
      return new EventEmitter() as unknown as HarnessProcess
    },
  }
}

const LIST = utf16(
  '  NAME                   STATE           VERSION\r\n* Ubuntu-22.04           Running         2\r\n  Legacy                 Stopped         1\r\n  docker-desktop         Stopped         2\r\n',
)

const BUNDLED: RuntimeSource = {
  kind: 'bundled',
  dir: 'C:\\Program Files\\Wanli\\resources\\runtime',
  version: '0.3.1',
  node: 'node/bin/node',
  entry: 'dist/bin.js',
}

/** A healthy Windows machine: WSL 2 distribution with everything installed. */
function windowsAnswers(overrides: { list?: RunResult; facts?: string; project?: RunResult } = {}) {
  return (call: Call): RunResult => {
    if (call.args[0] === '-l') return overrides.list ?? ok(LIST)
    if (call.args.includes('sh')) {
      return ok(
        overrides.facts ??
          'home=/home/me\nbwrap=1\nrg=1\nruntime=/home/me/.wanli/desktop-runtime/0.3.1\ndone=1\n',
      )
    }
    return overrides.project ?? ok('')
  }
}

function windowsLauncher(
  answers: (call: Call) => RunResult,
  runtime: RuntimeSource = BUNDLED,
  env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows', WSLENV: 'GOPATH/l' },
) {
  const runner = fakeRunner(answers)
  return {
    runner,
    launcher: new Launcher({ platform: 'win32', runner, runtime: () => runtime, env }),
  }
}

const START: StartInput = {
  projectPath: 'C:\\Users\\me\\My Projects\\cart',
  mode: 'accept-edits',
  model: 'model-x',
  baseUrl: 'https://api.example.com/v1',
  apiKey: SECRET,
  wslDistro: undefined,
}

const PRICES = {
  currency: 'CNY',
  inputPerMillion: 2,
  cachedInputPerMillion: 0.2,
  outputPerMillion: 3,
  models: { big: { inputPerMillion: 4, cachedInputPerMillion: 0.4, outputPerMillion: 16 } },
}

describe('Launcher on Windows (injected wsl.exe)', () => {
  it('reads and saves prices with the kernel inside the WSL distribution', async () => {
    const answers = windowsAnswers()
    const { runner, launcher } = windowsLauncher((call) =>
      call.args.includes('pricing')
        ? ok(JSON.stringify({ file: '/home/me/.wanli/config.yaml', pricing: PRICES }))
        : answers(call),
    )
    expect(await launcher.pricing({ wslDistro: undefined }, PRICES)).toEqual({
      file: '/home/me/.wanli/config.yaml',
      pricing: PRICES,
      engine: 'wsl2',
      distro: 'Ubuntu-22.04',
    })
    const set = runner.calls.at(-1)
    expect(set?.args).toEqual([
      '-d',
      'Ubuntu-22.04',
      '--exec',
      '/home/me/.wanli/desktop-runtime/0.3.1/node/bin/node',
      '/home/me/.wanli/desktop-runtime/0.3.1/dist/bin.js',
      'pricing',
      'set',
      '--json',
    ])
    expect(JSON.parse(set?.input ?? '')).toEqual(PRICES)
    expect(runner.calls.some((call) => call.kind === 'spawn')).toBe(false)
  })

  it('says what the kernel said when prices cannot be saved, and trusts no malformed answer', async () => {
    const answers = windowsAnswers()
    const failing = windowsLauncher((call) =>
      call.args.includes('pricing')
        ? {
            code: 1,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from('wanli: /home/me/.wanli/config.yaml: cannot parse YAML\n'),
          }
        : answers(call),
    )
    await expect(failing.launcher.pricing({ wslDistro: undefined }, PRICES)).rejects.toThrow(
      /没能保存单价.*cannot parse YAML/,
    )
    const odd = windowsLauncher((call) =>
      call.args.includes('pricing')
        ? ok(JSON.stringify({ file: '/x', pricing: { currency: 'USD', inputPerMillion: -5 } }))
        : answers(call),
    )
    await expect(odd.launcher.pricing({ wslDistro: undefined })).rejects.toThrow(/格式不对/)
  })

  it('starts wanli serve through wsl.exe in the default WSL 2 distribution', async () => {
    const { runner, launcher } = windowsLauncher(windowsAnswers())
    await launcher.start(START)

    expect(runner.calls.map((call) => [call.kind, call.file, call.args.slice(0, 4)])).toEqual([
      ['run', 'wsl.exe', ['-l', '-v']],
      ['run', 'wsl.exe', ['-d', 'Ubuntu-22.04', '--exec', 'sh']],
      ['run', 'wsl.exe', ['-d', 'Ubuntu-22.04', '--exec', 'test']],
      ['spawn', 'wsl.exe', ['-d', 'Ubuntu-22.04', '--cd', '/mnt/c/Users/me/My Projects/cart']],
    ])
    const spawned = runner.calls[3]
    expect(spawned?.args).toEqual([
      '-d',
      'Ubuntu-22.04',
      '--cd',
      '/mnt/c/Users/me/My Projects/cart',
      '--exec',
      '/home/me/.wanli/desktop-runtime/0.3.1/node/bin/node',
      '/home/me/.wanli/desktop-runtime/0.3.1/dist/bin.js',
      'serve',
      '--mode',
      'accept-edits',
      '--model',
      'model-x',
      '--base-url',
      'https://api.example.com/v1',
      '--api-key-env',
      API_KEY_ENV,
    ])
    expect(spawned?.cwd).toBeUndefined()
  })

  it('passes the key only through the environment and WSLENV, never in arguments or scripts', async () => {
    const { runner, launcher } = windowsLauncher(windowsAnswers())
    await launcher.start(START)
    const spawned = runner.calls[3]
    expect(spawned?.env?.[API_KEY_ENV]).toBe(SECRET)
    expect(spawned?.env?.WANLI_HOME).toBeUndefined()
    expect(spawned?.env?.WSLENV).toBe(`GOPATH/l:${API_KEY_ENV}/u`)
    for (const call of runner.calls) {
      expect(call.args.join(' ')).not.toContain(SECRET)
      expect(call.input ?? '').not.toContain(SECRET)
      if (call.kind === 'run') expect(call.env?.[API_KEY_ENV]).toBeUndefined()
    }
  })

  it('leaves the key variable out when no key is stored, even if the app inherited one', async () => {
    const { runner, launcher } = windowsLauncher(windowsAnswers(), BUNDLED, {
      [API_KEY_ENV]: 'inherited',
    })
    await launcher.start({ ...START, apiKey: undefined, model: '', baseUrl: '' })
    const spawned = runner.calls[3]
    expect(spawned?.env?.[API_KEY_ENV]).toBeUndefined()
    expect(spawned?.env?.WSLENV ?? '').not.toContain(API_KEY_ENV)
    for (const flag of ['--model', '--api', '--base-url', '--api-key-env']) {
      expect(spawned?.args).not.toContain(flag)
    }
  })

  it('installs the bundled runtime from the converted resources path', async () => {
    const { runner, launcher } = windowsLauncher(windowsAnswers())
    await launcher.environment({ wslDistro: undefined })
    const script = runner.calls[1]?.input ?? ''
    expect(runner.calls[1]?.args).toEqual(['-d', 'Ubuntu-22.04', '--exec', 'sh', '-s'])
    expect(script).toContain("version='0.3.1'")
    expect(script).toContain("src='/mnt/c/Program Files/Wanli/resources/runtime'")
    expect(script).toContain("node_rel='node/bin/node'")
  })

  it('uses the distribution named in the settings', async () => {
    const list = ok(utf16('NAME STATE VERSION\r\n* Ubuntu Running 2\r\n  Debian Stopped 2\r\n'))
    const { runner, launcher } = windowsLauncher(windowsAnswers({ list }))
    await launcher.start({ ...START, wslDistro: 'debian' })
    expect(runner.calls[3]?.args.slice(0, 2)).toEqual(['-d', 'Debian'])
  })

  it('maps a folder inside the distribution and refuses one of another distribution', async () => {
    const { runner, launcher } = windowsLauncher(windowsAnswers())
    await launcher.start({
      ...START,
      projectPath: '\\\\wsl.localhost\\Ubuntu-22.04\\home\\me\\cart',
    })
    expect(runner.calls[3]?.args[3]).toBe('/home/me/cart')
    await expect(
      launcher.start({ ...START, projectPath: '\\\\wsl$\\Debian\\home\\me\\cart' }),
    ).rejects.toThrow(/Debian/)
    await expect(launcher.start({ ...START, projectPath: '\\\\nas\\share\\cart' })).rejects.toThrow(
      /网络共享/,
    )
    expect(runner.calls.filter((call) => call.kind === 'spawn')).toHaveLength(1)
  })

  it('in development runs the repository build with the node of the distribution', async () => {
    const dev: RuntimeSource = { kind: 'dev', entry: 'D:\\src\\wanli\\dist\\bin.js', node: 'node' }
    const { runner, launcher } = windowsLauncher(
      windowsAnswers({ facts: 'home=/home/me\nbwrap=1\nrg=1\nnode=v22.18.0\ndone=1\n' }),
      dev,
    )
    await launcher.start(START)
    expect(runner.calls[3]?.args.slice(4, 8)).toEqual([
      '--exec',
      'node',
      '/mnt/d/src/wanli/dist/bin.js',
      'serve',
    ])
  })

  describe('environment() says what is missing and starts nothing', () => {
    const check = async (
      answers: (call: Call) => RunResult,
      reason: RegExp,
      fix: RegExp | undefined,
      runtime: RuntimeSource = BUNDLED,
    ): Promise<void> => {
      const { runner, launcher } = windowsLauncher(answers, runtime)
      const status = await launcher.environment({ wslDistro: undefined })
      expect(status).toMatchObject({ ok: false, platform: 'win32' })
      if (status.ok) return
      expect(status.reason).toMatch(reason)
      if (fix === undefined) expect(status.fix).toBeUndefined()
      else expect(status.fix).toMatch(fix)
      await expect(launcher.start(START)).rejects.toThrow(reason)
      expect(runner.calls.filter((call) => call.kind === 'spawn')).toEqual([])
    }

    it('WSL is not installed', () =>
      check(
        () => ({
          code: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          failure: 'not_found',
        }),
        /没有安装 WSL/,
        /wsl --install/,
      ))

    it('no distribution is installed', () =>
      check(
        windowsAnswers({
          list: {
            code: 1,
            stdout: utf16('适用于 Linux 的 Windows 子系统没有已安装的分发版。\r\n'),
            stderr: Buffer.alloc(0),
          },
        }),
        /没有可用的 Linux 发行版。适用于 Linux 的 Windows 子系统没有已安装的分发版/,
        /wsl --install -d Ubuntu/,
      ))

    it('only Docker Desktop distributions exist', () =>
      check(
        windowsAnswers({ list: ok(utf16('NAME STATE VERSION\r\n* docker-desktop Running 2\r\n')) }),
        /Docker/,
        /wsl --install -d Ubuntu/,
      ))

    it('the distribution is WSL 1', () =>
      check(
        windowsAnswers({ list: ok(utf16('NAME STATE VERSION\r\n* Legacy Running 1\r\n')) }),
        /WSL 1/,
        /wsl --set-version Legacy 2/,
      ))

    it('the version column cannot be read', () =>
      check(
        windowsAnswers({ list: ok(utf16('NAME STATE VERSION\r\n* Ubuntu Running ?\r\n')) }),
        /无法确认/,
        /wsl --update/,
      ))

    it('bubblewrap and ripgrep are missing', () =>
      check(
        windowsAnswers({ facts: 'home=/home/me\ndone=1\n' }),
        /缺少 bubblewrap 和 ripgrep/,
        /wsl -d Ubuntu-22\.04 -u root .*apt-get install -y bubblewrap ripgrep/,
      ))

    it('only ripgrep is missing', () =>
      check(
        windowsAnswers({ facts: 'home=/home/me\nbwrap=1\ndone=1\n' }),
        /缺少 ripgrep/,
        /apt-get install -y ripgrep"/,
      ))

    it('the runtime could not be installed', () =>
      check(
        windowsAnswers({ facts: 'home=/home/me\nbwrap=1\nrg=1\ndone=1\n' }),
        /没能把运行环境（版本 0\.3\.1）/,
        /磁盘空间/,
      ))

    it('the check script did not run to its end', () =>
      check(
        (call) =>
          call.args[0] === '-l'
            ? ok(LIST)
            : { code: 1, stdout: Buffer.alloc(0), stderr: utf16('发行版无法启动。\r\n') },
        /无法在WSL 发行版“Ubuntu-22\.04”里运行检查脚本。（发行版无法启动。）/,
        undefined,
      ))

    it('node in the distribution is too old for development', () =>
      check(
        windowsAnswers({ facts: 'home=/home/me\nbwrap=1\nrg=1\nnode=v20.11.0\ndone=1\n' }),
        /v20\.11\.0/,
        /22\.18/,
        { kind: 'dev', entry: 'D:\\src\\dist\\bin.js', node: 'node' },
      ))
  })

  it('reports a distribution of the settings that does not exist', async () => {
    const { launcher } = windowsLauncher(windowsAnswers())
    const status = await launcher.environment({ wslDistro: 'Arch' })
    expect(status).toMatchObject({ ok: false })
    if (!status.ok) expect(status.reason).toMatch(/Arch.*Ubuntu-22\.04、Legacy、docker-desktop/)
  })

  it('reports a healthy machine', async () => {
    const { launcher } = windowsLauncher(windowsAnswers())
    expect(await launcher.environment({ wslDistro: undefined })).toEqual({
      ok: true,
      platform: 'win32',
      detail: 'WSL 发行版“Ubuntu-22.04” · bubblewrap · ripgrep · 运行环境 0.3.1',
    })
  })

  it('refuses a project folder the distribution cannot open, and starts nothing', async () => {
    const gone: RunResult = { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
    const { runner, launcher } = windowsLauncher(windowsAnswers({ project: gone }))
    await expect(launcher.start(START)).rejects.toThrow(/项目文件夹不存在/)
    expect(runner.calls[2]?.args.slice(-3)).toEqual([
      'test',
      '-d',
      '/mnt/c/Users/me/My Projects/cart',
    ])
    expect(runner.calls.filter((call) => call.kind === 'spawn')).toEqual([])
  })
})

describe('Launcher on Windows with the native engine', () => {
  const NODE = 'C:\\Program Files\\Wanli\\resources\\runtime-win\\node\\node.exe'
  const ENTRY = 'C:\\Program Files\\Wanli\\resources\\runtime-win\\kernel\\dist\\bin.js'
  const NOTICE = 'Native Windows sandbox\n\n  - A program in the sandbox can capture the screen.'

  function nativeLauncher(
    overrides: {
      version?: string
      acknowledged?: boolean
      cli?: (args: string[]) => RunResult | undefined
      directories?: string[]
      platform?: NodeJS.Platform
    } = {},
  ) {
    let acknowledged = overrides.acknowledged ?? false
    const runner = fakeRunner((call) => {
      if (call.file !== NODE)
        return {
          code: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          failure: 'not_found',
        }
      if (call.args[0] === '--version') return ok(`${overrides.version ?? 'v24.23.0'}\r\n`)
      const args = call.args.slice(2)
      const scripted = overrides.cli?.(args)
      if (scripted !== undefined) return scripted
      if (args[0] === 'notice')
        return ok(
          `${NOTICE}\r\n\r\nTo accept this and allow native mode: wanli native-sandbox acknowledge\r\n`,
        )
      if (args[0] === 'acknowledge' && args[1] === '--yes') acknowledged = true
      if (args[0] === 'revoke') acknowledged = false
      if (args[0] === 'status') {
        return ok(
          JSON.stringify({
            platform: 'win32',
            requested: false,
            acknowledged,
            ...(acknowledged ? { acknowledgedAt: '2026-12-04T00:00:00.000Z' } : {}),
            fallback: 'wsl2',
          }),
        )
      }
      return ok('')
    })
    const launcher = new Launcher({
      platform: overrides.platform ?? 'win32',
      runner,
      runtime: () => BUNDLED,
      nativeRuntime: () => ({ node: NODE, entry: ENTRY, version: '0.3.1-abc' }),
      env: { PATH: 'C:\\Windows', [API_KEY_ENV]: 'stale', ELECTRON_RUN_AS_NODE: '1' },
      isDirectory: (path) => (overrides.directories ?? [START.projectPath]).includes(path),
    })
    return { runner, launcher }
  }

  it('starts the Windows kernel in the project with the engine as the user chose it', async () => {
    const { runner, launcher } = nativeLauncher()
    const started = await launcher.start({ ...START, engine: 'native' })
    expect(started.engine).toBe('native')
    const spawned = runner.calls.at(-1)
    expect(spawned).toMatchObject({ kind: 'spawn', file: NODE, cwd: START.projectPath })
    expect(spawned?.args).toEqual([
      ENTRY,
      'serve',
      '--mode',
      'accept-edits',
      '--windows-sandbox',
      'mxc',
      '--model',
      'model-x',
      '--base-url',
      'https://api.example.com/v1',
      '--api-key-env',
      API_KEY_ENV,
    ])
    expect(spawned?.env?.[API_KEY_ENV]).toBe(SECRET)
    expect(spawned?.env?.ELECTRON_RUN_AS_NODE).toBeUndefined()
    // WSL is not involved at all.
    expect(runner.calls.some((call) => call.file === 'wsl.exe')).toBe(false)
    for (const call of runner.calls) expect(call.args.join(' ')).not.toContain(SECRET)
  })

  it('keeps the WSL 2 path for every other engine value', async () => {
    for (const engine of [undefined, 'wsl2'] as const) {
      const { runner, launcher } = windowsLauncher(windowsAnswers())
      const started = await launcher.start({ ...START, ...(engine ? { engine } : {}) })
      expect(started.engine).toBe('wsl2')
      expect(runner.calls.every((call) => call.file === 'wsl.exe')).toBe(true)
      expect(runner.calls.at(-1)?.args).not.toContain('--windows-sandbox')
    }
  })

  it('starts nothing when the bundled Node is too old for MXC or the project is gone', async () => {
    const old = nativeLauncher({ version: 'v22.23.5' })
    await expect(old.launcher.start({ ...START, engine: 'native' })).rejects.toThrow(/24\.21/)
    expect(
      await old.launcher.environment({ wslDistro: undefined, engine: 'native' }),
    ).toMatchObject({ ok: false, fix: expect.stringContaining('WSL 2') })
    const gone = nativeLauncher({ directories: [] })
    await expect(gone.launcher.start({ ...START, engine: 'native' })).rejects.toThrow(/项目文件夹/)
    for (const { runner } of [old, gone]) {
      expect(runner.calls.some((call) => call.kind === 'spawn')).toBe(false)
    }
  })

  it('reports a healthy native runtime, and refuses native outside Windows', async () => {
    const { launcher } = nativeLauncher()
    expect(await launcher.environment({ wslDistro: undefined, engine: 'native' })).toEqual({
      ok: true,
      platform: 'win32',
      detail: 'Windows 原生 · MXC 进程容器 · Node 24.23.0 · 运行环境 0.3.1-abc',
    })
    const linux = nativeLauncher({ platform: 'linux' })
    await expect(linux.launcher.start({ ...START, engine: 'native' })).rejects.toThrow(/Windows 11/)
    expect(await linux.launcher.nativeSandbox('status')).toMatchObject({
      available: false,
      acknowledged: false,
    })
    expect(linux.runner.calls).toEqual([])
  })

  it('reads, records and withdraws the acknowledgement with the kernel CLI', async () => {
    const { runner, launcher } = nativeLauncher()
    expect(await launcher.nativeSandbox('status')).toEqual({
      available: true,
      acknowledged: false,
      notice: NOTICE,
    })
    expect(runner.calls.some((call) => call.args.includes('acknowledge'))).toBe(false)

    expect(await launcher.nativeSandbox('acknowledge')).toEqual({
      available: true,
      acknowledged: true,
      acknowledgedAt: '2026-12-04T00:00:00.000Z',
      notice: NOTICE,
    })
    expect(runner.calls.find((call) => call.args.includes('acknowledge'))?.args).toEqual([
      ENTRY,
      'native-sandbox',
      'acknowledge',
      '--yes',
    ])
    expect((await launcher.nativeSandbox('revoke')).acknowledged).toBe(false)
    for (const call of runner.calls) expect(call.env?.[API_KEY_ENV]).toBeUndefined()
  })

  it('reads and saves the prices of the Windows user config with the Windows kernel', async () => {
    const seen: { args: string[] }[] = []
    const { runner, launcher } = nativeLauncher({
      cli: (args) => {
        // The fake hands over what follows the entry and the command name.
        if (args[0] !== 'show' && args[0] !== 'set') return undefined
        seen.push({ args })
        return ok(JSON.stringify({ file: 'C:\\Users\\me\\.wanli\\config.yaml', pricing: PRICES }))
      },
    })
    const settings = { wslDistro: undefined, engine: 'native' as const }
    expect(await launcher.pricing(settings)).toEqual({
      file: 'C:\\Users\\me\\.wanli\\config.yaml',
      pricing: PRICES,
      engine: 'native',
    })
    await launcher.pricing(settings, PRICES)
    expect(seen.map((call) => call.args)).toEqual([
      ['show', '--json'],
      ['set', '--json'],
    ])
    expect(runner.calls.at(-1)?.args).toEqual([ENTRY, 'pricing', 'set', '--json'])
    const set = runner.calls.at(-1)
    // On stdin: a price is never part of a command line, and no key is handed over.
    expect(JSON.parse(set?.input ?? '')).toEqual(PRICES)
    expect(set?.args.join(' ')).not.toContain('CNY')
    for (const call of runner.calls) expect(call.env?.[API_KEY_ENV]).toBeUndefined()
    expect(runner.calls.every((call) => call.file !== 'wsl.exe')).toBe(true)
  })

  it('does not report an acknowledgement the kernel did not confirm', async () => {
    const failing = nativeLauncher({
      cli: (args) =>
        args[0] === 'acknowledge'
          ? { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('EPERM: cannot write') }
          : undefined,
    })
    await expect(failing.launcher.nativeSandbox('acknowledge')).rejects.toThrow(/EPERM/)
    const garbled = nativeLauncher({
      cli: (args) => (args[0] === 'status' ? ok('yes') : undefined),
    })
    await expect(garbled.launcher.nativeSandbox('status')).rejects.toThrow(/格式不对/)
  })

  it('knows which Node versions the MXC SDK works on', () => {
    expect(['v24.21.0', 'v24.23.0', 'v26.8.0', 'v27.0.0'].map(nodeRunsMxc)).toEqual([
      true,
      true,
      true,
      true,
    ])
    expect(['v22.23.5', 'v24.20.9', 'v25.9.0', 'v26.7.0', ''].map(nodeRunsMxc)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ])
  })
})

describe('Launcher on unsupported platforms', () => {
  it('refuses on macOS', async () => {
    const runner = fakeRunner(() => ok(''))
    const launcher = new Launcher({ platform: 'darwin', runner, runtime: () => BUNDLED })
    expect(await launcher.environment({ wslDistro: undefined })).toMatchObject({
      ok: false,
      platform: 'darwin',
    })
    expect(runner.calls).toEqual([])
  })
})

// Runs the real shell and Node scripts; `bwrap` and `rg` are stand-ins on a private PATH.
describe.skipIf(process.platform === 'win32')('Launcher on Linux (real scripts)', () => {
  let dir: string
  let home: string
  let bin: string
  let project: string
  let env: NodeJS.ProcessEnv

  const tool = (name: string): void => {
    writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n')
    chmodSync(join(bin, name), 0o755)
  }

  /** A `resources/runtime` whose "node" and harness are tiny scripts; `yaml` is the real package. */
  const bundle = (version: string): RuntimeSource => {
    const runtime = join(dir, `resources-${version}`, 'runtime')
    mkdirSync(join(runtime, 'node', 'bin'), { recursive: true })
    mkdirSync(join(runtime, 'dist'), { recursive: true })
    mkdirSync(join(runtime, 'node_modules', 'yaml'), { recursive: true })
    writeFileSync(
      join(runtime, 'node', 'bin', 'node'),
      `#!/bin/sh\nexec "${process.execPath}" "$@"\n`,
    )
    chmodSync(join(runtime, 'node', 'bin', 'node'), 0o644)
    writeFileSync(
      join(runtime, 'dist', 'bin.js'),
      `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), keyLength: (process.env.${API_KEY_ENV} ?? '').length, version: ${JSON.stringify(version)} }) + '\\n')\n`,
    )
    writeFileSync(
      join(runtime, 'node_modules', 'yaml', 'package.json'),
      JSON.stringify({ name: 'yaml', main: 'index.js' }),
    )
    writeFileSync(
      join(runtime, 'node_modules', 'yaml', 'index.js'),
      `module.exports = require(${JSON.stringify(yamlPath)})\n`,
    )
    return { kind: 'bundled', dir: runtime, version, node: 'node/bin/node', entry: 'dist/bin.js' }
  }

  // The repository root has `yaml` as a runtime dependency of the harness.
  const yamlPath = join(dirname(dirname(dirname(import.meta.dirname))), 'node_modules', 'yaml')

  const launcherFor = (runtime: RuntimeSource): Launcher =>
    new Launcher({ platform: 'linux', runner: nodeProcessRunner, runtime: () => runtime, env })

  const output = (child: HarnessProcess): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      child.stdout?.on('data', (chunk) => chunks.push(chunk))
      child.on('error', reject)
      child.on('exit', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>)
        } catch (error) {
          reject(error as Error)
        }
      })
    })

  const input = (overrides: Partial<StartInput> = {}): StartInput => ({
    projectPath: project,
    mode: 'default',
    model: '',
    baseUrl: '',
    apiKey: undefined,
    wslDistro: undefined,
    ...overrides,
  })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wanli-launcher-'))
    home = join(dir, 'home')
    bin = join(dir, 'bin')
    project = join(dir, 'my project')
    for (const path of [home, bin, project]) mkdirSync(path)
    tool('bwrap')
    tool('rg')
    env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, [API_KEY_ENV]: 'inherited-must-not-leak' }
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('installs the bundled runtime once, and again when the version changes', async () => {
    const launcher = launcherFor(bundle('1.0.0'))
    const status = await launcher.environment({ wslDistro: undefined })
    expect(status).toEqual({
      ok: true,
      platform: 'linux',
      detail: '本机 · bubblewrap · ripgrep · 运行环境 1.0.0',
    })
    const installed = join(home, '.wanli', 'desktop-runtime', '1.0.0')
    expect(existsSync(join(installed, '.complete'))).toBe(true)

    // A second check must not copy again: a file added by hand survives.
    writeFileSync(join(installed, 'marker'), 'kept')
    await launcher.environment({ wslDistro: undefined })
    expect(readFileSync(join(installed, 'marker'), 'utf8')).toBe('kept')

    await launcherFor(bundle('1.1.0')).environment({ wslDistro: undefined })
    expect(existsSync(join(home, '.wanli', 'desktop-runtime', '1.1.0', 'dist', 'bin.js'))).toBe(
      true,
    )
    expect(existsSync(installed)).toBe(false)
  })

  it('replaces an installation that was interrupted', async () => {
    const half = join(home, '.wanli', 'desktop-runtime', '1.0.0')
    mkdirSync(half, { recursive: true })
    writeFileSync(join(half, 'leftover'), '')
    await launcherFor(bundle('1.0.0')).environment({ wslDistro: undefined })
    expect(existsSync(join(half, 'leftover'))).toBe(false)
    expect(existsSync(join(half, 'dist', 'bin.js'))).toBe(true)
  })

  it('starts the harness in the project with mode, model, address and key', async () => {
    const started = await launcherFor(bundle('1.0.0')).start(
      input({
        mode: 'read-only',
        model: 'model-x',
        api: 'gemini',
        baseUrl: 'https://api.example.com/v1',
        apiKey: SECRET,
      }),
    )
    expect(await output(started.process)).toEqual({
      argv: [
        'serve',
        '--mode',
        'read-only',
        '--model',
        'model-x',
        '--api',
        'gemini',
        '--base-url',
        'https://api.example.com/v1',
        '--api-key-env',
        API_KEY_ENV,
      ],
      cwd: project,
      keyLength: SECRET.length,
      version: '1.0.0',
    })
  })

  it('does not hand over a key when none is stored', async () => {
    const started = await launcherFor(bundle('1.0.0')).start(input())
    expect(await output(started.process)).toMatchObject({
      argv: ['serve', '--mode', 'default'],
      keyLength: 0,
    })
  })

  it('leaves the harness home alone: no WANLI_HOME, nothing written under ~/.wanli but the runtime', async () => {
    mkdirSync(join(home, '.wanli'), { recursive: true })
    const userConfig = join(home, '.wanli', 'config.yaml')
    writeFileSync(userConfig, 'provider:\n  baseUrl: https://user.example\n')
    await output(
      (
        await launcherFor(bundle('1.0.0')).start(
          input({ baseUrl: 'https://api.example.com/v1', apiKey: SECRET }),
        )
      ).process,
    )
    expect(readFileSync(userConfig, 'utf8')).toBe('provider:\n  baseUrl: https://user.example\n')
    expect(readdirSync(join(home, '.wanli')).sort()).toEqual(['config.yaml', 'desktop-runtime'])
  })

  it('refuses a project folder that does not exist, and a relative one', async () => {
    const launcher = launcherFor(bundle('1.0.0'))
    await expect(launcher.start(input({ projectPath: join(dir, 'gone') }))).rejects.toThrow(
      /项目文件夹不存在/,
    )
    await expect(launcher.start(input({ projectPath: 'relative/path' }))).rejects.toThrow(
      /绝对路径/,
    )
  })

  it('refuses to start without bubblewrap', async () => {
    rmSync(join(bin, 'bwrap'))
    env.PATH = bin
    const launcher = launcherFor(bundle('1.0.0'))
    // `sh` itself must still be found; only the tools are missing.
    env.PATH = `${bin}:${dirname(process.execPath)}`
    const shDir = ['/usr/bin', '/bin'].find((candidate) => existsSync(join(candidate, 'sh')))
    if (shDir === undefined || existsSync(join(shDir, 'bwrap'))) {
      // The machine has bwrap next to sh: point PATH at copies of the few tools the script needs.
      for (const name of ['sh', 'cp', 'rm', 'mv', 'mkdir', 'chmod']) {
        writeFileSync(join(bin, name), `#!/bin/sh\nexec ${shDir ?? '/bin'}/${name} "$@"\n`)
        chmodSync(join(bin, name), 0o755)
      }
      env.PATH = bin
    }
    const status = await launcher.environment({ wslDistro: undefined })
    expect(status).toMatchObject({ ok: false, platform: 'linux' })
    if (!status.ok) {
      expect(status.reason).toMatch(/缺少 bubblewrap/)
      expect(status.fix).toMatch(/apt install bubblewrap/)
    }
    await expect(launcher.start(input())).rejects.toThrow(/缺少 bubblewrap/)
  })

  it('in development checks the node version', async () => {
    const entry = join(dir, 'bin.js')
    writeFileSync(entry, '')
    const old = join(bin, 'oldnode')
    writeFileSync(old, '#!/bin/sh\necho v20.0.0\n')
    chmodSync(old, 0o755)
    const status = await launcherFor({ kind: 'dev', entry, node: old }).environment({
      wslDistro: undefined,
    })
    expect(status).toMatchObject({ ok: false })
    if (!status.ok) expect(status.reason).toMatch(/v20\.0\.0/)

    const good = await launcherFor({ kind: 'dev', entry, node: process.execPath }).environment({
      wslDistro: undefined,
    })
    expect(good.ok, JSON.stringify(good)).toBe(process.versions.node >= '22.18')
  })
})
