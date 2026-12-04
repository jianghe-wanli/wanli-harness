import { createInterface } from 'node:readline'
import {
  NATIVE_SANDBOX_NOTICE,
  acknowledgeNativeSandbox,
  readNativeSandboxAck,
  revokeNativeSandboxAck,
} from '../app.ts'
import { loadConfig, resolvePaths } from '../core/config.ts'
import { UsageError } from './args.ts'
import type { Env, TtyLike } from './style.ts'

export const NATIVE_SANDBOX_HELP = `Usage: wanli native-sandbox <command>

The native Windows sandbox runs commands as PowerShell in a Microsoft MXC process
container instead of bubblewrap inside WSL2. It is off unless you turn it on.

Commands:
  notice               Print what the native sandbox does not protect against.
  acknowledge [--yes]  Record that you read the notice and accept it. Asks for
                       confirmation on a terminal; --yes answers it.
  revoke               Withdraw the acknowledgement; native mode stops at once.
  status [--json]      Whether native mode is asked for and acknowledged.

To turn native mode on: acknowledge the notice, then set in the user config
(~/.wanli/config.yaml):

  sandbox:
    windows: mxc

A project config cannot turn it on. Without both, or when the start-up check
fails, commands are refused: run wanli inside WSL2 (the default).
`

export interface NativeIO {
  stdin: NodeJS.ReadableStream & TtyLike
  stdout: NodeJS.WritableStream
  env: Env
  cwd: string
}

function ask(io: NativeIO, question: string): Promise<string> {
  return new Promise((done) => {
    const reader = createInterface({ input: io.stdin, output: io.stdout })
    let answered = false
    reader.question(question, (answer) => {
      answered = true
      reader.close()
      done(answer)
    })
    reader.once('close', () => {
      if (!answered) done('')
    })
  })
}

/** `wanli native-sandbox ...`: shows the notice and records or withdraws its acknowledgement. */
export async function runNativeSandbox(argv: readonly string[], io: NativeIO): Promise<number> {
  const [command, ...rest] = argv
  const flags = new Set(rest)
  const only = (...allowed: string[]): void => {
    const unknown = rest.find((flag) => !allowed.includes(flag))
    if (unknown !== undefined)
      throw new UsageError(`native-sandbox ${command}: unknown "${unknown}"`)
  }
  const paths = resolvePaths({ cwd: io.cwd, env: io.env })
  const out = (text: string): void => {
    io.stdout.write(`${text}\n`)
  }

  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      io.stdout.write(NATIVE_SANDBOX_HELP)
      return 0
    case 'notice':
      only()
      out(NATIVE_SANDBOX_NOTICE)
      out('')
      out('To accept this and allow native mode: wanli native-sandbox acknowledge')
      return 0
    case 'acknowledge': {
      only('--yes')
      out(NATIVE_SANDBOX_NOTICE)
      out('')
      if (!flags.has('--yes')) {
        if (io.stdin.isTTY !== true) {
          throw new UsageError(
            'native-sandbox acknowledge needs a terminal to confirm on, or --yes once you have read the notice',
          )
        }
        const answer = await ask(io, 'Type "yes" to accept this and allow native mode: ')
        if (answer.trim().toLowerCase() !== 'yes') {
          out('Not acknowledged. Native mode stays off.')
          return 1
        }
      }
      const ack = acknowledgeNativeSandbox(paths.home)
      out(`Acknowledged on ${ack.acknowledgedAt}.`)
      out(
        `Native mode is used once ${paths.userConfigFile} has:\n\n  sandbox:\n    windows: mxc\n\nUndo with: wanli native-sandbox revoke`,
      )
      return 0
    }
    case 'revoke':
      only()
      out(
        revokeNativeSandboxAck(paths.home)
          ? 'Acknowledgement withdrawn. Native mode is off; run wanli inside WSL2.'
          : 'There was no acknowledgement. Native mode is off.',
      )
      return 0
    case 'status': {
      only('--json')
      const requested = loadConfig({ cwd: io.cwd, env: io.env }).config.sandbox.windows === 'mxc'
      const ack = readNativeSandboxAck(paths.home)
      if (flags.has('--json')) {
        out(
          JSON.stringify({
            platform: process.platform,
            requested,
            acknowledged: ack !== undefined,
            ...(ack !== undefined ? { acknowledgedAt: ack.acknowledgedAt } : {}),
            fallback: 'wsl2',
          }),
        )
        return 0
      }
      out(`requested     ${requested ? 'yes (sandbox.windows: mxc)' : 'no (default: WSL2)'}`)
      out(`acknowledged  ${ack !== undefined ? `yes, on ${ack.acknowledgedAt}` : 'no'}`)
      if (process.platform !== 'win32') {
        out('This host is not Windows: the native sandbox is never used here.')
      } else if (requested && ack !== undefined) {
        out('Native mode is on if its start-up check passes; see /status in a session.')
      } else {
        out('Native mode is off. Commands need WSL2.')
      }
      return 0
    }
    default:
      throw new UsageError(`native-sandbox: unknown command "${command}"`)
  }
}
