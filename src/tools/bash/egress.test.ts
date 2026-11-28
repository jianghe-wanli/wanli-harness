import { existsSync, readdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  describeActivity,
  hostAllowed,
  isBlockedAddress,
  openEgressSession,
  parseAllowedDomains,
  type AllowList,
  type EgressHooks,
  type EgressSession,
} from './egress.ts'

const PUBLIC = '93.184.216.34'

function allow(...entries: string[]): AllowList {
  const parsed = parseAllowedDomains(entries)
  if (!parsed.ok) throw new Error(parsed.reason)
  return parsed.list
}

const servers: Server[] = []
const sessions: EgressSession[] = []

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close()
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

/** A local web server standing in for the internet; it answers with the request it saw. */
async function origin(): Promise<{ port: number; requests: string[] }> {
  const requests: string[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += String(chunk)))
    request.on('end', () => {
      requests.push(`${request.method} ${request.url} host=${request.headers.host}`)
      response.setHeader('X-Origin', 'yes')
      response.end(`${request.method} ${request.url} ${request.headers.host} ${body}`)
    })
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { port: (server.address() as AddressInfo).port, requests }
}

/** Resolves every name to a public address and connects to the local server instead. */
function toLocal(port: number, dialled: string[] = []): EgressHooks {
  return {
    lookup: () => Promise.resolve([{ address: PUBLIC, family: 4 }]),
    dial: (address, wanted) =>
      new Promise((done, fail) => {
        dialled.push(`${address.address}:${wanted}`)
        const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true })
        socket.once('connect', () => done(socket))
        socket.once('error', fail)
      }),
  }
}

async function open(list: AllowList, hooks: EgressHooks): Promise<EgressSession> {
  const session = await openEgressSession(list, hooks)
  sessions.push(session)
  return session
}

/** Sends raw bytes to the proxy socket and returns everything it answers until it closes or `until` matches. */
function exchange(session: EgressSession, text: string, until?: RegExp): Promise<string> {
  return new Promise((done, fail) => {
    const socket: Socket = connect(join(session.dir, 'proxy.sock'))
    let answer = ''
    socket.on('data', (chunk) => {
      answer += String(chunk)
      if (until?.test(answer) === true) socket.destroy()
    })
    socket.on('close', () => done(answer))
    socket.on('error', fail)
    socket.write(text)
  })
}

const get = (url: string, host: string): string =>
  `GET ${url} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`
const tunnel = (target: string, payload = ''): string =>
  `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n${payload}`

describe('sandbox.allowedDomains entries', () => {
  it('match exact hosts and subdomains of a wildcard, case-insensitively', () => {
    const list = allow('Registry.NPMJS.org', '*.example.com', 'example.org.')
    expect(hostAllowed(list, 'registry.npmjs.org')).toBe(true)
    expect(hostAllowed(list, 'a.b.example.com')).toBe(true)
    expect(hostAllowed(list, 'example.org')).toBe(true)
    expect(hostAllowed(list, 'example.com')).toBe(false)
    expect(hostAllowed(list, 'evilexample.com')).toBe(false)
    expect(hostAllowed(list, 'npmjs.org')).toBe(false)
    expect(hostAllowed(list, 'registry.npmjs.org.evil.test')).toBe(false)
    expect(list.entries).toEqual(['registry.npmjs.org', '*.example.com', 'example.org'])
  })

  it.each([
    'https://example.com',
    'example.com:443',
    'example.com/path',
    '*',
    '*.',
    'a.*.example.com',
    '10.0.0.1',
    '[::1]',
    '127.1',
    '',
    'exa mple.com',
  ])('reject %j instead of guessing', (entry) => {
    expect(parseAllowedDomains(['good.example', entry])).toEqual({
      ok: false,
      reason: expect.stringContaining('sandbox.allowedDomains entry'),
    })
  })

  it('reject a value that is not a list of strings', () => {
    expect(parseAllowedDomains('example.com').ok).toBe(false)
    expect(parseAllowedDomains([1]).ok).toBe(false)
  })
})

describe('address checks', () => {
  it.each([
    '127.0.0.1',
    '127.8.9.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.100.100.200',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fe80::1%eth0',
    'fd00:ec2::254',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    'ff02::1',
    'not-an-address',
  ])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true)
  })

  it.each(['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111'])(
    'lets %s through',
    (address) => {
      expect(isBlockedAddress(address)).toBe(false)
    },
  )
})

