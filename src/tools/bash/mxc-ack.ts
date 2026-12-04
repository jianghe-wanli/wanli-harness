import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * Raised whenever the notice gains or loses a statement. An acknowledgement of an older notice
 * no longer counts: the person agreed to a different text.
 */
export const NATIVE_SANDBOX_NOTICE_VERSION = 1

/** What a person has to have read before commands may run in the native Windows sandbox. */
export const NATIVE_SANDBOX_NOTICE = [
  'Native Windows sandbox (Microsoft MXC process container)',
  '',
  'By default wanli confines commands on Windows with bubblewrap inside WSL2. The native',
  'sandbox runs them as PowerShell commands in a Microsoft MXC process container instead, so',
  'Windows toolchains work. It is weaker than the WSL2 sandbox in these ways:',
  '',
  '  - A program in the sandbox can capture the screen: it sees whatever is on your display,',
  '    including other windows.',
  '  - A program in the sandbox can clear the clipboard (it cannot read or set it).',
  '  - A program in the sandbox can find out whether a window with a given title is open.',
  '  - Microsoft MXC sends required diagnostic data to Microsoft for every command it runs.',
  '    wanli cannot turn this off.',
  '',
  'Files, network and environment are confined as in WSL2: writes stay in the project, the',
  'network is off, credentials in your home directory and the API key are out of reach.',
].join('\n')

/** The recorded acknowledgement of the native sandbox notice. */
export interface NativeSandboxAck {
  /** `NATIVE_SANDBOX_NOTICE_VERSION` of the text that was shown. */
  notice: number
  /** ISO timestamp of the acknowledgement. */
  acknowledgedAt: string
}

/** The file below the harness home that records the acknowledgement. */
export function nativeSandboxAckFile(home: string): string {
  return join(home, 'native-sandbox.json')
}

/** The acknowledgement of the current notice, or undefined when there is none that counts. */
export function readNativeSandboxAck(home: string): NativeSandboxAck | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(nativeSandboxAckFile(home), 'utf8'))
  } catch {
    // Missing, unreadable or damaged: nothing was acknowledged, as far as can be told.
    return undefined
  }
  const entry = (raw as { mxc?: unknown } | null)?.mxc
  if (typeof entry !== 'object' || entry === null) return undefined
  const { notice, acknowledgedAt } = entry as Record<string, unknown>
  if (notice !== NATIVE_SANDBOX_NOTICE_VERSION || typeof acknowledgedAt !== 'string') {
    return undefined
  }
  return { notice, acknowledgedAt }
}

/** Records that the person read the current notice and agreed to it. */
export function acknowledgeNativeSandbox(home: string, now = new Date()): NativeSandboxAck {
  const ack: NativeSandboxAck = {
    notice: NATIVE_SANDBOX_NOTICE_VERSION,
    acknowledgedAt: now.toISOString(),
  }
  const file = nativeSandboxAckFile(home)
  mkdirSync(dirname(file), { recursive: true })
  const draft = `${file}.${process.pid}.tmp`
  writeFileSync(draft, `${JSON.stringify({ mxc: ack }, null, 2)}\n`, { mode: 0o600 })
  renameSync(draft, file)
  return ack
}

/** Withdraws the acknowledgement; resolves `false` when there was none. */
export function revokeNativeSandboxAck(home: string): boolean {
  const had = readNativeSandboxAck(home) !== undefined
  rmSync(nativeSandboxAckFile(home), { force: true })
  return had
}
