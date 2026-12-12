import type { Readable, Writable } from 'node:stream'
import { errorMessage } from '../../core/errors.ts'
import {
  openEgressSession,
  parseAllowedDomains,
  underForwarder,
  type EgressHooks,
  type EgressSession,
  type NetworkActivity,
} from './egress.ts'
import { egressMount, networkMode, probeNetwork, type NetworkProbe } from './network.ts'
import {
  cacheEnv,
  buildBwrapArgs,
  findExecutable,
  probeSandbox,
  unsupportedPlatform,
  type SandboxLayout,
} from './sandbox.ts'
import type { RunInput, RunOutcome } from './run.ts'
import { createMxcBackend, type MxcOptions } from './mxc.ts'
import { createSeatbeltBackend } from './seatbelt.ts'
import { detectWsl, readDrives, withoutInteropEnv, type WslHost } from './wsl.ts'

export type { SandboxLayout } from './sandbox.ts'

/** What a command is confined to, and the environment it gets. */
export interface SandboxRequest {
  layout: SandboxLayout
  env: Record<string, string>
  /** Names of the variables left out of `env`, so a backend can check that they are gone. */
  hiddenEnv?: string[]
}

/** A process to start: program, arguments and environment. */
export interface SandboxCommand {
  file: string
  args: string[]
  env: Record<string, string>
}

/** What a backend set up around one command: the allowlist proxy, and whatever else ends with the command. */
export interface SandboxNetwork {
  /** Ends it and returns what the proxy, if there was one, allowed and denied. Call once the command is over. */
  finish(): Promise<NetworkActivity[]>
}

/** Set where the allowlist was asked for and could not be had: the command then has no network. */
export interface NetworkOff {
  networkOff?: string
}

export type SandboxProbe = ({ ok: true } & NetworkOff) | { ok: false; reason: string }
export type SandboxLaunch =
  | ({
      ok: true
      network?: SandboxNetwork
      /** Starts the command itself, for a backend that does not hand out a host process. */
      run?: (input: SandboxRun) => Promise<RunOutcome>
    } & SandboxCommand &
      NetworkOff)
  | { ok: false; reason: string }

/** What a backend that runs the command itself is given besides the command. */
export interface SandboxRun extends Pick<RunInput, 'signal'> {
  timeoutMs: number
  output: { push(chunk: Buffer): void }
}

/** A long-lived confined process whose input and output the caller owns. */
export interface ConfinedProcess {
  stdin: Writable
  stdout: Readable
  stderr: Readable | null
  /** Resolves, and never rejects, with how the process ended, once it and what it started are gone. */
  exited: Promise<string>
  /** Ends the process and everything it started. Safe to call twice. */
  kill(): void
}

export type SandboxService = { ok: true; process: ConfinedProcess } | { ok: false; reason: string }

/** How the native Windows sandbox stands on this host; absent on other platforms. */
export interface NativeSandboxStatus {
  /** `sandbox.windows: mxc` is set in the user config. */
  requested: boolean
  /** The current notice was acknowledged. */
  acknowledged: boolean
  /** Commands run in the native sandbox. */
  active: boolean
  /** Why commands do not run in the native sandbox although it was asked for. */
  reason?: string
  /** What confines commands while the native sandbox is not in use. */
  fallback: 'wsl2'
}

/** One way of confining a command on the host. The bash tool knows nothing else about sandboxing. */
export interface SandboxBackend {
  /** Reported as `SandboxStatus.backend` when the probe succeeds. */
  readonly name: string
  /** The shell commands are written for; a POSIX shell when absent. */
  readonly shell?: 'powershell'
  /** Set where commands get `$TMPDIR` instead of a private `/tmp`, and no loopback network of their own. */
  readonly platform?: 'macos'
  /**
   * Checks, by really starting a confined process, that `request` can be honoured on this host.
   * A check stopped by `signal` is a refusal, never a success.
   */
  probe(request: SandboxRequest, signal?: AbortSignal): Promise<SandboxProbe>
  /** Turns `command`, to be run in `cwd`, into the confined process to start instead. */
  wrap(request: SandboxRequest, cwd: string, command: SandboxCommand): Promise<SandboxLaunch>
  /**
   * Starts `command` confined, to be spoken to over its stdin and stdout until it is killed.
   * Only on a backend that does not hand out a host process; the others are started from `wrap`.
   */
  serve?(request: SandboxRequest, cwd: string, command: SandboxCommand): Promise<SandboxService>
}

export interface BubblewrapOptions {
  /** Bubblewrap binary; looked up on the harness `PATH` when omitted. */
  bwrapPath?: string
  /** Describes the WSL host, if this is one. Defaults to real detection. */
  wsl?: () => WslHost | undefined
  /** Lists the Windows drives before each command. Defaults to the mount table, or to what `wsl` reported. */
  wslDrives?: () => Pick<WslHost, 'drives' | 'drivesUnknown'>
  /** Replaces the allowlist proxy's name resolution and outgoing connections, for tests. */
  egress?: EgressHooks
}

