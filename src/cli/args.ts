import { HarnessError } from '../core/errors.ts'
import type { PermissionMode, SandboxConfig } from '../core/config.ts'

/** Bad command line; `main` maps it to exit code 2. */
export class UsageError extends HarnessError {
  constructor(message: string) {
    super('usage', message)
    this.name = 'UsageError'
  }
}

export interface CliOptions {
  /** Headless mode was requested with `-p`. */
  print: boolean
  /** Prompt given on the command line; `undefined` means read it from stdin. */
  prompt?: string
  json: boolean
  continue: boolean
  resume?: string
  model?: string
  mode?: PermissionMode
  sandbox?: SandboxConfig['mode']
  cwd?: string
  /** Model requests per turn; only ever lowers the configured limit. */
  maxSteps?: number
  /** Input + output tokens per turn; only ever lowers the configured budget. */
  maxTurnTokens?: number
  /** Spend, in the currency of the configured prices, at which a headless run is stopped. */
  maxCost?: number
  /** Tools every call of which is denied for this run. */
  denyTools: string[]
}

export type ParsedArgs =
  { kind: 'help' } | { kind: 'version' } | { kind: 'run'; options: CliOptions }

const MODES = ['default', 'accept-edits', 'read-only', 'yolo'] as const
const SANDBOX_MODES = ['off', 'read-only', 'workspace-write'] as const

export const HELP_TEXT = `Usage: wanli [options]
       wanli -p <prompt> [options]
       echo <prompt> | wanli -p [options]
       wanli native-sandbox <notice|acknowledge|revoke|status>
       wanli pricing <show|set> [--json]
       wanli export <session-id>
       wanli worktrees [list|prune [--force]]

Starts an interactive session, or runs one prompt headless with -p.

Options:
  -p, --print [prompt]   Headless: run one prompt and exit. Without a prompt
                         (or with "-") the prompt is read from stdin. The final
                         answer goes to stdout, progress to stderr. Requests
                         that would need approval are denied.
      --json             With -p: write one AgentEvent as JSON per stdout line,
                         then one final line {"type":"result",...} with the end
                         reason, exit code, final text, usage, cost, session id.
  -c, --continue         Continue the most recent session of this directory.
      --resume <id>      Resume a session by id.
      --model <name>     Model to use.
      --mode <mode>      Permission mode: ${MODES.join(', ')}.
      --sandbox <mode>   Sandbox mode: ${SANDBOX_MODES.join(', ')}.
      --cwd <dir>        Working directory (default: current directory).
      --max-steps <n>    Model requests per turn. Can lower the configured
                         limits.maxSteps, never raise it.
      --max-turn-tokens <n>
                         Input + output tokens per turn, checked between steps.
                         Can lower the configured limits.maxTurnTokens, never
                         raise it.
      --max-cost <amount>
                         With -p: stop the run once it has cost this much, in
                         the currency of the configured pricing (required).
      --deny-tool <name> Deny every call of this tool (repeatable), also for
                         subagents. No rule, mode or approval lifts it.
  -v, --version          Print the version.
  -h, --help             Print this help.

On Windows, "wanli native-sandbox" shows and records the notice that the opt-in
native sandbox (sandbox.windows: mxc in the user config) needs; see its --help.

"wanli pricing" shows and sets the prices the cost display uses (user config
only, per model if wanted); see its --help.

"wanli export <session-id>" prints a session as Markdown on stdout; /export in
an interactive session writes it to <WANLI_HOME>/exports/<session-id>.md.

"wanli worktrees" lists what subagent worktrees left behind in this project
(worktrees of killed runs, wanli/task-* branches) and "wanli worktrees prune"
removes what is safe to remove; see its --help.

Interactive commands: /help /new /resume [id] /compact /undo /rewind [n] /fork [n]
                      /plan [task] /go /status /mcp /memory /export /worktrees
                      /exit
Ctrl-C interrupts the running turn; press it twice when idle to exit.

Exit codes: 0 completed, 1 error, 2 usage error, 3 stopped at a limit (steps,
turn tokens or cost), 130 interrupted.
`

