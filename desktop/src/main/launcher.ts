import { statSync } from 'node:fs'
import { isAbsolute, win32 } from 'node:path'
import type { PermissionMode, PricingConfig } from '../../../src/core/config.ts'
import type {
  EnvironmentStatus,
  NativeSandboxState,
  PricingState,
  SandboxEngine,
} from '../shared/api.ts'
import { checkPricing } from '../shared/pricing.ts'
import { DesktopError } from './errors.ts'
import type { ProcessRunner, RunResult } from './process-runner.ts'
import type { HarnessProcess } from './protocol-client.ts'
import type { NativeRuntime, RuntimeSource } from './runtime.ts'
import { buildWslenv, decodeWslOutput, parseDistroList, toWslPath } from './wsl.ts'
import type { WslDistro } from './wsl.ts'

/** The environment variable the stored key is handed over in; named to the harness with `--api-key-env`. */
export const API_KEY_ENV = 'WANLI_DESKTOP_API_KEY'

const MIN_NODE: readonly [number, number] = [22, 18]

type Platform = EnvironmentStatus['platform']

/** Something about this machine keeps harness processes from starting. */
export class EnvironmentProblem extends DesktopError {
  readonly fix: string | undefined

  constructor(reason: string, fix?: string) {
    super('environment', reason)
    this.name = 'EnvironmentProblem'
    this.fix = fix
  }
}

export interface StartInput {
  /** The project folder as the user picked it. */
  projectPath: string
  mode: PermissionMode
  /** Empty: whatever the harness is configured with (`~/.wanli/config.yaml` where it runs). */
  model: string
  /** Absent: as `model`. Becomes `--api`, with the trust of the user config. */
  api?: 'openai' | 'anthropic' | 'gemini'
  /** Empty: as `model`. */
  baseUrl: string
  /** Absent: the harness uses the key its own configuration names. */
  apiKey: string | undefined
  wslDistro: string | undefined
  /** `native` starts the kernel on Windows itself with the MXC sandbox; anything else is the WSL 2 path. */
  engine?: SandboxEngine
}

export interface StartedHarness {
  process: HarnessProcess
  /** Decodes what the process (or `wsl.exe` in front of it) wrote to stderr. */
  decode(bytes: Buffer): string
  /** What the process runs under; absent on Linux. */
  engine?: SandboxEngine
  /** The WSL distribution the process runs in; only on the WSL 2 path. */
  distro?: string
}

export interface LauncherOptions {
  platform: NodeJS.Platform
  runner: ProcessRunner
  /** Resolved lazily so a missing runtime is reported by `environment()`, not at start-up. */
  runtime(): RuntimeSource
  /** The app's own environment; the base of what harness processes get. */
  env?: NodeJS.ProcessEnv
  /** The Windows runtime for the native sandbox; throws a `DesktopError` saying what is missing. */
  nativeRuntime?(): NativeRuntime
  /** Whether a host path is a directory; replaced in tests. */
  isDirectory?(path: string): boolean
}

/** The Node the MXC SDK can be used from: its `spawn()` needs 24.21 in the 24 line, or 26.8. */
export function nodeRunsMxc(version: string): boolean {
  const match = /^v(\d+)\.(\d+)\.\d+/.exec(version)
  if (match === null) return false
  const [major, minor] = [Number(match[1]), Number(match[2])]
  if (major === 24) return minor >= 21
  if (major === 26) return minor >= 8
  return major > 26
}

/** How programs are run on the Linux side: directly, or through `wsl.exe` in a distribution. */
interface Target {
  label: string
  /** The WSL distribution this is; absent on Linux. */
  distro?: string
  /** Runs `argv` with `input` on stdin. */
  exec(argv: readonly string[], input: string, timeoutMs: number): Promise<RunResult>
  spawn(argv: readonly string[], cwd: string, extraEnv: Record<string, string>): HarnessProcess
  /** The Linux path of a path of the machine the app runs on. */
  path(hostPath: string): string
  decode(bytes: Buffer): string
  /** Shell commands for the user, phrased for where they have to be typed. */
  installPackagesFix(packages: readonly string[]): string
  nodeFix: string
}

interface Prepared {
  target: Target
  node: string
  entry: string
  detail: string
}

/**
 * Starts `wanli serve` processes: directly on Linux, inside a WSL 2
 * distribution on Windows. Refuses when the sandbox's prerequisites are
 * missing rather than starting anything unconfined.
 */
