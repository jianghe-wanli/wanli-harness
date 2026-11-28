import { BlockList, isIP } from 'node:net'

// The same ranges as the sandbox egress proxy (src/tools/bash/egress.ts). Modules do not import
// each other, so the table is repeated here; address.test.ts pins what it must cover.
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
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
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
  ['2001:db8::', 32],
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

export const ALLOWED_PORTS: readonly number[] = [80, 443]
export const MAX_URL_CHARS = 2000

/** Where a URL that passed the checks that need no network points. */
export interface Target {
  url: URL
  /** Lower-case host as permission rules see it: a name without a trailing dot, or an IP literal (IPv6 in brackets). */
  host: string
  port: number
  /** The address when the host is an IP literal. */
  literal?: { address: string; family: 4 | 6 }
}

/**
 * Checks a URL without touching the network: http or https, port 80 or 443, no credentials,
 * and no IP literal of a blocked range. `URL` has already turned every spelling of an IPv4
 * address (`127.1`, `0x7f.1`, `2130706433`) into dotted form by then.
 */
export function checkUrl(
  raw: string,
): { ok: true; target: Target } | { ok: false; reason: string } {
  const no = (reason: string): { ok: false; reason: string } => ({ ok: false, reason })
  if (raw.length > MAX_URL_CHARS) return no(`the URL is longer than ${MAX_URL_CHARS} characters`)
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return no('it is not an absolute URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return no('only http:// and https:// URLs can be fetched')
  }
  if (url.username !== '' || url.password !== '') {
    return no('URLs with a user name or password are not fetched')
  }
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port)
  if (!ALLOWED_PORTS.includes(port)) {
    return no(`only ports ${ALLOWED_PORTS.join(' and ')} can be fetched, not ${port}`)
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (host === '') return no('the URL has no host')
  url.hostname = host
  url.hash = ''
  const bare = host.replace(/^\[(.*)\]$/, '$1')
  const family = isIP(bare)
  if (family === 0) return { ok: true, target: { url, host, port } }
  if (isBlockedAddress(bare)) {
    return no(
      `${host} is a private, local or reserved address, which fetch never contacts. Do not retry with another spelling of it`,
    )
  }
  return {
    ok: true,
    target: { url, host, port, literal: { address: bare, family: family === 4 ? 4 : 6 } },
  }
}