describe('the allowlist proxy', () => {
  it('forwards plain HTTP to an allowed host and logs it', async () => {
    const web = await origin()
    const dialled: string[] = []
    const session = await open(allow('ok.example'), toLocal(web.port, dialled))

    const answer = await exchange(
      session,
      'POST http://ok.example/path?q=1 HTTP/1.1\r\nHost: ok.example\r\nProxy-Authorization: secret\r\n' +
        'Content-Length: 4\r\nConnection: close\r\n\r\nbody',
    )

    expect(answer).toMatch(/^HTTP\/1\.1 200 /)
    expect(answer).toMatch(/x-origin: yes/i)
    expect(answer).toContain('POST /path?q=1 ok.example body')
    expect(dialled).toEqual([`${PUBLIC}:80`])
    expect(session.activity()).toEqual([{ action: 'allowed', target: 'ok.example:80', count: 1 }])
  })

  it('sends the host of the URL upstream, whatever the Host header claims', async () => {
    const web = await origin()
    const session = await open(allow('ok.example'), toLocal(web.port))
    await exchange(session, get('http://ok.example/', 'other.example'))
    expect(web.requests).toEqual(['GET / host=ok.example'])
  })

  it('passes the path on as the command wrote it', async () => {
    const web = await origin()
    const session = await open(allow('ok.example'), toLocal(web.port))
    await exchange(session, get('http://ok.example/a/%2e%2e/b/./c?x=%2F#frag', 'ok.example'))
    await exchange(session, get('http://ok.example?q=1', 'ok.example'))
    expect(web.requests).toEqual([
      'GET /a/%2e%2e/b/./c?x=%2F host=ok.example',
      'GET /?q=1 host=ok.example',
    ])
  })

  it('gives up a connection attempt that is still pending when it closes', async () => {
    let aborted = false
    const session = await openEgressSession(allow('ok.example'), {
      lookup: () => Promise.resolve([{ address: PUBLIC, family: 4 }]),
      dial: (_address, _port, signal) =>
        new Promise((_done, fail) => {
          signal.addEventListener('abort', () => {
            aborted = true
            fail(new Error('aborted'))
          })
        }),
    })
    const pending = exchange(session, tunnel('ok.example:443'))
    await new Promise((done) => setTimeout(done, 50))

    await session.close()

    expect(await pending).toBe('')
    expect(aborted).toBe(true)
    expect(session.activity()).toEqual([])
  })

  it('tunnels CONNECT to an allowed host without touching the bytes', async () => {
    const web = await origin()
    const session = await open(allow('*.example'), toLocal(web.port))

    const answer = await exchange(
      session,
      tunnel('api.example:443', 'GET /inside HTTP/1.1\r\nHost: inner\r\nConnection: close\r\n\r\n'),
    )

    expect(answer).toMatch(/^HTTP\/1\.1 200 Connection Established\r\n\r\nHTTP\/1\.1 200 /)
    expect(answer).toContain('GET /inside inner')
    expect(session.activity()).toEqual([{ action: 'allowed', target: 'api.example:443', count: 1 }])
  })

  it('refuses a host that is not on the list, without resolving or connecting', async () => {
    let lookups = 0
    const session = await open(allow('ok.example'), {
      lookup: () => {
        lookups += 1
        return Promise.resolve([{ address: PUBLIC, family: 4 }])
      },
      dial: () => Promise.reject(new Error('must not connect')),
    })

    const first = await exchange(session, tunnel('evil.test:443'))
    await exchange(session, tunnel('EVIL.test.:443'))
    const plain = await exchange(session, get('http://evil.test/', 'ok.example'))

    expect(first).toMatch(/^HTTP\/1\.1 403 /)
    expect(first).toContain('evil.test:443 is denied: not in sandbox.allowedDomains')
    expect(plain).toMatch(/^HTTP\/1\.1 403 /)
    expect(lookups).toBe(0)
    expect(session.activity()).toEqual([
      {
        action: 'denied',
        target: 'evil.test:443',
        reason: 'not in sandbox.allowedDomains',
        count: 2,
      },
      {
        action: 'denied',
        target: 'evil.test:80',
        reason: 'not in sandbox.allowedDomains',
        count: 1,
      },
    ])
  })

  it('refuses ports other than 80 and 443 and IP addresses', async () => {
    const session = await open(allow('ok.example'), {
      lookup: () => Promise.reject(new Error('must not resolve')),
      dial: () => Promise.reject(new Error('must not connect')),
    })

    expect(await exchange(session, tunnel('ok.example:22'))).toMatch(/^HTTP\/1\.1 403 /)
    expect(await exchange(session, get('http://ok.example:8080/', 'ok.example'))).toMatch(/ 403 /)
    expect(await exchange(session, tunnel('127.0.0.1:443'))).toMatch(/^HTTP\/1\.1 403 /)
    expect(await exchange(session, tunnel('[::1]:443'))).toMatch(/^HTTP\/1\.1 403 /)
    expect(await exchange(session, get('http://169.254.169.254/latest/', 'x'))).toMatch(/ 403 /)
    expect(await exchange(session, tunnel('bad host!:443'))).toMatch(/^HTTP\/1\.1 40[03] /)

    const activity = session.activity()
    expect(activity.every((entry) => entry.action === 'denied')).toBe(true)
    expect(activity.map((entry) => entry.target)).toEqual([
      'ok.example:22',
      'ok.example:8080',
      '127.0.0.1:443',
      '::1:443',
      '169.254.169.254:80',
      '(malformed request)',
    ])
  })

  it.each([
    ['loopback', ['127.0.0.1']],
    ['a private address', ['10.0.0.5']],
    ['the metadata address', ['169.254.169.254']],
    ['IPv6 loopback', ['::1']],
    ['a private address behind a public one', [PUBLIC, '192.168.1.10']],
    ['a mapped IPv4 address', ['::ffff:127.0.0.1']],
  ])('refuses an allowed name that resolves to %s', async (_what, addresses) => {
    const web = await origin()
    let dials = 0
    const session = await open(allow('rebind.example'), {
      lookup: () =>
        Promise.resolve(
          addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
        ),
      dial: (address, port, signal) => {
        dials += 1
        return toLocal(web.port).dial!(address, port, signal)
      },
    })

    expect(await exchange(session, tunnel('rebind.example:443'))).toMatch(/^HTTP\/1\.1 403 /)
    expect(await exchange(session, get('http://rebind.example/', 'rebind.example'))).toMatch(
      /^HTTP\/1\.1 403 /,
    )
    expect(dials).toBe(0)
    expect(web.requests).toEqual([])
    expect(session.activity()[0]).toMatchObject({
      action: 'denied',
      reason: expect.stringContaining('resolves to a private or local address'),
    })
  })

  it('connects to the address it checked, so a second DNS answer changes nothing', async () => {
    const web = await origin()
    const answers = [[PUBLIC], ['127.0.0.1']]
    const dialled: string[] = []
    const session = await open(allow('rebind.example'), {
      lookup: () =>
        Promise.resolve((answers.shift() ?? []).map((address) => ({ address, family: 4 }))),
      dial: toLocal(web.port, dialled).dial!,
    })

    expect(await exchange(session, get('http://rebind.example/', 'rebind.example'))).toMatch(
      /^HTTP\/1\.1 200 /,
    )
    expect(dialled).toEqual([`${PUBLIC}:80`])
    expect(await exchange(session, get('http://rebind.example/', 'rebind.example'))).toMatch(
      /^HTTP\/1\.1 403 /,
    )
    expect(dialled).toEqual([`${PUBLIC}:80`])
  })

  it('reports a name that does not resolve and a host that cannot be reached as failed', async () => {
    const session = await open(allow('*.example'), {
      lookup: (host) =>
        host === 'gone.example'
          ? Promise.reject(Object.assign(new Error('nope'), { code: 'ENOTFOUND' }))
          : Promise.resolve([{ address: PUBLIC, family: 4 }]),
      dial: () => Promise.reject(new Error('refused')),
    })

    expect(await exchange(session, tunnel('gone.example:443'))).toMatch(/^HTTP\/1\.1 502 /)
    expect(await exchange(session, tunnel('down.example:443'))).toMatch(/^HTTP\/1\.1 502 /)
    expect(session.activity()).toEqual([
      {
        action: 'failed',
        target: 'gone.example:443',
        reason: 'could not be resolved (ENOTFOUND)',
        count: 1,
      },
      {
        action: 'failed',
        target: 'down.example:443',
        reason: 'connection failed (refused)',
        count: 1,
      },
    ])
  })

  it('answers a request that is not a proxy request with an error', async () => {
    const session = await open(allow('ok.example'), {})
    expect(await exchange(session, 'GET / HTTP/1.1\r\nHost: ok.example\r\n\r\n')).toMatch(
      /^HTTP\/1\.1 400 /,
    )
  })

  it('drops open tunnels and removes its socket when closed', async () => {
    const web = await origin()
    const session = await openEgressSession(allow('ok.example'), toLocal(web.port))
    const pending = exchange(session, tunnel('ok.example:443'), /never/)
    while (session.activity().length === 0) await new Promise((done) => setTimeout(done, 10))

    await session.close()
    await session.close()

    expect(await pending).toMatch(/^HTTP\/1\.1 200 /)
    expect(existsSync(session.dir)).toBe(false)
    expect(readdirSync(dirname(session.dir))).not.toContain('proxy.sock')
  })
})

