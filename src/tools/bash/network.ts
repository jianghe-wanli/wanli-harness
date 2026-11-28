import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import type { SandboxConfig } from '../../core/config.ts'
import { errorMessage } from '../../core/errors.ts'
import { openEgressSession, parseAllowedDomains, underForwarder } from './egress.ts'
import {
  buildBwrapArgs,
  resolveExisting,
  runBwrap,
  type EgressMount,
  type SandboxLayout,
} from './sandbox.ts'
import type { WslHost } from './wsl.ts'

/** `allowlist` when commands get the filtering proxy instead of no network or the host's. */
export function networkMode(sandbox: SandboxConfig): 'off' | 'allowlist' | 'full' {
  if (sandbox.network) return 'full'
  return Array.isArray(sandbox.allowedDomains) && sandbox.allowedDomains.length === 0
    ? 'off'
    : 'allowlist'
}

/** The harness's own runtime, which runs the forwarder inside the sandbox. */
export function forwarderRuntime(): string {
  return realpathSync(process.execPath)
}

export function egressMount(dir: string): EgressMount {
  return { dir, node: forwarderRuntime() }
}

const ALLOWED_NAME = 'allowed.wanli-probe.invalid'
const DENIED_NAME = 'denied.wanli-probe.invalid'

/**
 * Run inside the sandbox, under the forwarder. Fails unless loopback is the only interface, a
 * listener on the host's loopback (port in `$1`) is out of reach, the proxy tunnels to the
 * allowed test name and refuses the other one.
 */
const NETWORK_CHECK_SCRIPT = `
seen=0
while read -r name _; do
  case $name in
    *:*)
      seen=1
      if [ "\${name%%:*}" != lo ]; then echo "the sandbox has a network interface besides loopback (\${name%%:*})"; exit 1; fi ;;
  esac
done < /proc/net/dev
if [ "$seen" -ne 1 ]; then echo "the network interfaces of the sandbox could not be listed (/proc/net/dev)"; exit 1; fi
if (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; then
  echo "a listener on the host's loopback address can be reached directly from the sandbox"; exit 1
fi
port=\${HTTP_PROXY##*:}
case $port in ''|*[!0-9]*) echo "the forwarder did not set HTTP_PROXY"; exit 1 ;; esac
ask() {
  if ! exec 3<>"/dev/tcp/127.0.0.1/$port"; then echo "the forwarder is not listening on 127.0.0.1:$port"; exit 1; fi
  printf 'CONNECT %s:443 HTTP/1.1\\r\\nHost: %s:443\\r\\n\\r\\n' "$1" "$1" >&3
  read -r -t 5 status <&3 || status=
}
ask ${ALLOWED_NAME}
case $status in *' 200 '*) ;; *) echo "the proxy did not open a tunnel to an allowed host (answer: $status)"; exit 1 ;; esac
read -r -t 5 _ <&3
read -r -t 5 nonce <&3 || nonce=
exec 3>&-
ask ${DENIED_NAME}
case $status in *' 403 '*) ;; *) echo "the proxy did not refuse a host that is not allowed (answer: $status)"; exit 1 ;; esac
exec 3>&-
echo "tunnel:$nonce"
`

export interface NetworkProbeInput {
  bwrap: string
  layout: SandboxLayout
  env: Record<string, string>
  wsl?: WslHost
  timeoutMs?: number
}

export type NetworkProbe = { ok: true } | { ok: false; reason: string }

function listen(onConnection: (socket: Socket) => void): Promise<{ port: number; close(): void }> {
  return new Promise((done, fail) => {
    const server = createServer(onConnection)
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.unref()
      done({ port, close: () => server.close() })
    })
  })
}

/**
 * Proves, with a real sandbox and no use of the real network, that allowlist mode holds on this
 * host: commands cannot connect anywhere directly, and the chain forwarder → socket → proxy
 * both passes an allowed host and refuses another. The proxy's outgoing side is pointed at a
 * local listener for the test.
 */
export async function probeNetwork(input: NetworkProbeInput): Promise<NetworkProbe> {
  const parsed = parseAllowedDomains(input.layout.sandbox.allowedDomains)
  if (!parsed.ok) return parsed
  const test = parseAllowedDomains([ALLOWED_NAME])
  if (!test.ok) return test

  const nonce = randomBytes(8).toString('hex')
  let direct = 0
  let viaProxy = 0
  let canary: { port: number; close(): void }
  try {
    canary = await listen((socket) => {
      direct += 1
      socket.on('error', () => socket.destroy())
      socket.end(`${nonce}\n`)
    })
  } catch (error) {
    return { ok: false, reason: `the network check could not listen (${errorMessage(error)})` }
  }
  let session
  try {
    session = await openEgressSession(test.list, {
      lookup: () => Promise.resolve([{ address: '192.0.2.1', family: 4 }]),
      dial: () =>
        new Promise((done, fail) => {
          viaProxy += 1
          const socket = connect({ host: '127.0.0.1', port: canary.port, allowHalfOpen: true })
          socket.once('connect', () => done(socket))
          socket.once('error', fail)
        }),
    })
  } catch (error) {
    canary.close()
    return { ok: false, reason: `the proxy could not start (${errorMessage(error)})` }
  }
  try {
    const built = buildBwrapArgs(
      input.layout,
      resolveExisting(input.layout.projectRoot),
      input.wsl,
      egressMount(session.dir),
    )
    if (!built.ok) return built
    const check = { file: 'bash', args: ['-c', NETWORK_CHECK_SCRIPT, 'bash', String(canary.port)] }
    const ran = await runBwrap(
      input.bwrap,
      [...built.args, '--', ...underForwarder(check)],
      input.env,
      input.timeoutMs ?? 15_000,
    )
    if (!ran.ok) {
      const detail = [ran.stdout, ran.stderr].find((text) => text !== '') ?? ran.error
      return { ok: false, reason: detail }
    }
    const activity = session.activity()
    const saw = (action: string, name: string): boolean =>
      activity.some((entry) => entry.action === action && entry.target === `${name}:443`)
    if (ran.stdout !== `tunnel:${nonce}`) {
      return { ok: false, reason: 'the tunnel through the proxy did not carry data' }
    }
    // Each side is counted once: the tunnel reached the listener, and nothing else did.
    if (direct !== 1 || viaProxy !== 1) {
      return { ok: false, reason: 'the test listener was reached other than through the proxy' }
    }
    if (!saw('allowed', ALLOWED_NAME) || !saw('denied', DENIED_NAME)) {
      return { ok: false, reason: 'the proxy did not record what it allowed and denied' }
    }
    return { ok: true }
  } finally {
    canary.close()
    await session.close()
  }
}
