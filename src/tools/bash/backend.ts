import {
  buildBwrapArgs,
  findExecutable,
  probeSandbox,
  unsupportedPlatform,
  type SandboxLayout,
} from './sandbox.ts'
import { detectWsl, withoutInteropEnv, type WslHost } from './wsl.ts'

export type { SandboxLayout } from './sandbox.ts'

/** What a command is confined to, and the environment it gets. */
export interface SandboxRequest {
  layout: SandboxLayout
  env: Record<string, string>
}

/** A process to start: program, arguments and environment. */
export interface SandboxCommand {
  file: string
  args: string[]
  env: Record<string, string>
}

export type SandboxProbe = { ok: true } | { ok: false; reason: string }
export type SandboxLaunch = ({ ok: true } & SandboxCommand) | { ok: false; reason: string }

/** One way of confining a command on the host. The bash tool knows nothing else about sandboxing. */
export interface SandboxBackend {
  /** Reported as `SandboxStatus.backend` when the probe succeeds. */
  readonly name: string
  /** Checks, by really starting a confined process, that `request` can be honoured on this host. */
  probe(request: SandboxRequest): Promise<SandboxProbe>
  /** Turns `command`, to be run in `cwd`, into the confined process to start instead. */
  wrap(request: SandboxRequest, cwd: string, command: SandboxCommand): SandboxLaunch
}

export interface BubblewrapOptions {
  /** Bubblewrap binary; looked up on the harness `PATH` when omitted. */
  bwrapPath?: string
  /** Describes the WSL host, if this is one; given the commands' `PATH`. Defaults to real detection. */
  wsl?: (pathVar: string | undefined) => WslHost | undefined
}

/** Linux backend: bubblewrap namespaces, plus the WSL interop block on a WSL host. */
export function createBubblewrapBackend(options: BubblewrapOptions = {}): SandboxBackend {
  const detect = options.wsl ?? ((pathVar) => detectWsl({ pathVar }))
  let host: { wsl: WslHost | undefined } | undefined
  const wslHost = (request: SandboxRequest): WslHost | undefined => {
    host ??= { wsl: detect(request.env.PATH) }
    return host.wsl
  }
  let bwrap: string | undefined

  return {
    name: 'bubblewrap',

    async probe(request) {
      const result = await probeSandbox({
        layout: request.layout,
        env: request.env,
        ...(options.bwrapPath !== undefined ? { bwrapPath: options.bwrapPath } : {}),
        ...optional('wsl', wslHost(request)),
      })
      if (!result.ok) return result
      bwrap = result.bwrap
      return { ok: true }
    },

    wrap(request, cwd, command) {
      const file = bwrap ?? options.bwrapPath ?? findExecutable('bwrap', process.env.PATH)
      if (file === undefined) return { ok: false, reason: 'bubblewrap (bwrap) is not installed.' }
      const built = buildBwrapArgs(request.layout, cwd, wslHost(request))
      if (!built.ok) return built
      return {
        ok: true,
        file,
        args: [...built.args, '--', command.file, ...command.args],
        env: { ...withoutInteropEnv(command.env), TMPDIR: '/tmp' },
      }
    },
  }
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return value === undefined ? {} : ({ [key]: value } as { [P in K]?: V })
}

/** Stands in on a platform with no sandbox: refuses everything and says why. */
function createUnavailableBackend(reason: string): SandboxBackend {
  return {
    name: 'none',
    probe: () => Promise.resolve({ ok: false, reason }),
    wrap: () => ({ ok: false, reason }),
  }
}

/** The backend for `platform`. The platform alone decides; there is no setting. */
export function selectSandboxBackend(
  platform: string,
  options: BubblewrapOptions = {},
): SandboxBackend {
  if (platform === 'linux') return createBubblewrapBackend(options)
  return createUnavailableBackend(unsupportedPlatform(platform))
}
