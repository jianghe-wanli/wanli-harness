import { readdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { SandboxConfig } from '../../core/config.ts'
import { createBubblewrapBackend } from './backend.ts'
import type { EgressHooks } from './egress.ts'
import { createBashTool, sandboxStatus, type BashToolOptions } from './index.ts'
import { networkMode } from './network.ts'
import { buildBwrapArgs } from './sandbox.ts'
import { baseOptions, hasStopped, removeTempDirs, run, tempDir, ticker } from './testing.ts'

const servers: Server[] = []

afterAll(() => {
  removeTempDirs()
  for (const server of servers) {
    server.closeAllConnections()
    server.close()
  }
})

function allowlist(...allowedDomains: string[]): SandboxConfig {
  return {
    mode: 'workspace-write',
    network: false,
    writableRoots: [],
    readableRoots: [],
    allowedDomains,
  }
}

const status = await sandboxStatus(baseOptions(tempDir(), { sandbox: allowlist() }))
// The Seatbelt backend of macOS has its own tests, in seatbelt.test.ts.
const probe = { ...status, active: status.active && status.backend === 'bubblewrap' }
removeTempDirs()

/** A web server on the host's loopback address: the "internet" of these tests, and what a direct connection must not reach. */
async function origin(): Promise<{ port: number; hits: string[] }> {
  const hits: string[] = []
  const server = createServer((request, response) => {
    hits.push(`${request.method} ${request.headers.host}${request.url}`)
    response.end(`hello from ${request.headers.host}\n`)
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { port: (server.address() as AddressInfo).port, hits }
}

/** Every name resolves to a public address; the connection goes to the local server instead. */
function toLocal(port: number): EgressHooks {
  return {
    lookup: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    dial: () =>
      new Promise((done, fail) => {
        const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true })
        socket.once('connect', () => done(socket))
        socket.once('error', fail)
      }),
  }
}

function options(root: string, extra: Partial<BashToolOptions>): BashToolOptions {
  return baseOptions(root, extra)
}

function sessionDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('wanli-net-'))
}

const FETCH = (url: string): string =>
  `node -e 'fetch(process.argv[1]).then(async (r) => console.log(r.status, (await r.text()).trim()), (e) => { console.log("fetch failed:", e.cause?.code ?? e.message); process.exit(7) })' '${url}'`

describe('networkMode', () => {
  it('is the allowlist only without the full network and with a list', () => {
    expect(networkMode(allowlist())).toBe('off')
    expect(networkMode(allowlist('example.com'))).toBe('allowlist')
    expect(networkMode({ ...allowlist('example.com'), network: true })).toBe('full')
  })
})

describe('the sandbox arguments in allowlist mode', () => {
  const root = tempDir()
  const layout = {
    sandbox: allowlist('ok.example'),
    projectRoot: root,
    home: tempDir('wanli-home-'),
  }
  const interopDir = join(tempDir(), 'WSL')
  const wsl = { interopDir, windowsExecutables: [], drives: ['/mnt/c'] }
  const mount = { dir: tempDir(), node: process.execPath }

  it('only add the proxy directory and the runtime, on a WSL host too', () => {
    const plain = buildBwrapArgs(layout, root, wsl)
    const proxied = buildBwrapArgs(layout, root, wsl, mount)
    if (!plain.ok || !proxied.ok) throw new Error('arguments were refused')

    const added = [
      '--ro-bind',
      mount.dir,
      '/tmp/.wanli-net',
      '--ro-bind',
      mount.node,
      '/tmp/.wanli-net/node',
    ]
    const at = proxied.args.indexOf(mount.dir) - 1
    expect(proxied.args.slice(at, at + added.length)).toEqual(added)
    expect(proxied.args.toSpliced(at, added.length)).toEqual(plain.args)
    expect(proxied.args).toContain('--unshare-net')
  })

  it('are refused together with the full network', () => {
    const full = { ...layout, sandbox: { ...layout.sandbox, network: true } }
    expect(buildBwrapArgs(full, root, undefined, mount).ok).toBe(false)
  })
})

