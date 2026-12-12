import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { BashConfig, SandboxConfig } from '../../core/config.ts'
import { ToolInputError, errorMessage, stoppedBy } from '../../core/errors.ts'
import {
  asObject,
  defineTool,
  optionalBoolean,
  optionalInteger,
  optionalString,
  requireString,
} from '../../core/tool.ts'
import type { PermissionRequest, Tool, ToolResult } from '../../core/types.ts'
import type { BackgroundCommands } from './background.ts'
import { describeActivity, type EgressHooks } from './egress.ts'
import { networkMode } from './network.ts'
import { OutputCollector, type CollectedOutput } from './output.ts'
import { runProcess, type RunOutcome } from './run.ts'
import type {
  NativeSandboxStatus,
  SandboxBackend,
  SandboxRun,
  SandboxLayout,
  SandboxNetwork,
  SandboxProbe,
  SandboxRequest,
} from './backend.ts'
import type { NetworkActivity } from './egress.ts'
import { nativeSandboxState, type MxcOptions } from './mxc.ts'

export interface BashToolOptions {
  bash: BashConfig
  sandbox: SandboxConfig
  /** Absolute project root; the writable workspace in `workspace-write`. */
  projectRoot: string
  /** Base environment for commands; defaults to `process.env`. */
  env?: Record<string, string | undefined>
  /** Variable names removed from the command environment, e.g. the API key. */
  hiddenEnv?: string[]
  /** Harness home, kept read-only in the sandbox; defaults to `$WANLI_HOME` or `~/.wanli`. */
  home?: string
  /** The user's home directory, whose credential paths the sandbox hides; defaults to `$HOME`. */
  userHome?: string
  /** Directory for complete outputs of truncated results; defaults to a fresh temp directory. */
  spillDir?: string
  /** Delay between SIGTERM and SIGKILL when a command is stopped; defaults to 2000 ms. */
  killGraceMs?: number
  /** Bubblewrap binary; looked up on `PATH` when omitted. */
  bwrapPath?: string
  /** Host platform; defaults to `process.platform`. */
  platform?: NodeJS.Platform
  /** Replaces the allowlist proxy's name resolution and outgoing connections, for tests. */
  egress?: EgressHooks
  /** Replaces how the native Windows sandbox finds its SDK and programs, for tests. */
  mxc?: MxcOptions
}

export interface SandboxStatus {
  /** True when commands will run confined. */
  active: boolean
  /** e.g. `bubblewrap`, `none`. */
  backend: string
  /** Why the sandbox is inactive or unavailable, when it is. */
  reason?: string
  /** Why commands have no network although `sandbox.allowedDomains` asks for the allowlist proxy. */
  networkUnavailable?: string
  /** The native Windows sandbox: asked for, acknowledged, in use. Only on a Windows host. */
  native?: NativeSandboxStatus
}

interface BashArgs {
  command: string
  timeoutMs: number
  background: boolean
}

const DEFAULT_KILL_GRACE_MS = 2_000
const MIN_OUTPUT_CHARS = 200

// The inner shell gets one pipe for both streams, so output keeps its real order.
const MERGED_STREAMS = ['-c', 'exec bash -c "$1" 2>&1', 'bash']

const SANDBOX_DENIAL =
  /Read-only file system|Network is unreachable|Could not resolve host|Temporary failure in name resolution/

// git replaces its config by renaming a lock file over it, which a read-only mount refuses.
// Only the refusal of the read-only mount; the same message with another cause would fail outside the sandbox too.
const GIT_CONFIG_DENIAL =
  /could not (?:write|lock) config file (?:[^\n]*\/)?\.git\/(?:[^\n]*\/)?config: (?:Device or resource busy|Read-only file system)/

// Seatbelt refuses with EPERM where a read-only mount says EROFS.
const MACOS_SANDBOX_DENIAL =
  /Operation not permitted|Could not resolve host|ENOTFOUND|nodename nor servname provided/

