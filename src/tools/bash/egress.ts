import { lookup as dnsLookup } from 'node:dns/promises'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { BlockList, connect, isIP, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { domainToASCII } from 'node:url'
import { errorMessage } from '../../core/errors.ts'

/** Hosts commands may reach: exact names, and names below a `*.` entry. */
export interface AllowList {
  exact: Set<string>
  /** `.example.com` for the entry `*.example.com`. */
  suffixes: string[]
  /** The entries as normalised, for display. */
  entries: string[]
}

const LABEL = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?'
const HOST_NAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`)

function normalHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.$/, '')
}

function isHostName(host: string): boolean {
  if (host.length > 253 || !HOST_NAME.test(host)) return false
  // A numeric last label is an address in one of the forms getaddrinfo accepts (`127.1`, `0x7f.1`).
  const last = host.slice(host.lastIndexOf('.') + 1)
  return !/^(?:\d+|0x[0-9a-f]*)$/.test(last)
}

/** Reads `sandbox.allowedDomains`. One bad entry fails the whole list: guessing what was meant could allow too much. */
export function parseAllowedDomains(
  entries: unknown,
): { ok: true; list: AllowList } | { ok: false; reason: string } {
  if (!Array.isArray(entries)) {
    return { ok: false, reason: 'sandbox.allowedDomains is not a list' }
  }
  const list: AllowList = { exact: new Set(), suffixes: [], entries: [] }
  for (const entry of entries) {
    const bad = (): { ok: false; reason: string } => ({
      ok: false,
      reason: `sandbox.allowedDomains entry "${String(entry)}" is not a host name or a "*.example.com" pattern (no scheme, port, path or IP address)`,
    })
    if (typeof entry !== 'string') return bad()
    // domainToASCII parses like a URL host and would quietly drop a path or a port.
    if (/[\s/\\:@?#%[\]]/.test(entry.trim())) return bad()
    const wildcard = entry.trim().startsWith('*.')
    const name = domainToASCII(normalHost(wildcard ? entry.trim().slice(2) : entry))
    if (!isHostName(name)) return bad()
    const shown = wildcard ? `*.${name}` : name
    if (list.entries.includes(shown)) continue
    list.entries.push(shown)
    if (wildcard) list.suffixes.push(`.${name}`)
    else list.exact.add(name)
  }
  return { ok: true, list }
}

export function hostAllowed(list: AllowList, host: string): boolean {
  return list.exact.has(host) || list.suffixes.some((suffix) => host.endsWith(suffix))
}

const BLOCKED = new BlockList()
for (const [prefix, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  // Carrier-grade NAT; cloud metadata services live here too (100.100.100.200).
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  // Link-local, with the metadata address 169.254.169.254.
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(prefix, bits, 'ipv4')
}
for (const [prefix, bits] of [
  ['::', 128],
  ['::1', 128],
  // Forms that carry an IPv4 address inside: NAT64, 6to4, Teredo. A mapped address
  // (::ffff:a.b.c.d) is not listed: BlockList checks it against the IPv4 rules, and a rule
  // for the mapped range would in turn match every IPv4 address.
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['2002::', 16],
  ['2001::', 32],
  ['100::', 64],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED.addSubnet(prefix, bits, 'ipv6')
}

/** Whether `address` is loopback, private, link-local, multicast or otherwise not a public unicast address. */
export function isBlockedAddress(address: string): boolean {
  const plain = address.replace(/%.*$/, '')
  const family = isIP(plain)
  if (family === 0) return true
  return BLOCKED.check(plain, family === 4 ? 'ipv4' : 'ipv6')
}

/** What the proxy did with the requests for one host and port during one command. */
export interface NetworkActivity {
  action: 'allowed' | 'denied' | 'failed'
  /** `host:port` as asked for, or a placeholder when it was not a host name. */
  target: string
  /** Why it was denied or failed. */
  reason?: string
  count: number
}

export interface ResolvedAddress {
  address: string
  family: number
}

/** Where the proxy's own network access can be replaced, for the startup probe and tests. */
export interface EgressHooks {
  /** Resolves a host name on the host. Defaults to the system resolver. */
  lookup?: (host: string) => Promise<ResolvedAddress[]>
  /** Opens the connection to an address that passed every check. Defaults to a TCP connection. */
  dial?: (address: ResolvedAddress, port: number, signal: AbortSignal) => Promise<Socket>
  /** The directory the socket directory is created in. Defaults to a private one under the temp dir. */
  parentDir?: string
}

/** The proxy of one command: a Unix socket in a directory of its own. */
export interface EgressSession {
  /** Host directory holding `proxy.sock` and an empty `node` file to mount the runtime on. */
  dir: string
  activity(): NetworkActivity[]
  /** Stops listening, drops every connection and removes the directory. */
  close(): Promise<void>
}

export const ALLOWED_PORTS: readonly number[] = [80, 443]
const CONNECT_TIMEOUT_MS = 15_000
const MAX_ACTIVITY = 100

// Directories of proxies still open, removed if the harness exits before they are closed.
const liveDirs = new Set<string>()
let exitHook = false

/** A directory only this user can enter (mkdtemp makes it 0700), so no one else reaches the socket. */
function sessionDir(parent: string | undefined): string {
  const dir = mkdtempSync(join(parent ?? tmpdir(), 'wanli-net-'))
  liveDirs.add(dir)
  if (!exitHook) {
    exitHook = true
    process.on('exit', () => {
      for (const left of liveDirs) rmSync(left, { recursive: true, force: true })
    })
  }
  return dir
}

function defaultLookup(host: string): Promise<ResolvedAddress[]> {
  // The trailing dot makes the name absolute: without it the resolver may append a search
  // domain from resolv.conf and answer for a name that is not the one on the list.
  return dnsLookup(`${host}.`, { all: true })
}

function defaultDial(address: ResolvedAddress, port: number, signal: AbortSignal): Promise<Socket> {
  return new Promise((done, fail) => {
    const socket = connect({ host: address.address, port, allowHalfOpen: true })
    // A proxy that closes while this is still connecting takes the attempt with it.
    const abort = (): void => void socket.destroy(new Error('the proxy closed'))
    const timer = setTimeout(
      () => socket.destroy(new Error('connection timed out')),
      CONNECT_TIMEOUT_MS,
    )
    const settle = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort)
    socket.once('connect', () => {
      settle()
      socket.removeAllListeners('error')
      done(socket)
    })
    socket.once('error', (error) => {
      settle()
      fail(error)
    })
  })
}

/** The path and query of an absolute `http://` request target, byte for byte. */
function rawTarget(target: string): string {
  const rest = target.replace(/^http:\/\/[^/?#]*/i, '').replace(/#.*$/, '')
  return rest.startsWith('/') ? rest : `/${rest}`
}

type Verdict =
  | { ok: true; host: string; port: number; addresses: ResolvedAddress[] }
  | { ok: false; status: number; message: string }

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** Header pairs to pass on: without the hop-by-hop ones and those the `Connection` header names. */
function endToEnd(message: IncomingMessage, keep: string[] = []): string[] {
  const dropped = new Set(HOP_BY_HOP)
  for (const name of keep) dropped.delete(name)
  for (const name of String(message.headers.connection ?? '').split(',')) {
    if (name.trim() !== '') dropped.add(name.trim().toLowerCase())
  }
  const headers: string[] = []
  for (let i = 0; i + 1 < message.rawHeaders.length; i += 2) {
    const name = message.rawHeaders[i] as string
    if (!dropped.has(name.toLowerCase())) headers.push(name, message.rawHeaders[i + 1] as string)
  }
  return headers
}

/**
 * Starts the filtering proxy for one command. It speaks HTTP proxy protocol on a Unix socket:
 * `CONNECT` tunnels (TLS is passed through untouched, only the host name of the request line is
 * matched) and plain HTTP requests with an absolute URL. A request goes out only when its port
 * is 80 or 443, its host is on `list`, and every address the host resolves to is public; the
 * connection is then made to that checked address, so a second DNS answer cannot redirect it.
 */
export async function openEgressSession(
  list: AllowList,
  hooks: EgressHooks = {},
): Promise<EgressSession> {
  const lookup = hooks.lookup ?? defaultLookup
  const dial = hooks.dial ?? defaultDial
  const seen = new Map<string, NetworkActivity>()
  const sockets = new Set<Duplex>()
  let closed = false
  const closing = new AbortController()

  const track = <S extends Duplex>(socket: S): S => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    // A reset from either side is the end of that connection, nothing more.
    socket.on('error', () => socket.destroy())
    return socket
  }

  const record = (action: NetworkActivity['action'], target: string, reason?: string): void => {
    const key = `${action} ${target} ${reason ?? ''}`
    const known = seen.get(key)
    if (known !== undefined) {
      known.count += 1
      return
    }
    if (seen.size >= MAX_ACTIVITY) {
      const more = `${action} more`
      const rest = seen.get(more) ?? { action, target: '(more hosts, not listed)', count: 0 }
      rest.count += 1
      seen.set(more, rest)
      return
    }
    seen.set(key, { action, target, ...(reason !== undefined ? { reason } : {}), count: 1 })
  }

  const decide = async (rawHost: string, port: number): Promise<Verdict> => {
    const host = normalHost(rawHost.replace(/^\[(.*)\]$/, '$1'))
    const deny = (target: string, reason: string): Verdict => {
      record('denied', target, reason)
      return { ok: false, status: 403, message: `${target} is denied: ${reason}` }
    }
    if (isIP(host) !== 0) return deny(`${host}:${port}`, 'IP addresses are never allowed')
    // The name comes from the command; only a well-formed one is repeated in the log.
    if (!isHostName(host)) return deny('(malformed host name)', 'not a host name')
    const target = `${host}:${port}`
    if (!ALLOWED_PORTS.includes(port)) {
      return deny(target, `only ports ${ALLOWED_PORTS.join(' and ')} are allowed`)
    }
    if (!hostAllowed(list, host)) return deny(target, 'not in sandbox.allowedDomains')
    let addresses: ResolvedAddress[]
    try {
      addresses = await lookup(host)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      record('failed', target, `could not be resolved${code !== undefined ? ` (${code})` : ''}`)
      return { ok: false, status: 502, message: `${target} could not be resolved` }
    }
    if (addresses.length === 0) {
      record('failed', target, 'could not be resolved')
      return { ok: false, status: 502, message: `${target} could not be resolved` }
    }
    // One private answer among public ones is enough: the name is not one to trust.
    const local = addresses.find((entry) => isBlockedAddress(entry.address))
    if (local !== undefined) {
      return deny(target, `resolves to a private or local address (${local.address})`)
    }
    return { ok: true, host, port, addresses }
  }

  const reach = async (verdict: Verdict & { ok: true }): Promise<Socket | undefined> => {
    const target = `${verdict.host}:${verdict.port}`
    let failure = 'connection failed'
    for (const address of verdict.addresses) {
      if (closed) return undefined
      try {
        const socket = await dial(address, verdict.port, closing.signal)
        if (closed) {
          socket.destroy()
          return undefined
        }
        record('allowed', target)
        return track(socket)
      } catch (error) {
        if (closed) return undefined
        failure = `connection failed (${errorMessage(error)})`
      }
    }
    record('failed', target, failure)
    return undefined
  }

  const refuse = (socket: Duplex, status: number, message: string): void => {
    const body = `wanli sandbox: ${message}\n`
    socket.end(
      `HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : status === 400 ? 'Bad Request' : 'Bad Gateway'}\r\n` +
        `Content-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    )
  }

  const tunnel = async (request: IncomingMessage, client: Duplex, head: Buffer): Promise<void> => {
    const match = /^(\[[^\]]+\]|[^:[\]]+):(\d{1,5})$/.exec(request.url ?? '')
    if (match === null) {
      record('denied', '(malformed CONNECT request)', 'not a host name')
      return refuse(client, 400, 'malformed CONNECT request')
    }
    const verdict = await decide(match[1] as string, Number(match[2]))
    if (!verdict.ok) return refuse(client, verdict.status, verdict.message)
    const upstream = await reach(verdict)
    if (upstream === undefined) {
      return refuse(client, 502, `${verdict.host}:${verdict.port} could not be reached`)
    }
    if (client.destroyed) {
      upstream.destroy()
      return
    }
    client.once('close', () => upstream.destroy())
    upstream.once('close', () => client.destroy())
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0) upstream.write(head)
    client.pipe(upstream)
    upstream.pipe(client)
  }

  const forward = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const fail = (status: number, message: string): void => {
      if (response.headersSent) {
        response.destroy()
        return
      }
      response.writeHead(status, { 'Content-Type': 'text/plain', Connection: 'close' })
      response.end(`wanli sandbox: ${message}\n`)
    }
    let url: URL
    try {
      url = new URL(request.url ?? '')
    } catch {
      record('denied', '(malformed request)', 'not a proxy request')
      return fail(400, 'not a proxy request: the request line needs an absolute http:// URL')
    }
    if (url.protocol !== 'http:') {
      record('denied', '(malformed request)', 'not a proxy request')
      return fail(400, `the proxy forwards http:// URLs and CONNECT tunnels, not ${url.protocol}`)
    }
    const verdict = await decide(url.hostname, url.port === '' ? 80 : Number(url.port))
    if (!verdict.ok) return fail(verdict.status, verdict.message)
    const socket = await reach(verdict)
    if (socket === undefined) {
      return fail(502, `${verdict.host}:${verdict.port} could not be reached`)
    }
    const headers = endToEnd(request, ['transfer-encoding']).filter(
      (_, i, all) => (all[i - (i % 2)] as string).toLowerCase() !== 'host',
    )
    headers.push('Host', url.host, 'Connection', 'close')
    const upstream = httpRequest({
      createConnection: () => socket,
      method: request.method ?? 'GET',
      // As the command wrote it: URL would rewrite the path (`%2e%2e`, `/./`), and the server
      // must see the request the command made.
      path: rawTarget(request.url ?? ''),
      headers,
      setHost: false,
    })
    upstream.on('response', (answer) => {
      response.writeHead(
        answer.statusCode ?? 502,
        answer.statusMessage,
        endToEnd(answer, ['transfer-encoding']),
      )
      answer.pipe(response)
      answer.on('error', () => response.destroy())
    })
    upstream.on('error', (error) => {
      fail(502, `${verdict.host}:${verdict.port} failed (${errorMessage(error)})`)
    })
    response.on('close', () => socket.destroy())
    request.pipe(upstream)
  }

  const server = createServer()
  server.on('connection', (socket) => track(socket))
  server.on('connect', (request, client: Duplex, head: Buffer) => {
    tunnel(request, client, head).catch(() => client.destroy())
  })
  server.on('request', (request, response) => {
    forward(request, response).catch(() => response.destroy())
  })
  server.on('clientError', (_error, socket) => {
    // Something was asked for and not served, so it is on the record like any other denial.
    record('denied', '(malformed request)', 'not a proxy request')
    if (socket.writable) refuse(socket, 400, 'malformed request')
    else socket.destroy()
  })

  const dir = sessionDir(hooks.parentDir)
  const remove = (): void => {
    rmSync(dir, { recursive: true, force: true })
    liveDirs.delete(dir)
  }
  try {
    writeFileSync(join(dir, 'node'), '')
    await new Promise<void>((done, fail) => {
      server.once('error', fail)
      server.listen(join(dir, 'proxy.sock'), () => {
        server.removeListener('error', fail)
        done()
      })
    })
  } catch (error) {
    server.close()
    remove()
    throw error
  }
  // An idle listener must not keep the harness alive.
  server.unref()

  return {
    dir,
    activity: () => [...seen.values()].map((entry) => ({ ...entry })),
    close: () =>
      new Promise((done) => {
        if (closed) return done()
        closed = true
        closing.abort()
        server.close(() => {
          remove()
          done()
        })
        for (const socket of sockets) socket.destroy()
      }),
  }
}

/**
 * Runs as the first process of a sandbox that has its own network namespace: listens on the
 * loopback address there, relays every connection to the proxy's Unix socket, points the usual
 * proxy variables at itself and runs the command, ending with the command's status. A program
 * that ignores the variables finds no other interface, so it gets no network at all.
 */
export const FORWARDER_SCRIPT = `
const net = require('node:net')
const os = require('node:os')
const { spawn } = require('node:child_process')
const [sock, file, ...args] = process.argv.slice(1)
const fail = (error) => {
  process.stderr.write('wanli sandbox: the network forwarder could not start: ' + error.message + '\\n')
  process.exit(125)
}
// The command gets these signals itself; the forwarder leaves when the command does.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => {})
const server = net.createServer({ allowHalfOpen: true }, (client) => {
  const upstream = net.connect({ path: sock, allowHalfOpen: true })
  const drop = () => { client.destroy(); upstream.destroy() }
  client.on('error', drop)
  upstream.on('error', drop)
  client.on('close', drop)
  upstream.on('close', drop)
  client.pipe(upstream)
  upstream.pipe(client)
})
server.on('error', fail)
server.listen(0, '127.0.0.1', () => {
  const proxy = 'http://127.0.0.1:' + server.address().port
  const local = 'localhost,127.0.0.1,::1'
  const env = {
    ...process.env,
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
    http_proxy: proxy, https_proxy: proxy, all_proxy: proxy,
    NO_PROXY: local, no_proxy: local,
    NODE_USE_ENV_PROXY: '1',
  }
  const child = spawn(file, args, { stdio: 'inherit', env })
  child.on('error', fail)
  child.on('exit', (code, signal) => process.exit(code ?? 128 + (os.constants.signals[signal] ?? 0)))
})
`

/** Where the session directory and the runtime appear inside the sandbox. */
export const SANDBOX_NET_DIR = '/tmp/.wanli-net'
export const SANDBOX_NODE = `${SANDBOX_NET_DIR}/node`
export const SANDBOX_SOCKET = `${SANDBOX_NET_DIR}/proxy.sock`

/** The arguments that start `command` under the forwarder, as seen from inside the sandbox. */
export function underForwarder(command: { file: string; args: string[] }): string[] {
  return [SANDBOX_NODE, '-e', FORWARDER_SCRIPT, '--', SANDBOX_SOCKET, command.file, ...command.args]
}

/** One line for the tool result naming every host the command reached or was refused, or nothing. */
export function describeActivity(activity: NetworkActivity[]): string | undefined {
  if (activity.length === 0) return undefined
  const group = (action: NetworkActivity['action']): string | undefined => {
    const entries = activity.filter((entry) => entry.action === action)
    if (entries.length === 0) return undefined
    const shown = entries.map((entry) => {
      const times = entry.count > 1 ? ` x${entry.count}` : ''
      return `${entry.target}${times}${entry.reason !== undefined ? ` (${entry.reason})` : ''}`
    })
    return `${action} ${shown.join(', ')}`
  }
  const parts = (['allowed', 'denied', 'failed'] as const).map(group).filter((part) => part)
  const lines = [`Network (allowlist proxy): ${parts.join('; ')}.`]
  if (activity.some((entry) => entry.action === 'denied')) {
    lines.push(
      'The sandbox only lets commands reach the hosts in `sandbox.allowedDomains`, on ports 80 and 443, and never private or local addresses. Do not work around a denied host; if the access is needed, ask the user to add the domain to `sandbox.allowedDomains` in the user config (~/.wanli/config.yaml).',
    )
  }
  return lines.join('\n')
}