export class Launcher {
  readonly #platform: Platform | undefined
  readonly #runner: ProcessRunner
  readonly #runtime: () => RuntimeSource
  readonly #env: NodeJS.ProcessEnv
  readonly #nativeRuntime: (() => NativeRuntime) | undefined
  readonly #isDirectory: (path: string) => boolean
  #queue: Promise<unknown> = Promise.resolve()

  constructor(options: LauncherOptions) {
    const { platform } = options
    this.#platform =
      platform === 'win32' || platform === 'linux' || platform === 'darwin' ? platform : undefined
    this.#runner = options.runner
    this.#runtime = options.runtime
    this.#env = options.env ?? process.env
    this.#nativeRuntime = options.nativeRuntime
    this.#isDirectory =
      options.isDirectory ??
      ((path) => {
        try {
          return statSync(path).isDirectory()
        } catch {
          return false
        }
      })
  }

  /** Checks everything a harness process needs and installs the bundled runtime when it is not there yet. */
  async environment(settings: {
    wslDistro: string | undefined
    engine?: SandboxEngine
  }): Promise<EnvironmentStatus> {
    const platform = this.#platform ?? 'linux'
    try {
      if (settings.engine === 'native') {
        const native = await this.#prepareNative()
        return { ok: true, platform, detail: native.detail }
      }
      const prepared = await this.#prepare(settings.wslDistro)
      return { ok: true, platform, detail: prepared.detail }
    } catch (error) {
      if (error instanceof EnvironmentProblem) {
        return {
          ok: false,
          platform,
          reason: error.message,
          ...(error.fix === undefined ? {} : { fix: error.fix }),
        }
      }
      if (error instanceof DesktopError) return { ok: false, platform, reason: error.message }
      throw error
    }
  }

  /** Starts one `wanli serve` in the project folder. Rejects with a displayable message. */
  async start(input: StartInput): Promise<StartedHarness> {
    if (input.engine === 'native') return this.#startNative(input)
    const prepared = await this.#prepare(input.wslDistro)
    const { target, node, entry } = prepared
    const cwd = target.path(input.projectPath)
    const found = await target.exec(['test', '-d', cwd], '', 30_000)
    if (found.failure !== undefined || found.code !== 0) {
      throw new DesktopError('project_missing', `项目文件夹不存在或打不开：${cwd}`)
    }

    const argv = [node, entry, 'serve', '--mode', input.mode]
    if (input.model !== '') argv.push('--model', input.model)
    if (input.api !== undefined) argv.push('--api', input.api)
    if (input.baseUrl !== '') argv.push('--base-url', input.baseUrl)
    const extraEnv: Record<string, string> = {}
    if (input.apiKey !== undefined && input.apiKey !== '') {
      // Only the variable's name is an argument; the key stays in the environment.
      argv.push('--api-key-env', API_KEY_ENV)
      extraEnv[API_KEY_ENV] = input.apiKey
    }
    return {
      process: target.spawn(argv, cwd, extraEnv),
      decode: target.decode,
      ...(this.#platform === 'win32' ? { engine: 'wsl2' as const } : {}),
      ...(target.distro === undefined ? {} : { distro: target.distro }),
    }
  }

  /**
   * Runs `wanli native-sandbox <command>` with the Windows kernel, which owns the notice and the
   * acknowledgement file (`%USERPROFILE%\\.wanli\\native-sandbox.json`, the one the CLI writes).
   */
  async nativeSandbox(command: 'status' | 'acknowledge' | 'revoke'): Promise<NativeSandboxState> {
    let native: { node: string; entry: string; env: NodeJS.ProcessEnv }
    try {
      native = await this.#prepareNative()
    } catch (error) {
      if (!(error instanceof DesktopError)) throw error
      return { available: false, unavailable: error.message, acknowledged: false, notice: '' }
    }
    const cli = async (args: string[]): Promise<string> => {
      const result = await this.#runner.run(
        native.node,
        [native.entry, 'native-sandbox', ...args],
        { env: native.env, timeoutMs: 30_000 },
      )
      if (result.failure !== undefined || result.code !== 0) {
        throw new DesktopError(
          'native_sandbox',
          `内核没能完成 native-sandbox ${args[0] ?? ''}。${firstLines(result.stderr.toString('utf8'))}`.trim(),
        )
      }
      return result.stdout.toString('utf8')
    }
    if (command === 'acknowledge') await cli(['acknowledge', '--yes'])
    if (command === 'revoke') await cli(['revoke'])
    // What follows the notice tells a terminal user which command to type next.
    const notice =
      (await cli(['notice'])).replaceAll('\r\n', '\n').split('\n\nTo accept this')[0]?.trim() ?? ''
    let status: unknown
    try {
      status = JSON.parse(await cli(['status', '--json']))
    } catch (error) {
      if (error instanceof DesktopError) throw error
      throw new DesktopError('native_sandbox', '内核返回的原生沙箱状态格式不对。')
    }
    const fields =
      typeof status === 'object' && status !== null ? (status as Record<string, unknown>) : {}
    if (typeof fields.acknowledged !== 'boolean' || notice === '') {
      throw new DesktopError('native_sandbox', '内核返回的原生沙箱状态格式不对。')
    }
    return {
      available: true,
      acknowledged: fields.acknowledged,
      ...(typeof fields.acknowledgedAt === 'string'
        ? { acknowledgedAt: fields.acknowledgedAt }
        : {}),
      notice,
    }
  }