const MACOS_GIT_CONFIG_DENIAL =
  /could not (?:write|lock) config file (?:[^\n]*\/)?\.git\/(?:[^\n]*\/)?config: Operation not permitted/

const WINDOWS_GIT_CONFIG_DENIAL =
  /could not (?:write|lock) config file [^\n]*\.git[\\/](?:[^\n]*[\\/])?config: Permission denied/

const WINDOWS_SANDBOX_DENIAL =
  /Access (?:to the path [^\n]* )?is denied|UnauthorizedAccessException|Permission denied|No such host is known/

const SSH_DENIAL = /Permission denied \(publickey|Host key verification failed/

function positive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function commandEnv(options: BashToolOptions): Record<string, string> {
  const hidden = new Set(options.hiddenEnv ?? [])
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(options.env ?? process.env)) {
    if (value !== undefined && !hidden.has(name)) env[name] = value
  }
  return env
}

function sandboxLayout(options: BashToolOptions, spillDir?: string): SandboxLayout {
  const env = options.env ?? process.env
  return {
    sandbox: options.sandbox,
    projectRoot: resolve(options.projectRoot),
    home: resolve(options.home ?? env.WANLI_HOME ?? join(homedir(), '.wanli')),
    userHome:
      options.userHome ??
      (env.HOME !== undefined && isAbsolute(env.HOME) ? resolve(env.HOME) : homedir()),
    ...(spillDir !== undefined ? { spillDir } : {}),
  }
}

function sandboxRequest(options: BashToolOptions, spillDir?: string): SandboxRequest {
  return {
    layout: sandboxLayout(options, spillDir),
    env: commandEnv(options),
    hiddenEnv: options.hiddenEnv ?? [],
  }
}

const HIDDEN_NOTE =
  'Credentials in the home directory (such as `~/.ssh`) are hidden, so commands that need them fail: ask the user to run those.'

const MAX_LISTED_DOMAINS = 30

function describeNetwork(sandbox: SandboxConfig): string {
  const mode = networkMode(sandbox)
  if (mode === 'full') return ''
  if (mode === 'off') return ', and there is no network access'
  const entries = sandbox.allowedDomains.filter((entry) => typeof entry === 'string')
  const listed = entries.slice(0, MAX_LISTED_DOMAINS).join(', ')
  const more =
    entries.length > MAX_LISTED_DOMAINS ? ` and ${entries.length - MAX_LISTED_DOMAINS} more` : ''
  return `, and the network is limited to HTTP and HTTPS (ports 80 and 443) through a proxy, set in \`HTTP_PROXY\`/\`HTTPS_PROXY\`, that only reaches these hosts: ${listed}${more}. Anything else (other hosts, other protocols such as SSH, programs that ignore the proxy variables) has no network; ask the user to add a needed domain to \`sandbox.allowedDomains\` in the user config`
}

function describePowerShell(options: BashToolOptions): string {
  const { sandbox } = options
  const mode = networkMode(sandbox)
  const network =
    mode === 'full'
      ? ''
      : mode === 'off'
        ? ', and there is no network access'
        : ', and there is no network access (the domain allowlist does not work in the native Windows sandbox)'
  const lines = [
    'Runs a Windows PowerShell 5.1 command non-interactively in the session working directory and returns its stdout and stderr with the exit code. This host is Windows: write PowerShell, not bash (`Get-ChildItem`, `$env:NAME`, `;` between statements; `&&` and `||` do not exist).',
    'Each call is a fresh shell: no state, background job or `Set-Location` survives it. stdin is closed, so never run commands that wait for input.',
    'Long output is cut to its head and tail; the complete output is saved to a file named in the result.',
  ]
  if (sandbox.mode === 'workspace-write') {
    lines.push(
      `Sandboxed: only the project directory and \`$env:TEMP\` are writable ($env:TEMP is private and discarded after each call; \`.wanli\` cannot be changed)${network}. Only the project, Windows and Program Files are readable; the rest of the user profile is not.`,
      'Git commits, branches and checkouts work, but `.git\\config` and `.git\\hooks` are read-only: ask the user to run commands that change them (`git config`, `git remote add`, setting an upstream).',
      HIDDEN_NOTE,
    )
  } else if (sandbox.mode === 'read-only') {
    lines.push(
      `Sandboxed read-only: only \`$env:TEMP\` is writable (private, discarded after each call)${network}. Use the write and edit tools to change files.`,
      HIDDEN_NOTE,
    )
  }
  return lines.join(' ')
}

