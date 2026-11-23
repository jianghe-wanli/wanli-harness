import type { ConfigOverrides, PermissionMode, SandboxConfig } from '../core/config.ts'
import { HarnessError } from '../core/errors.ts'

/** Bad command line; `serve` maps it to exit code 2. */
export class ServeUsageError extends HarnessError {
  constructor(message: string) {
    super('usage', message)
    this.name = 'ServeUsageError'
  }
}

export interface ServeOptions {
  help: boolean
  model?: string
  mode?: PermissionMode
  sandbox?: SandboxConfig['mode']
}

const MODES = ['default', 'accept-edits', 'read-only', 'yolo'] as const
const SANDBOX_MODES = ['off', 'read-only', 'workspace-write'] as const

export const SERVE_HELP = `Usage: wanli serve [options]

Serves one working directory to an interface process: JSON lines of the serve
protocol on stdin and stdout, diagnostics on stderr. Ends when stdin closes.

Options:
      --model <name>     Model to use.
      --mode <mode>      Permission mode: ${MODES.join(', ')}.
      --sandbox <mode>   Sandbox mode: ${SANDBOX_MODES.join(', ')}.
  -h, --help             Print this help (to stderr).
`

function oneOf<T extends string>(flag: string, value: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new ServeUsageError(`${flag} must be one of ${allowed.join(', ')}`)
  }
  return value as T
}

/** Parses the arguments after `serve`. The flags mean what they mean for the CLI. */
export function parseServeArgs(argv: readonly string[]): ServeOptions {
  const options: ServeOptions = { help: false }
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
      if (next === undefined || next.startsWith('-')) {
        throw new ServeUsageError(`${flag} needs a value`)
      }
      index += 1
      return next
    }
    switch (flag) {
      case '-h':
      case '--help':
        if (inline !== undefined) throw new ServeUsageError(`${flag} does not take a value`)
        options.help = true
        break
      case '--model': {
        const model = value()
        if (model.trim() === '') throw new ServeUsageError('--model must not be empty')
        options.model = model
        break
      }
      case '--mode':
        options.mode = oneOf(flag, value(), MODES)
        break
      case '--sandbox':
        options.sandbox = oneOf(flag, value(), SANDBOX_MODES)
        break
      default:
        throw new ServeUsageError(
          arg.startsWith('-') ? `unknown option ${flag}` : 'unexpected argument',
        )
    }
  }
  return options
}

export function serveOverrides(options: ServeOptions): ConfigOverrides {
  const overrides: ConfigOverrides = {}
  if (options.model !== undefined) overrides.provider = { model: options.model }
  if (options.mode !== undefined) overrides.permissions = { mode: options.mode }
  if (options.sandbox !== undefined) overrides.sandbox = { mode: options.sandbox }
  return overrides
}