/** Linux backend: bubblewrap namespaces, plus the WSL interop block on a WSL host. */
export function createBubblewrapBackend(options: BubblewrapOptions = {}): SandboxBackend {
  const detect = options.wsl ?? (() => detectWsl())
  let host: { wsl: WslHost | undefined } | undefined
  const wslHost = (): WslHost | undefined => {
    host ??= { wsl: detect() }
    return host.wsl
  }
  const listDrives = options.wslDrives ?? (options.wsl === undefined ? readDrives : undefined)
  // A drive mounted after the probe has to be hidden as well.
  const withCurrentDrives = (wsl: WslHost | undefined): WslHost | undefined => {
    if (wsl === undefined || listDrives === undefined) return wsl
    const { drives: _drives, drivesUnknown: _unknown, ...rest } = wsl
    return { ...rest, ...listDrives() }
  }
  let bwrap: string | undefined

  // Only success is kept: a host repaired mid-session gets its network on the next command.
  let networkProven = false
  const proveNetwork = async (
    request: SandboxRequest,
    file: string,
    wsl: WslHost | undefined,
  ): Promise<NetworkProbe> => {
    if (networkProven) return { ok: true }
    let result: NetworkProbe
    try {
      result = await probeNetwork({
        bwrap: file,
        layout: request.layout,
        env: wsl === undefined ? request.env : withoutInteropEnv(request.env),
        ...optional('wsl', wsl),
      })
    } catch (error) {
      result = { ok: false, reason: errorMessage(error) }
    }
    networkProven = result.ok
    return result
  }

  return {
    name: 'bubblewrap',

    async probe(request) {
      // Detected again on each probe, so a refusal ends once its cause on the host is repaired.
      host = { wsl: detect() }
      const result = await probeSandbox({
        layout: request.layout,
        env: request.env,
        ...(options.bwrapPath !== undefined ? { bwrapPath: options.bwrapPath } : {}),
        ...optional('wsl', wslHost()),
      })
      if (!result.ok) return result
      bwrap = result.bwrap
      if (networkMode(request.layout.sandbox) !== 'allowlist') return { ok: true }
      networkProven = false
      const network = await proveNetwork(request, result.bwrap, withCurrentDrives(wslHost()))
      return network.ok ? { ok: true } : { ok: true, networkOff: network.reason }
    },

    async wrap(request, cwd, command) {
      const file = bwrap ?? options.bwrapPath ?? findExecutable('bwrap', process.env.PATH)
      if (file === undefined) return { ok: false, reason: 'bubblewrap (bwrap) is not installed.' }
      const wsl = withCurrentDrives(wslHost())

      let session: EgressSession | undefined
      let networkOff: string | undefined
      if (networkMode(request.layout.sandbox) === 'allowlist') {
        const parsed = parseAllowedDomains(request.layout.sandbox.allowedDomains)
        const proven = parsed.ok ? await proveNetwork(request, file, wsl) : parsed
        if (!proven.ok) {
          networkOff = proven.reason
        } else if (parsed.ok) {
          try {
            session = await openEgressSession(parsed.list, options.egress)
          } catch (error) {
            networkOff = `the proxy could not start (${errorMessage(error)})`
          }
        }
      }

      let built
      try {
        built = buildBwrapArgs(
          request.layout,
          cwd,
          wsl,
          session === undefined ? undefined : egressMount(session.dir),
        )
      } catch (error) {
        await session?.close()
        throw error
      }
      if (!built.ok) {
        await session?.close()
        return built
      }
      const env = wsl === undefined ? command.env : withoutInteropEnv(command.env)
      const open = session
      return {
        ok: true,
        file,
        args: [
          ...built.args,
          '--',
          ...(open === undefined ? [command.file, ...command.args] : underForwarder(command)),
        ],
        env: { ...env, ...cacheEnv(request.layout, env), TMPDIR: '/tmp' },
        ...(open !== undefined
          ? {
              network: {
                finish: async () => {
                  const activity = open.activity()
                  await open.close()
                  return activity
                },
              },
            }
          : {}),
        ...optional('networkOff', networkOff),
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
    wrap: () => Promise.resolve({ ok: false, reason }),
  }
}

/** The backend for `platform`: bubblewrap on Linux, Seatbelt on macOS. On Windows the user's `sandbox.windows` picks between none (run inside WSL2) and MXC. */
export function selectSandboxBackend(
  platform: string,
  options: BubblewrapOptions = {},
  native: { windows?: 'wsl2' | 'mxc'; mxc?: MxcOptions } = {},
): SandboxBackend {
  if (platform === 'linux') return createBubblewrapBackend(options)
  if (platform === 'darwin') {
    return createSeatbeltBackend(options.egress !== undefined ? { egress: options.egress } : {})
  }
  // Only the user's own config reaches here with `mxc`; the backend itself insists on the acknowledgement.
  if (platform === 'win32' && native.windows === 'mxc') return createMxcBackend(native.mxc)
  return createUnavailableBackend(unsupportedPlatform(platform))
}