function describeBackground(sandbox: SandboxConfig, macos = false): string {
  const lines = [
    'For a command that must keep running while you do other work (a dev server, a watcher, a long build), set `background: true`: the call returns at once with an id; read the output with bash_output and end the command with bash_stop. Background commands are stopped when the user interrupts the turn or the session ends. Never use `&`, `nohup` or `setsid` for this: whatever a call leaves behind is killed when it returns.',
  ]
  if (sandbox.mode !== 'off' && networkMode(sandbox) !== 'full' && macos) {
    lines.push(
      'Commands cannot listen on or connect to `localhost`, so a server started here cannot be reached, from the same command or another one: ask the user if that is needed.',
    )
  } else if (sandbox.mode !== 'off' && networkMode(sandbox) !== 'full') {
    lines.push(
      'Every command has its own isolated network, so a server started in the background cannot be reached from another command (`curl localhost` fails): start the server and its client in one command.',
    )
  }
  return lines.join(' ')
}

function describe(
  options: BashToolOptions,
  shell?: 'powershell',
  background = false,
  macos = false,
): string {
  if (shell === 'powershell' && options.sandbox.mode !== 'off') return describePowerShell(options)
  const { sandbox } = options
  const lines = [
    'Runs a bash command non-interactively in the session working directory and returns its combined stdout and stderr with the exit code.',
    'Each call is a fresh shell: no state, background job or `cd` survives it. stdin is closed, so never run commands that wait for input.',
    'Long output is cut to its head and tail; the complete output is saved to a file named in the result.',
  ]
  if (background) lines.push(describeBackground(sandbox, macos))
  if (macos && sandbox.mode !== 'off') {
    const temp =
      '`$TMPDIR` is private and discarded after each call; `/tmp` itself is neither writable nor readable, so use `$TMPDIR` or `mktemp`'
    const local =
      networkMode(sandbox) === 'full'
        ? ''
        : ' Nothing can listen on or connect to `localhost`, so a local server cannot be started and reached here.'
    lines.push(
      sandbox.mode === 'workspace-write'
        ? `Sandboxed (macOS): only the project directory and \`$TMPDIR\` are writable (${temp}; \`.wanli\` is read-only)${describeNetwork(sandbox)}.${local}`
        : `Sandboxed read-only (macOS): only \`$TMPDIR\` is writable (${temp})${describeNetwork(sandbox)}.${local} Use the write and edit tools to change files.`,
      ...(sandbox.mode === 'workspace-write'
        ? [
            'Git commits, branches and checkouts work, but `.git/config` and `.git/hooks` are read-only: ask the user to run commands that change them (`git config`, `git remote add`, setting an upstream with `git push -u` or `git branch -u`, `git init` in an existing repository).',
          ]
        : []),
      `${HIDDEN_NOTE} A refused access shows as "Operation not permitted".`,
    )
  } else if (sandbox.mode === 'workspace-write') {
    lines.push(
      `Sandboxed: only the project directory and /tmp are writable (/tmp is private and discarded after each call; \`.wanli\` is read-only)${describeNetwork(sandbox)}.`,
      'Git commits, branches and checkouts work, but `.git/config` and `.git/hooks` are read-only: ask the user to run commands that change them (`git config`, `git remote add`, setting an upstream with `git push -u` or `git branch -u`, `git init` in an existing repository).',
      HIDDEN_NOTE,
    )
  } else if (sandbox.mode === 'read-only') {
    lines.push(
      `Sandboxed read-only: only /tmp is writable (private, discarded after each call)${describeNetwork(sandbox)}. Use the write and edit tools to change files.`,
      HIDDEN_NOTE,
    )
  }
  return lines.join(' ')
}