  /**
   * Runs `wanli pricing show`, or `set` with `next`, with the kernel of the engine: it owns the
   * user configuration (`~/.wanli/config.yaml` where it runs, inside WSL on the WSL 2 path).
   * Prices go in on stdin, never as arguments, and no key is handed over.
   */
  async pricing(
    settings: { wslDistro: string | undefined; engine?: SandboxEngine },
    next?: PricingConfig,
  ): Promise<PricingState> {
    const args = ['pricing', next === undefined ? 'show' : 'set', '--json']
    const input = next === undefined ? '' : JSON.stringify(next)
    let result: RunResult
    let decode: (bytes: Buffer) => string = (bytes) => bytes.toString('utf8')
    let engine: SandboxEngine | undefined
    let distro: string | undefined
    if (settings.engine === 'native') {
      const native = await this.#prepareNative()
      engine = 'native'
      result = await this.#runner.run(native.node, [native.entry, ...args], {
        env: native.env,
        input,
        timeoutMs: 30_000,
      })
    } else {
      const { target, node, entry } = await this.#prepare(settings.wslDistro)
      if (this.#platform === 'win32') engine = 'wsl2'
      distro = target.distro
      decode = target.decode
      result = await target.exec([node, entry, ...args], input, 30_000)
    }
    const failed = next === undefined ? '没能读取单价。' : '没能保存单价，原来的配置没有改动。'
    if (result.failure !== undefined || result.code !== 0) {
      // The kernel says what is wrong with the file or a value; that is the useful part.
      const said = firstLines(decode(result.stderr)).replace(/^wanli: /, '')
      throw new DesktopError('pricing', `${failed}${said}`)
    }
    try {
      const answer = JSON.parse(result.stdout.toString('utf8')) as unknown
      const fields =
        typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>) : {}
      if (typeof fields.file !== 'string') throw new Error('no file')
      return {
        pricing: checkPricing(fields.pricing),
        file: fields.file.slice(0, 1000),
        ...(engine === undefined ? {} : { engine }),
        ...(distro === undefined ? {} : { distro }),
      }
    } catch {
      throw new DesktopError('pricing', `${failed}内核返回的单价格式不对。`)
    }
  }

  async #prepareNative(): Promise<{
    node: string
    entry: string
    env: NodeJS.ProcessEnv
    detail: string
  }> {
    if (this.#platform !== 'win32') {
      throw new EnvironmentProblem('原生 MXC 沙箱只存在于 Windows 11。')
    }
    if (this.#nativeRuntime === undefined) {
      throw new EnvironmentProblem('这个版本的 Wanli 不带原生 Windows 运行环境。')
    }
    const runtime = this.#nativeRuntime()
    const env = { ...this.#env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env[API_KEY_ENV]
    const result = await this.#runner.run(runtime.node, ['--version'], { env, timeoutMs: 30_000 })
    const version = result.stdout.toString('utf8').trim()
    if (result.failure !== undefined || result.code !== 0 || !nodeRunsMxc(version)) {
      throw new EnvironmentProblem(
        `原生 Windows 运行环境里的 Node 无法使用${version === '' ? '' : `（${version}）`}：MXC 需要 Node 24.21 或 26.8 以上。没有它不会运行任何命令。`,
        '重新安装 Wanli，或在设置里把沙箱引擎改回 WSL 2。',
      )
    }
    return {
      node: runtime.node,
      entry: runtime.entry,
      env,
      detail: `Windows 原生 · MXC 进程容器 · Node ${version.replace(/^v/, '')} · 运行环境 ${runtime.version}`,
    }
  }

  async #startNative(input: StartInput): Promise<StartedHarness> {
    const native = await this.#prepareNative()
    const cwd = input.projectPath
    if (!win32.isAbsolute(cwd) || cwd.includes('\u0000') || !this.#isDirectory(cwd)) {
      throw new DesktopError('project_missing', `项目文件夹不存在或打不开：${cwd}`)
    }
    // The engine is passed as the user's choice; without the acknowledged notice or a working
    // process container the kernel refuses every command instead of running it unconfined.
    const argv = [native.entry, 'serve', '--mode', input.mode, '--windows-sandbox', 'mxc']
    if (input.model !== '') argv.push('--model', input.model)
    if (input.api !== undefined) argv.push('--api', input.api)
    if (input.baseUrl !== '') argv.push('--base-url', input.baseUrl)
    const env: NodeJS.ProcessEnv = { ...native.env }
    if (input.apiKey !== undefined && input.apiKey !== '') {
      argv.push('--api-key-env', API_KEY_ENV)
      env[API_KEY_ENV] = input.apiKey
    }
    return {
      process: this.#runner.spawn(native.node, argv, { cwd, env }),
      decode: (bytes) => bytes.toString('utf8'),
      engine: 'native',
    }
  }

  // One at a time: two installs of the runtime must not replace each other's files.
  #prepare(wslDistro: string | undefined): Promise<Prepared> {
    const run = this.#queue.then(() => this.#prepareNow(wslDistro))
    this.#queue = run.catch(() => {})
    return run
  }

  async #prepareNow(wslDistro: string | undefined): Promise<Prepared> {
    const target = await this.#target(wslDistro)
    const runtime = this.#runtime()
    const script = setupScript(
      runtime.kind === 'bundled'
        ? { version: runtime.version, source: target.path(runtime.dir), node: runtime.node }
        : { devNode: runtime.node },
    )
    const result = await target.exec(['sh', '-s'], script, 180_000)
    const facts = parseFacts(result.stdout.toString('utf8'))
    const home = facts.get('home') ?? ''
    if (result.failure !== undefined || facts.get('done') !== '1' || !isLinuxAbsolute(home)) {
      throw new EnvironmentProblem(
        `无法在${target.label}里运行检查脚本。${describeFailure(result, target)}`.trim(),
      )
    }

    const missing = [
      ...(facts.get('bwrap') === '1' ? [] : ['bubblewrap']),
      ...(facts.get('rg') === '1' ? [] : ['ripgrep']),
    ]
    if (missing.length > 0) {
      throw new EnvironmentProblem(
        `${target.label}里缺少 ${missing.join(' 和 ')}。${missing.includes('bubblewrap') ? '没有 bubblewrap 就没有沙箱，Wanli 不会在无沙箱的情况下运行。' : ''}`,
        target.installPackagesFix(missing),
      )
    }

    if (runtime.kind === 'bundled') {
      const installed = facts.get('runtime') ?? ''
      if (!isLinuxAbsolute(installed)) {
        throw new EnvironmentProblem(
          `没能把运行环境（版本 ${runtime.version}）装进${target.label}的 ~/.wanli/desktop-runtime/。${describeFailure(result, target)}`.trim(),
          `请确认${target.label}里的主目录可写、磁盘空间足够（约需 200 MB），然后重试。`,
        )
      }
      return {
        target,
        node: `${installed}/${runtime.node}`,
        entry: `${installed}/${runtime.entry}`,
        detail: `${target.label} · bubblewrap · ripgrep · 运行环境 ${runtime.version}`,
      }
    }

    const nodeVersion = facts.get('node') ?? ''
    if (!nodeIsRecentEnough(nodeVersion)) {
      throw new EnvironmentProblem(
        nodeVersion === ''
          ? `${target.label}里找不到 node。从源码运行需要 Node ${MIN_NODE.join('.')} 或更新的版本。`
          : `${target.label}里的 Node 是 ${nodeVersion}，需要 ${MIN_NODE.join('.')} 或更新的版本。`,
        target.nodeFix,
      )
    }
    return {
      target,
      node: runtime.node,
      entry: target.path(runtime.entry),
      detail: `${target.label} · bubblewrap · ripgrep · Node ${nodeVersion}（开发模式）`,
    }
  }

  async #target(wslDistro: string | undefined): Promise<Target> {
    if (this.#platform === 'linux') return this.#linuxTarget()
    if (this.#platform === 'win32') return this.#wslTarget(await this.#pickDistro(wslDistro))
    throw new EnvironmentProblem('Wanli 桌面端目前只支持 Windows（通过 WSL 2）和 Linux。')
  }

  #linuxTarget(): Target {
    const runner = this.#runner
    const env = { ...this.#env }
    // Electron sets this for its own helpers; the harness must not inherit a stale key either.
    delete env.ELECTRON_RUN_AS_NODE
    delete env[API_KEY_ENV]
    return {
      label: '本机',
      exec: (argv, input, timeoutMs) =>
        runner.run(argv[0] ?? '', argv.slice(1), { env, input, timeoutMs }),
      spawn: (argv, cwd, extraEnv) =>
        runner.spawn(argv[0] ?? '', argv.slice(1), { cwd, env: { ...env, ...extraEnv } }),
      path: (hostPath) => {
        if (!isAbsolute(hostPath) || hostPath.includes('\u0000')) {
          throw new DesktopError('bad_path', `不是绝对路径：${hostPath}`)
        }
        return hostPath
      },
      decode: (bytes) => bytes.toString('utf8'),
      installPackagesFix: (packages) =>
        `sudo apt install ${packages.join(' ')}    # 其他发行版请用对应的包管理器`,
      nodeFix: `安装 Node ${MIN_NODE.join('.')} 或更新的版本（https://nodejs.org），并确认它在 PATH 里。`,
    }
  }

  #wslTarget(distro: string): Target {
    const runner = this.#runner
    const env = { ...this.#env }
    delete env[API_KEY_ENV]
    return {
      label: `WSL 发行版“${distro}”`,
      distro,
      exec: (argv, input, timeoutMs) =>
        runner.run('wsl.exe', ['-d', distro, '--exec', ...argv], { env, input, timeoutMs }),
      spawn: (argv, cwd, extraEnv) =>
        // The key travels in the environment of wsl.exe and crosses into WSL through WSLENV; it is never an argument.
        runner.spawn('wsl.exe', ['-d', distro, '--cd', cwd, '--exec', ...argv], {
          env: { ...env, ...extraEnv, WSLENV: buildWslenv(env.WSLENV, Object.keys(extraEnv)) },
        }),
      path: (hostPath) => toWslPath(hostPath, distro),
      decode: decodeWslOutput,
      installPackagesFix: (packages) =>
        `wsl -d ${distro} -u root -- sh -c "apt-get update && apt-get install -y ${packages.join(' ')}"    # 在 PowerShell 里运行；非 Debian/Ubuntu 发行版请用对应的包管理器`,
      nodeFix: `在发行版里安装 Node ${MIN_NODE.join('.')} 或更新的版本，并确认 wsl -d ${distro} --exec node --version 能运行。`,
    }
  }

  async #pickDistro(wanted: string | undefined): Promise<string> {
    const env = { ...this.#env }
    delete env[API_KEY_ENV]
    const result = await this.#runner.run('wsl.exe', ['-l', '-v'], { env, timeoutMs: 30_000 })
    if (result.failure === 'not_found') {
      throw new EnvironmentProblem(
        '这台电脑没有安装 WSL。Wanli 在 Windows 上需要 WSL 2 来提供沙箱，没有它不会运行任何命令。',
        'wsl --install    # 在管理员 PowerShell 里运行，完成后重启电脑',
      )
    }
    const distros =
      result.failure === undefined ? parseDistroList(decodeWslOutput(result.stdout)) : []
    if (result.failure !== undefined || distros.length === 0) {
      const said = decodeWslOutput(result.stdout.length > 0 ? result.stdout : result.stderr)
      throw new EnvironmentProblem(
        `WSL 里还没有可用的 Linux 发行版。${firstLines(said)}`.trim(),
        'wsl --install -d Ubuntu    # 在 PowerShell 里运行；如提示需要更新，先运行 wsl --update',
      )
    }

    let chosen: WslDistro | undefined
    if (wanted !== undefined) {
      chosen = distros.find((distro) => distro.name.toLowerCase() === wanted.toLowerCase())
      if (chosen === undefined) {
        throw new EnvironmentProblem(
          `找不到设置里指定的 WSL 发行版“${wanted}”。已安装的有：${distros.map((distro) => distro.name).join('、')}。`,
          '在设置里改用已安装的发行版，或留空使用默认发行版。',
        )
      }
    } else {
      // Docker Desktop's distributions are appliances without a user environment.
      const usable = distros.filter(
        (distro) => !/^(docker-desktop|rancher-desktop)/i.test(distro.name),
      )
      chosen = usable.find((distro) => distro.isDefault) ?? usable[0]
      if (chosen === undefined) {
        throw new EnvironmentProblem(
          'WSL 里只有 Docker 等工具自带的发行版，没有可以运行 Wanli 的 Linux 发行版。',
          'wsl --install -d Ubuntu    # 在 PowerShell 里运行',
        )
      }
    }
    if (chosen.version !== 2) {
      throw new EnvironmentProblem(
        chosen.version === 1
          ? `发行版“${chosen.name}”运行在 WSL 1 上。沙箱需要 WSL 2。`
          : `无法确认发行版“${chosen.name}”运行在 WSL 2 上。`,
        chosen.version === 1
          ? `wsl --set-version ${chosen.name} 2    # 在 PowerShell 里运行`
          : 'wsl --update    # 在 PowerShell 里运行，然后重试',
      )
    }
    return chosen.name
  }
}