function oneOf<T extends string>(flag: string, value: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new UsageError(`${flag} must be one of ${allowed.join(', ')} (got "${value}")`)
  }
  return value as T
}

function positive(flag: string, value: string, integer: boolean): number {
  const number = /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : Number.NaN
  if (!Number.isFinite(number) || number <= 0 || (integer && !Number.isSafeInteger(number))) {
    throw new UsageError(
      `${flag} must be a positive ${integer ? 'whole number' : 'number'} (got "${value}")`,
    )
  }
  return number
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const options: CliOptions = { print: false, json: false, continue: false, denyTools: [] }
  let help = false
  let version = false

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string
    let flag = arg
    let inline: string | undefined
    const equals = arg.indexOf('=')
    if (arg.startsWith('--') && equals !== -1) {
      flag = arg.slice(0, equals)
      inline = arg.slice(equals + 1)
    }

    const value = (): string => {
      if (inline !== undefined) return inline
      const next = argv[index + 1]
      if (next === undefined || (next.startsWith('-') && next !== '-')) {
        throw new UsageError(`${flag} needs a value`)
      }
      index += 1
      return next
    }
    const noValue = (): void => {
      if (inline !== undefined) throw new UsageError(`${flag} does not take a value`)
    }

    switch (flag) {
      case '-h':
      case '--help':
        noValue()
        help = true
        break
      case '-v':
      case '--version':
        noValue()
        version = true
        break
      case '-p':
      case '--print': {
        if (options.print) throw new UsageError(`${flag} given more than once`)
        options.print = true
        const next = argv[index + 1]
        if (inline !== undefined) {
          options.prompt = inline
        } else if (next === '-') {
          index += 1
        } else if (next !== undefined && !next.startsWith('-')) {
          options.prompt = next
          index += 1
        }
        break
      }
      case '--json':
        noValue()
        options.json = true
        break
      case '-c':
      case '--continue':
        noValue()
        options.continue = true
        break
      case '--resume':
        options.resume = value()
        break
      case '--model':
        options.model = value()
        break
      case '--mode':
        options.mode = oneOf(flag, value(), MODES)
        break
      case '--sandbox':
        options.sandbox = oneOf(flag, value(), SANDBOX_MODES)
        break
      case '--cwd':
        options.cwd = value()
        break
      case '--max-steps':
        options.maxSteps = positive(flag, value(), true)
        break
      case '--max-turn-tokens':
        options.maxTurnTokens = positive(flag, value(), true)
        break
      case '--max-cost':
        options.maxCost = positive(flag, value(), false)
        break
      case '--deny-tool': {
        const name = value().trim()
        if (name === '') throw new UsageError(`${flag} must not be empty`)
        if (!options.denyTools.includes(name)) options.denyTools.push(name)
        break
      }
      default:
        if (arg.startsWith('-')) throw new UsageError(`unknown option ${flag}`)
        throw new UsageError(
          `unexpected argument "${arg}" (pass a prompt with -p, quoted as one argument)`,
        )
    }
  }

  if (help) return { kind: 'help' }
  if (version) return { kind: 'version' }

  if (options.json && !options.print) throw new UsageError('--json requires -p')
  if (options.maxCost !== undefined && !options.print) {
    throw new UsageError('--max-cost requires -p')
  }
  if (options.continue && options.resume !== undefined) {
    throw new UsageError('--continue and --resume cannot be combined')
  }
  for (const [flag, text] of [
    ['--resume', options.resume],
    ['--model', options.model],
    ['--cwd', options.cwd],
    ['-p', options.prompt],
  ] as const) {
    if (text !== undefined && text.trim() === '') throw new UsageError(`${flag} must not be empty`)
  }
  return { kind: 'run', options }
}