/** The most characters of output one tool result carries. */
export function outputLimit(options: BashToolOptions): number {
  return Math.max(MIN_OUTPUT_CHARS, Math.floor(positive(options.bash.maxOutputChars, 30_000)))
}

const PROBE_INTERRUPTED =
  'Interrupted while the sandbox was being checked. The command was not run.'

/**
 * Why the last probe for these options refused, while it does. The tool and
 * `sandboxStatus` are given the same options object, so a refusal found at
 * startup is known before the first command.
 */
const refusals = new WeakMap<BashToolOptions, string>()

/** Builds the `bash` tool on top of `backend`, the only thing it knows about sandboxing. */
export function bashTool(
  options: BashToolOptions,
  backend: SandboxBackend,
  /** Where `background: true` commands go; without it the tool has no such parameter. */
  background?: BackgroundCommands,
): Tool {
  const maxTimeoutMs = positive(options.bash.maxTimeoutMs, 600_000)
  const defaultTimeoutMs = Math.min(positive(options.bash.defaultTimeoutMs, 120_000), maxTimeoutMs)
  const maxOutputChars = outputLimit(options)
  const killGraceMs = positive(options.killGraceMs, DEFAULT_KILL_GRACE_MS)
  const sandboxed = options.sandbox.mode !== 'off'
  // Decided once: the permission engine has to read commands in the syntax they will run in.
  const powershell = sandboxed && backend.shell === 'powershell'
  const macos = sandboxed && backend.platform === 'macos'

  let spillDir: string | undefined
  const ensureSpillDir = (): string => {
    if (spillDir === undefined) {
      if (options.spillDir !== undefined) {
        mkdirSync(options.spillDir, { recursive: true, mode: 0o700 })
        spillDir = options.spillDir
      } else {
        spillDir = mkdtempSync(join(tmpdir(), 'wanli-bash-'))
      }
    }
    return spillDir
  }

  // Only success is cached: a failed probe is retried so the user can fix the host mid-session.
  let probed = false
  const exec = (command: string, cwd: string, inBackground: boolean): PermissionRequest => ({
    kind: 'exec',
    tool: 'bash',
    command,
    cwd,
    ...(powershell ? { shell: 'powershell' as const } : {}),
    ...(inBackground ? { background: true as const } : {}),
  })
  // The native Windows sandbox runs commands with a time limit it cannot do without, and Windows
  // has no process group to signal: a background command could outlive its stop there.
  const offersBackground =
    background !== undefined && !powershell && (options.platform ?? process.platform) !== 'win32'

  return defineTool<BashArgs>({
    spec: {
      name: 'bash',
      description: describe(options, backend.shell, offersBackground, macos),
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: powershell
              ? 'The PowerShell command to run.'
              : 'The bash command line to run.',
          },
          timeout_ms: {
            type: 'integer',
            description: `Time limit in milliseconds. Default ${defaultTimeoutMs}, maximum ${maxTimeoutMs}.`,
          },
          description: {
            type: 'string',
            description: 'One short sentence saying what the command does, shown to the user.',
          },
          ...(offersBackground
            ? {
                background: {
                  type: 'boolean',
                  description:
                    'Start the command and return at once, leaving it running. Cannot be combined with timeout_ms.',
                },
              }
            : {}),
        },
        required: ['command'],
        additionalProperties: false,
      },
    },

    parse(raw) {
      const args = asObject(raw)
      const command = requireString(args, 'command')
      if (command.trim() === '') throw new ToolInputError('"command" must not be empty.')
      if (command.includes('\0')) throw new ToolInputError('"command" must not contain NUL bytes.')
      optionalString(args, 'description')
      const timeout = optionalInteger(args, 'timeout_ms')
      if (timeout !== undefined && timeout <= 0) {
        throw new ToolInputError('"timeout_ms" must be a positive integer.')
      }
      const inBackground = optionalBoolean(args, 'background') === true
      if (inBackground && !offersBackground) {
        throw new ToolInputError(
          'Background commands are not available here. Run the command without "background".',
        )
      }
      if (inBackground && timeout !== undefined) {
        throw new ToolInputError(
          '"timeout_ms" cannot be combined with "background": a background command runs until it ends or is stopped with bash_stop.',
        )
      }
      return {
        command,
        timeoutMs: Math.min(timeout ?? defaultTimeoutMs, maxTimeoutMs),
        background: inBackground,
      }
    },

    permissions(args, ctx) {
      const request = exec(args.command, ctx.cwd, args.background)
      // Nobody is asked to approve a command the sandbox is bound to refuse. A denial is still reported.
      if (sandboxed && refusals.has(options) && ctx.decide?.(request) === 'ask') return []
      return [request]
    },

    async execute(args, ctx) {
      if (ctx.signal.aborted) return failure('Interrupted before the command started.')
      try {
        if (!statSync(ctx.cwd).isDirectory()) throw new Error('not a directory')
      } catch (error) {
        return failure(
          `Working directory ${ctx.cwd} is not usable (${errorMessage(error)}). The command was not run.`,
        )
      }

      // The approval was skipped because the sandbox was refusing: the command must not run.
      const unasked = sandboxed && ctx.granted !== undefined && ctx.granted.length === 0
      if (unasked) {
        const result = await backend.probe(sandboxRequest(options), ctx.signal)
        if (ctx.signal.aborted) return failure(PROBE_INTERRUPTED)
        if (!result.ok) {
          refusals.set(options, result.reason)
          return failure(sandboxUnavailable(result.reason))
        }
        refusals.delete(options)
        return failure(
          'The command was not run: the sandbox has just become available and the command was not authorised. Call the tool again.',
        )
      }

      const full = args.background ? background?.refusal() : undefined
      if (full !== undefined) return failure(full)

      let dir: string
      try {
        dir = ensureSpillDir()
      } catch (error) {
        return failure(
          `Cannot create the output directory (${errorMessage(error)}). The command was not run.`,
        )
      }

      let command = {
        file: 'bash',
        args: [...MERGED_STREAMS, args.command],
        env: commandEnv(options),
      }

      let network: SandboxNetwork | undefined
      let networkOff: string | undefined
      let runConfined: ((input: SandboxRun) => Promise<RunOutcome>) | undefined
      if (sandboxed) {
        const request = sandboxRequest(options, dir)
        if (!probed) {
          const result: SandboxProbe = await backend.probe(request, ctx.signal)
          // Neither a success nor a refusal to remember: the next command checks again.
          if (ctx.signal.aborted) return failure(PROBE_INTERRUPTED)
          if (!result.ok) {
            refusals.set(options, result.reason)
            return failure(sandboxUnavailable(result.reason))
          }
          refusals.delete(options)
          probed = true
        }
        const wrapped = await backend.wrap(request, ctx.cwd, command)
        if (!wrapped.ok) return failure(sandboxUnavailable(wrapped.reason))
        command = { file: wrapped.file, args: wrapped.args, env: wrapped.env }
        network = wrapped.network
        networkOff = wrapped.networkOff
        runConfined = wrapped.run
      }

      if (args.background) {
        // Fail closed: a backend that runs the command itself cannot keep one running here.
        if (background === undefined || runConfined !== undefined) {
          await network?.finish()
          return failure('Background commands are not available here. The command was not run.')
        }
        if (ctx.signal.aborted) {
          await network?.finish()
          return failure('Interrupted before the command started.')
        }
        const logFile = join(dir, `${background.nextId()}-${randomBytes(4).toString('hex')}.log`)
        const started = await background.start({
          sessionId: ctx.sessionId,
          command: args.command,
          file: command.file,
          args: command.args,
          cwd: ctx.cwd,
          env: command.env,
          killGraceMs,
          logFile,
          ...(network !== undefined ? { network } : {}),
        })
        if (!started.ok) {
          await network?.finish()
          return failure(started.reason)
        }
        // The interrupt may have arrived while the process was being created, after the session's commands were stopped.
        if (ctx.signal.aborted) {
          await background.stop(started.command, 'abort')
          return failure(`Interrupted: ${started.command.id} was stopped right after it started.`)
        }
        const notes = [
          `Started in the background as ${started.command.id}. It keeps running until it ends, bash_stop stops it, the user interrupts the turn or the session ends.`,
          `Read its output with bash_output {"id":"${started.command.id}"}; pass wait_ms to wait for more instead of sleeping. The complete output is appended to ${logFile}.`,
        ]
        if (networkOff !== undefined) notes.push(networkOffNote(networkOff))
        return { content: `[${notes.join('\n')}]` }
      }

      const output = new OutputCollector(maxOutputChars, () =>
        join(dir, `output-${Date.now()}-${randomBytes(4).toString('hex')}.log`),
      )
      let outcome: RunOutcome
      let activity: NetworkActivity[] = []
      try {
        outcome = await (runConfined !== undefined
          ? runConfined({ timeoutMs: args.timeoutMs, signal: ctx.signal, output })
          : runProcess({
              file: command.file,
              args: command.args,
              cwd: ctx.cwd,
              env: command.env,
              timeoutMs: args.timeoutMs,
              killGraceMs,
              signal: ctx.signal,
              output,
            }))
      } finally {
        if (network !== undefined) activity = await network.finish()
      }
      return report(outcome, output.finish(), {
        timeoutMs: args.timeoutMs,
        maxTimeoutMs,
        sandboxed,
        powershell,
        macos,
        activity,
        stoppedBy: stoppedBy(ctx.signal),
        ...(networkOff !== undefined ? { networkOff } : {}),
      })
    },
  })
}

