import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { McpSandboxConfig, SandboxConfig } from '../../core/config.ts'
import { errorMessage } from '../../core/errors.ts'
import {
  selectSandboxBackend,
  type BubblewrapOptions,
  type ConfinedProcess,
  type SandboxBackend,
  type SandboxRequest,
} from './backend.ts'
import type { MxcOptions } from './mxc.ts'

export interface ServerLauncherOptions {
  /** The session's sandbox settings; only `windows`, the choice of backend, is used. */
  sandbox: Pick<SandboxConfig, 'windows'>
  projectRoot: string
  /** Harness home; the data directories of servers are kept in it. Defaults like the bash tool's. */
  home?: string
  /** The user's home directory, whose credential paths are hidden. */
  userHome?: string
  /** Environment `home` and `userHome` are read from when not given. Defaults to `process.env`. */
  env?: Record<string, string | undefined>
  /** Names of the variables a server never gets, so a backend can check that they are gone. */
  hiddenEnv?: string[]
  /** Defaults to `process.platform`. */
  platform?: string
  bwrapPath?: string
  egress?: BubblewrapOptions['egress']
  mxc?: MxcOptions
  /** Replaces the backend chosen for the platform; for tests. */
  backend?: SandboxBackend
}

/** A long-lived program to start confined, such as a stdio MCP server. */
export interface ServerStart {
  /** Names the server's data directory. */
  name: string
  command: string
  args: string[]
  /** The complete environment of the process. */
  env: Record<string, string>
  cwd: string
  sandbox: McpSandboxConfig
  /** What kind of server it is, which names its data directory. Defaults to `mcp`. */
  kind?: 'mcp' | 'lsp'
}

export type ServerLaunch =
  | {
      ok: true
      /** The confined process to start in place of the program. */
      command: { file: string; args: string[]; env: Record<string, string>; cwd: string }
      /** Ends what was set up around the process. Call once it is gone. */
      release(): Promise<void>
    }
  | { ok: true; process: ConfinedProcess }
  | { ok: false; reason: string }

export type ServerLauncher = (start: ServerStart) => Promise<ServerLaunch>

/** The variable that tells an MCP server where its own writable directory is. */
export const SERVER_DATA_ENV = 'WANLI_MCP_DATA'
/** The same for a language server, which keeps its directory apart from an MCP server of the same name. */
export const LSP_DATA_ENV = 'WANLI_LSP_DATA'

const LOADER_VARIABLE = /^LD_/
const SERVER_NAME = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/

/**
 * Starts long-lived programs in the sandbox the bash tool uses. By default a program can read
 * the project, write only its private `/tmp` and its data directory, and has no network.
 * Whatever cannot be confined exactly as asked is refused; nothing is started unconfined here.
 */
export function createServerLauncher(options: ServerLauncherOptions): ServerLauncher {
  const env = options.env ?? process.env
  const backend =
    options.backend ??
    selectSandboxBackend(
      options.platform ?? process.platform,
      {
        ...(options.bwrapPath !== undefined ? { bwrapPath: options.bwrapPath } : {}),
        ...(options.egress !== undefined ? { egress: options.egress } : {}),
      },
      {
        ...(options.sandbox.windows !== undefined ? { windows: options.sandbox.windows } : {}),
        ...(options.mxc !== undefined ? { mxc: options.mxc } : {}),
      },
    )
  const home = resolve(options.home ?? env.WANLI_HOME ?? join(homedir(), '.wanli'))
  const userHome =
    options.userHome ??
    (env.HOME !== undefined && isAbsolute(env.HOME) ? resolve(env.HOME) : homedir())

  const hidden = new Set((options.hiddenEnv ?? []).map((name) => name.toUpperCase()))
  const hostEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !hidden.has(key.toUpperCase())) hostEnv[key] = value
  }

  return async (start) => {
    const refuse = (reason: string): ServerLaunch => ({ ok: false, reason })
    try {
      if (!SERVER_NAME.test(start.name)) return refuse(`"${start.name}" is not a server name`)
      const settings = start.sandbox
      for (const key of ['writableRoots', 'readableRoots'] as const) {
        const bad = settings[key].find((root) => typeof root !== 'string' || !isAbsolute(root))
        if (bad !== undefined)
          return refuse(`sandbox.${key} entry "${bad}" is not an absolute path`)
      }
      const kind = start.kind ?? 'mcp'
      const dataDir = join(home, kind, start.name)
      try {
        // What a server keeps is the user's alone, also where the harness home can be entered by others.
        mkdirSync(dataDir, { recursive: true, mode: 0o700 })
      } catch (error) {
        return refuse(`its data directory could not be created (${errorMessage(error)})`)
      }

      const given = new Set(Object.keys(start.env).map((name) => name.toUpperCase()))
      const request: SandboxRequest = {
        layout: {
          sandbox: {
            mode: 'workspace-write',
            network: settings.network,
            // The list means nothing with the full network, and must not turn the proxy on.
            allowedDomains: settings.network ? [] : settings.allowedDomains,
            writableRoots: settings.writableRoots,
            readableRoots: settings.readableRoots,
            ...(options.sandbox.windows !== undefined ? { windows: options.sandbox.windows } : {}),
          },
          projectRoot: resolve(options.projectRoot),
          home,
          userHome,
          projectReadOnly: !settings.projectWritable,
          privateDir: dataDir,
        },
        env: start.env,
        // What the user wrote into the server's own `env` is meant for it, also under a hidden name.
        hiddenEnv: (options.hiddenEnv ?? []).filter((name) => !given.has(name.toUpperCase())),
      }
      // The check runs the harness's own programs, which the server's `PATH` need not hold.
      const probe = await backend.probe({
        ...request,
        env: hostEnv,
        hiddenEnv: options.hiddenEnv ?? [],
      })
      if (!probe.ok) return refuse(probe.reason)
      // A server asked to reach some hosts is not started with none: it would fail in ways nobody can read.
      if (probe.networkOff !== undefined) {
        return refuse(`sandbox.allowedDomains cannot be applied: ${probe.networkOff}`)
      }

      const command = {
        file: start.command,
        args: start.args,
        env: { ...start.env, [kind === 'lsp' ? LSP_DATA_ENV : SERVER_DATA_ENV]: dataDir },
      }
      if (backend.serve !== undefined) return await backend.serve(request, start.cwd, command)

      const wrapped = await backend.wrap(request, start.cwd, command)
      if (!wrapped.ok) return wrapped
      const release = async (): Promise<void> => {
        await wrapped.network?.finish()
      }
      if (wrapped.networkOff !== undefined || wrapped.run !== undefined) {
        await release()
        return refuse(
          wrapped.networkOff !== undefined
            ? `sandbox.allowedDomains cannot be applied: ${wrapped.networkOff}`
            : 'this sandbox cannot run a long-lived server',
        )
      }
      // The sandbox program itself runs on the host: what steers the loader is set for the server only.
      const outer: Record<string, string> = {}
      const inner: string[] = []
      for (const [key, value] of Object.entries(wrapped.env)) {
        // `--setenv` is bubblewrap's; elsewhere these variables steer no loader and stay where they are.
        if (backend.name === 'bubblewrap' && LOADER_VARIABLE.test(key)) {
          inner.push('--setenv', key, value)
        } else outer[key] = value
      }
      return {
        ok: true,
        command: {
          file: wrapped.file,
          args: [...inner, ...wrapped.args],
          env: outer,
          cwd: start.cwd,
        },
        release,
      }
    } catch (error) {
      return refuse(`the sandbox could not be set up (${errorMessage(error)})`)
    }
  }
}