describe.runIf(probe.active)('the sandbox in allowlist mode', () => {
  it('passes its startup probe and says nothing about the network being unavailable', async () => {
    const status = await sandboxStatus(baseOptions(tempDir(), { sandbox: allowlist('ok.example') }))
    expect(status).toEqual({ active: true, backend: 'bubblewrap' })
  })

  it('lets a command reach an allowed host through the proxy and reports it', async () => {
    const web = await origin()
    const root = tempDir()
    const tool = createBashTool(
      options(root, { sandbox: allowlist('ok.example'), egress: toLocal(web.port) }),
    )

    const result = await run(tool, root, { command: FETCH('http://ok.example/page') })

    expect(result.isError).toBeFalsy()
    expect(result.content).toContain('200 hello from ok.example')
    expect(result.content).toContain('Network (allowlist proxy): allowed ok.example:80.')
    expect(result.content).not.toContain('ask the user')
    expect(web.hits).toEqual(['GET ok.example/page'])
  })

  it('works with curl, which reads the proxy variables on its own', async () => {
    const web = await origin()
    const root = tempDir()
    const tool = createBashTool(
      options(root, { sandbox: allowlist('*.example'), egress: toLocal(web.port) }),
    )

    const result = await run(tool, root, {
      command:
        'command -v curl >/dev/null || { echo no-curl; exit 0; }; curl -sS http://a.ok.example/x',
    })

    if (result.content.includes('no-curl')) return
    expect(result.content).toContain('hello from a.ok.example')
    expect(result.content).toContain('allowed a.ok.example:80')
  })

  it('refuses a host that is not on the list and tells the model what to do', async () => {
    const web = await origin()
    const root = tempDir()
    const tool = createBashTool(
      options(root, { sandbox: allowlist('ok.example'), egress: toLocal(web.port) }),
    )

    const result = await run(tool, root, {
      command: `${FETCH('http://evil.test/')}; ${FETCH('https://evil.test/')}; true`,
    })

    expect(result.content).toContain('fetch failed')
    expect(result.content).toMatch(/denied evil\.test:80 \(not in sandbox\.allowedDomains\)/)
    expect(result.content).toMatch(/evil\.test:443 \(not in sandbox\.allowedDomains\)/)
    expect(result.content).toContain(
      'ask the user to add the domain to `sandbox.allowedDomains` in the user config',
    )
    expect(web.hits).toEqual([])
  })

  it('gives a program that ignores the proxy variables no network at all', async () => {
    const web = await origin()
    const root = tempDir()
    const tool = createBashTool(
      options(root, { sandbox: allowlist('ok.example'), egress: toLocal(web.port) }),
    )

    const result = await run(tool, root, {
      command: [
        `(exec 3<>/dev/tcp/127.0.0.1/${web.port}) 2>/dev/null && echo direct-open || echo direct-blocked`,
        '(exec 3<>/dev/tcp/93.184.216.34/80) 2>/dev/null && echo public-open || echo public-blocked',
        `env -u HTTP_PROXY -u http_proxy -u NODE_USE_ENV_PROXY ${FETCH('http://ok.example/')}`,
        'grep -c : /proc/net/dev',
        'true',
      ].join('; '),
    })

    expect(result.content).toContain('direct-blocked')
    expect(result.content).toContain('public-blocked')
    expect(result.content).toContain('fetch failed:')
    expect(result.content).toMatch(/^1$/m)
    expect(result.content).not.toContain('Network (allowlist proxy)')
    expect(web.hits).toEqual([])
  })

  it('keeps the proxy socket and the forwarder runtime read-only for the command', async () => {
    const root = tempDir()
    const tool = createBashTool(options(root, { sandbox: allowlist('ok.example') }))

    const result = await run(tool, root, {
      command:
        'rm /tmp/.wanli-net/proxy.sock 2>&1; echo x > /tmp/.wanli-net/node 2>&1; touch /tmp/.wanli-net/new 2>&1; test -S /tmp/.wanli-net/proxy.sock && echo socket-still-there',
    })

    expect(result.content).toContain('socket-still-there')
    expect(result.content).toMatch(/Read-only file system/)
  })

  it('keeps the exit status, the output and the working directory of the command', async () => {
    const root = tempDir()
    writeFileSync(join(root, 'marker.txt'), 'here\n')
    const tool = createBashTool(options(root, { sandbox: allowlist('ok.example') }))

    const result = await run(tool, root, { command: 'cat marker.txt; echo err >&2; exit 3' })

    expect(result.isError).toBe(true)
    expect(result.content).toContain('here')
    expect(result.content).toContain('err')
    expect(result.content).toContain('Exit code: 3')
  })

  it('ends the proxy with the command, also when it times out, and leaves nothing behind', async () => {
    const web = await origin()
    const root = tempDir()
    const ticks = join(root, 'ticks')
    const before = sessionDirs()
    const tool = createBashTool(
      options(root, { sandbox: allowlist('ok.example'), egress: toLocal(web.port) }),
    )

    const done = await run(tool, root, { command: FETCH('http://ok.example/') })
    expect(done.content).toContain('200 hello')
    const timedOut = await run(tool, root, {
      command: `${ticker(ticks)} ${FETCH('http://ok.example/')}; sleep 30`,
      timeout_ms: 1500,
    })

    expect(timedOut.isError).toBe(true)
    expect(timedOut.content).toContain('allowed ok.example:80')
    expect(await hasStopped(ticks)).toBe(true)
    expect(sessionDirs()).toEqual(before)
  })

  it('leaves the command without network, and says why, when the list cannot be read', async () => {
    const root = tempDir()
    const sandbox = allowlist('ok.example', 'https://bad.example/x')
    const tool = createBashTool(options(root, { sandbox }))

    const result = await run(tool, root, {
      command: 'echo "proxy=${HTTP_PROXY:-none}"; grep -c : /proc/net/dev',
    })
    const status = await sandboxStatus(options(root, { sandbox }))

    expect(result.content).toContain('proxy=none')
    expect(result.content).toMatch(/^1$/m)
    expect(result.content).toContain('This command had no network')
    expect(result.content).toContain('sandbox.allowedDomains entry "https://bad.example/x"')
    expect(status.active).toBe(true)
    expect(status.networkUnavailable).toContain('https://bad.example/x')
  })

  it('leaves the command without network when the proxy cannot start', async () => {
    const root = tempDir()
    const backend = createBubblewrapBackend({ egress: { parentDir: join(root, 'missing') } })
    const request = {
      layout: {
        sandbox: allowlist('ok.example'),
        projectRoot: root,
        home: tempDir('wanli-home-'),
      },
      env: { PATH: process.env.PATH ?? '' },
    }
    const launch = await backend.wrap(request, root, {
      file: 'bash',
      args: ['-c', 'true'],
      env: {},
    })

    expect(launch.ok).toBe(true)
    if (!launch.ok) return
    expect(launch.network).toBeUndefined()
    expect(launch.networkOff).toContain('the proxy could not start')
    expect(launch.args).toContain('--unshare-net')
    expect(launch.args.join(' ')).not.toContain('.wanli-net')
  })

  it('has no proxy and no note without a list', async () => {
    const root = tempDir()
    const tool = createBashTool(options(root, { sandbox: allowlist() }))
    const result = await run(tool, root, { command: 'echo "proxy=${HTTP_PROXY:-none}"' })
    expect(result.content).toContain('proxy=none')
    expect(result.content).not.toContain('Network')
    expect(tool.spec.description).toContain('there is no network access')
  })

  it('tells the model which hosts it can reach', () => {
    const tool = createBashTool(
      options(tempDir(), { sandbox: allowlist('ok.example', '*.x.test') }),
    )
    expect(tool.spec.description).toContain('only reaches these hosts: ok.example, *.x.test')
  })
})