/** Reports whether `backend` can actually apply the configured sandbox on this host. */
export async function backendStatus(
  options: BashToolOptions,
  backend: SandboxBackend,
): Promise<SandboxStatus> {
  if (options.sandbox.mode === 'off') {
    const platform = options.platform ?? process.platform
    return {
      active: false,
      backend: 'none',
      reason: 'sandbox.mode is off',
      ...(platform === 'win32'
        ? {
            native: {
              ...nativeSandboxState(sandboxLayout(options)),
              active: false,
              fallback: 'wsl2' as const,
            },
          }
        : {}),
    }
  }
  const platform = options.platform ?? process.platform
  const state = platform === 'win32' ? nativeSandboxState(sandboxLayout(options)) : undefined
  const native = (active: boolean, reason?: string): { native?: NativeSandboxStatus } =>
    state === undefined
      ? {}
      : {
          native: {
            ...state,
            active,
            fallback: 'wsl2',
            ...(state.requested && !active && reason !== undefined ? { reason } : {}),
          },
        }
  const result = await backend.probe(sandboxRequest(options))
  if (result.ok) {
    refusals.delete(options)
    return {
      active: true,
      backend: backend.name,
      ...(result.networkOff !== undefined ? { networkUnavailable: result.networkOff } : {}),
      ...native(backend.shell === 'powershell'),
    }
  }
  refusals.set(options, result.reason)
  return { active: false, backend: 'none', reason: result.reason, ...native(false, result.reason) }
}