function isLinuxAbsolute(path: string): boolean {
  return path.startsWith('/') && !/[\u0000\r\n]/.test(path)
}

function parseFacts(text: string): Map<string, string> {
  const facts = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const equals = line.indexOf('=')
    if (equals > 0) facts.set(line.slice(0, equals), line.slice(equals + 1))
  }
  return facts
}

function nodeIsRecentEnough(version: string): boolean {
  const match = /^v(\d+)\.(\d+)\.\d+/.exec(version)
  if (match === null) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
}

function firstLines(text: string): string {
  return text
    .replaceAll('\u0000', '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(0, 4)
    .join(' ')
    .slice(0, 600)
}

function describeFailure(result: RunResult, target: Target): string {
  if (result.failure === 'timeout') return '（超时）'
  if (result.failure === 'not_found') return '（找不到要运行的程序）'
  const said = firstLines(target.decode(result.stderr))
  return said === '' ? '' : `（${said}）`
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * One POSIX shell script, fed on stdin so nothing has to survive Windows
 * command-line quoting: reports what the launcher needs to know as
 * `key=value` lines and installs the bundled runtime when its version is not
 * there yet.
 */
export function setupScript(
  input: { version: string; source: string; node: string } | { devNode: string },
): string {
  const bundled = 'version' in input
  return `set -u
version=${shQuote(bundled ? input.version : '')}
src=${shQuote(bundled ? input.source : '')}
node_rel=${shQuote(bundled ? input.node : '')}
dev_node=${shQuote(bundled ? '' : input.devNode)}
printf 'home=%s\\n' "$HOME"
if command -v bwrap >/dev/null 2>&1; then echo bwrap=1; fi
if command -v rg >/dev/null 2>&1; then echo rg=1; fi
if [ -n "$dev_node" ]; then
  printf 'node=%s\\n' "$("$dev_node" --version 2>/dev/null)"
fi
if [ -n "$version" ]; then
  root="$HOME/.wanli/desktop-runtime"
  dest="$root/$version"
  if [ ! -f "$dest/.complete" ]; then
    tmp="$dest.tmp.$$"
    if mkdir -p "$root" && rm -rf "$tmp" && cp -R "$src" "$tmp" &&
      chmod -R u+rwX,go-w "$tmp" && chmod 755 "$tmp/$node_rel" &&
      : >"$tmp/.complete" && rm -rf "$dest" && mv "$tmp" "$dest"; then
      for old in "$root"/*; do
        if [ "$old" != "$dest" ]; then rm -rf "$old"; fi
      done
    else
      rm -rf "$tmp"
    fi
  fi
  if [ -f "$dest/.complete" ] && [ -x "$dest/$node_rel" ]; then
    printf 'runtime=%s\\n' "$dest"
  fi
fi
echo done=1
`
}
