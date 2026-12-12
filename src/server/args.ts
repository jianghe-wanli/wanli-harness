import type { ConfigOverrides, PermissionMode, ProviderApi, SandboxConfig } from '../core/config.ts'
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
  api?: ProviderApi
  baseUrl?: string
  apiKeyEnv?: string
  mode?: PermissionMode
  sandbox?: SandboxConfig['mode']
  windowsSandbox?: NonNullable<SandboxConfig['windows']>
}

const APIS = ['openai', 'anthropic', 'gemini'] as const
const MODES = ['default', 'accept-edits', 'read-only', 'yolo'] as const
const SANDBOX_MODES = ['off', 'read-only', 'workspace-write'] as const
const WINDOWS_SANDBOXES = ['wsl2', 'mxc'] as const

export const SERVE_HELP = `Usage: wanli serve [options]

Serves one working directory to an interface process: JSON lines of the serve
protocol on stdin and stdout, diagnostics on stderr. Ends when stdin closes.

Options:
      --model <name>     Model to use.
      --api <api>        Provider API: ${APIS.join(', ')}; as \`provider.api\` in the
                         user config.
      --base-url <url>   Provider base URL, without /chat/completions.
      --api-key-env <NAME>
                         Environment variable that holds the API key.
      --mode <mode>      Permission mode: ${MODES.join(', ')}.
      --sandbox <mode>   Sandbox mode: ${SANDBOX_MODES.join(', ')}.
      --windows-sandbox <engine>
                         On native Windows: ${WINDOWS_SANDBOXES.join(' or ')}, as \`sandbox.windows\` in the
                         user config. mxc still needs its acknowledged notice.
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
      case '--api':
        options.api = oneOf(flag, value(), APIS)
        break
      case '--base-url': {
        const baseUrl = value()
        if (!/^https?:\/\/\S+$/.test(baseUrl)) {
          throw new ServeUsageError('--base-url must be an http or https URL')
        }
        options.baseUrl = baseUrl
        break
      }
      case '--api-key-env': {
        const name = value()
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          throw new ServeUsageError('--api-key-env must be an environment variable name')
        }
        options.apiKeyEnv = name
        break
      }
      case '--mode':
        options.mode = oneOf(flag, value(), MODES)
        break
      case '--sandbox':
        options.sandbox = oneOf(flag, value(), SANDBOX_MODES)
        break
      case '--windows-sandbox':
        options.windowsSandbox = oneOf(flag, value(), WINDOWS_SANDBOXES)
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
  const provider: NonNullable<ConfigOverrides['provider']> = {}
  if (options.model !== undefined) provider.model = options.model
  if (options.api !== undefined) provider.api = options.api
  if (options.baseUrl !== undefined) provider.baseUrl = options.baseUrl
  if (options.apiKeyEnv !== undefined) provider.apiKeyEnv = options.apiKeyEnv
  if (Object.keys(provider).length > 0) overrides.provider = provider
  if (options.mode !== undefined) overrides.permissions = { mode: options.mode }
  const sandbox: NonNullable<ConfigOverrides['sandbox']> = {}
  if (options.sandbox !== undefined) sandbox.mode = options.sandbox
  if (options.windowsSandbox !== undefined) sandbox.windows = options.windowsSandbox
  if (Object.keys(sandbox).length > 0) overrides.sandbox = sandbox
  return overrides
}