describe('the network note of a tool result', () => {
  it('lists allowed, denied and failed hosts and says what to do about a denial', () => {
    const note = describeActivity([
      { action: 'allowed', target: 'registry.npmjs.org:443', count: 12 },
      { action: 'allowed', target: 'github.com:443', count: 1 },
      {
        action: 'denied',
        target: 'evil.test:443',
        reason: 'not in sandbox.allowedDomains',
        count: 2,
      },
      { action: 'failed', target: 'gone.example:443', reason: 'could not be resolved', count: 1 },
    ])
    expect(note).toBe(
      'Network (allowlist proxy): allowed registry.npmjs.org:443 x12, github.com:443; ' +
        'denied evil.test:443 x2 (not in sandbox.allowedDomains); ' +
        'failed gone.example:443 (could not be resolved).\n' +
        'The sandbox only lets commands reach the hosts in `sandbox.allowedDomains`, on ports 80 and 443, and never private or local addresses. Do not work around a denied host; if the access is needed, ask the user to add the domain to `sandbox.allowedDomains` in the user config (~/.wanli/config.yaml).',
    )
  })

  it('is absent when the command used no network, and has no advice without a denial', () => {
    expect(describeActivity([])).toBeUndefined()
    expect(describeActivity([{ action: 'allowed', target: 'a.example:443', count: 1 }])).toBe(
      'Network (allowlist proxy): allowed a.example:443.',
    )
  })
})