function failure(content: string): ToolResult {
  return { content, isError: true }
}

function sandboxUnavailable(reason: string): string {
  return `The command was not run: the sandbox is required but unavailable: ${reason} Do not retry; tell the user.`
}

function networkOffNote(reason: string): string {
  return `This command had no network: \`sandbox.allowedDomains\` is set, but the allowlist proxy could not be used (${reason.replace(/\.$/, '')}). Do not work around it; tell the user.`
}

function report(
  outcome: RunOutcome,
  output: CollectedOutput,
  info: {
    timeoutMs: number
    maxTimeoutMs: number
    sandboxed: boolean
    powershell?: boolean
    macos?: boolean
    activity?: NetworkActivity[]
    /** Who aborted the command, when it was aborted. */
    stoppedBy: string
    networkOff?: string
  },
): ToolResult {
  if (outcome.spawnError !== undefined) {
    const shell = info.powershell === true ? 'PowerShell in the sandbox' : 'bash'
    return failure(`Could not start ${shell}: ${outcome.spawnError}. The command was not run.`)
  }

  const notes: string[] = []
  if (output.truncated) {
    let note = `Output truncated: ${output.totalChars} characters in total, head and tail shown.`
    if (output.spillFile !== undefined) {
      note += ` Complete output${output.spillCapped ? ' (first 64 MB)' : ''}: ${output.spillFile} — search it with grep or read a range with read.`
    }
    if (output.spillError !== undefined) {
      note += ` The complete output could not be saved (${output.spillError}); rerun with a narrower command.`
    }
    notes.push(note)
  }

  let ok = false
  if (outcome.aborted) {
    notes.push(`${info.stoppedBy}; the command and its child processes were killed.`)
  } else if (outcome.timedOut) {
    const advice =
      info.timeoutMs < info.maxTimeoutMs
        ? `Retry with a larger timeout_ms (maximum ${info.maxTimeoutMs}) or a faster command.`
        : 'That is the maximum; split the work into shorter commands.'
    notes.push(
      `Timed out after ${info.timeoutMs} ms; the command and its child processes were killed. ${advice}`,
    )
  } else if (outcome.exitCode !== null) {
    ok = outcome.exitCode === 0
    notes.push(`Exit code: ${outcome.exitCode}`)
    // git exits 0 after this error when it only sets up a tracking branch; then only its own line counts.
    const gitDenial = info.macos === true ? MACOS_GIT_CONFIG_DENIAL : GIT_CONFIG_DENIAL
    const gitConfig = ok ? new RegExp(`^error: ${gitDenial.source}`, 'm') : gitDenial
    const denial = info.macos === true ? MACOS_SANDBOX_DENIAL : SANDBOX_DENIAL
    if (info.powershell === true) {
      if (WINDOWS_GIT_CONFIG_DENIAL.test(output.text)) {
        notes.push(
          'The sandbox keeps `.git\\config` and `.git\\hooks` read-only, so git cannot change the repository configuration here. Do not retry or work around it; ask the user to run this git command themselves.',
        )
      } else if (!ok && WINDOWS_SANDBOX_DENIAL.test(output.text)) {
        notes.push(
          'This may be a sandbox restriction (see the tool description), not a bug in the command. Do not try to work around it; ask the user if the access is needed.',
        )
      }
    } else if (info.sandboxed && gitConfig.test(output.text)) {
      notes.push(
        'The sandbox keeps `.git/config` and `.git/hooks` read-only, so git cannot change the repository configuration here. Do not retry or work around it; ask the user to run this git command themselves.',
      )
    } else if (!ok && info.sandboxed && SSH_DENIAL.test(output.text)) {
      notes.push(
        'The sandbox hides `~/.ssh` and other credentials, so SSH cannot authenticate here. Do not work around it; ask the user to run this command themselves.',
      )
    } else if (!ok && info.sandboxed && denial.test(output.text)) {
      notes.push(
        'This may be a sandbox restriction (see the tool description), not a bug in the command. Do not try to work around it; ask the user if the access is needed.',
      )
    }
  } else {
    notes.push(`Killed by signal ${outcome.signal ?? 'unknown'}.`)
  }

  const reached = describeActivity(info.activity ?? [])
  if (reached !== undefined) notes.push(reached)
  if (info.networkOff !== undefined) notes.push(networkOffNote(info.networkOff))

  const body = output.text === '' ? '(no output)' : output.text.replace(/\n+$/, '')
  return { content: `${body}\n\n[${notes.join('\n')}]`, ...(ok ? {} : { isError: true }) }
}
