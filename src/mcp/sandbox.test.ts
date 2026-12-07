import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { defaultMcpSandbox, type McpSandboxConfig, type McpServerConfig } from '../core/config.ts'
import type { Tool, ToolContext } from '../core/types.ts'
import {
  connectMcp,
  type McpHub,
  type McpOptions,
  type ServerLaunch,
  type ServerStart,
} from './index.ts'

const SERVER = fileURLToPath(new URL('./testing.ts', import.meta.url))

let dir: string
let hubs: McpHub[]

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-mcp-sb-')))
  hubs = []
})

afterEach(async () => {
  await Promise.all(hubs.map((hub) => hub.close()))
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const tools = (...names: string[]): unknown[][] => [
  names.map((name) => ({ name, description: `Does ${name}.`, inputSchema: { type: 'object' } })),
]

function server(
  scenario: Record<string, unknown> = {},
  sandbox?: Partial<McpSandboxConfig>,
): McpServerConfig {
  return {
    command: process.execPath,
    args: [SERVER, JSON.stringify({ startsFile: join(dir, 'starts'), ...scenario })],
    env: {},
    headers: {},
    enabled: true,
    timeoutMs: 15_000,
    ...(sandbox !== undefined ? { sandbox: { ...defaultMcpSandbox(), ...sandbox } } : {}),
  }
}

async function connect(
  servers: Record<string, McpServerConfig>,
  options: Partial<McpOptions> = {},
): Promise<McpHub> {
  const hub = await connectMcp({
    config: { servers },
    env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', WANLI_KEY: 'secret' },
    hiddenEnv: ['WANLI_KEY'],
    cwd: dir,
    client: { name: 'wanli-test', version: '9.9.9' },
    reconnectDelayMs: 1,
    ...options,
  })
  hubs.push(hub)
  return hub
}

function call(hub: McpHub, name: string, args: unknown = {}) {
  const found = hub.tools.find((candidate) => candidate.spec.name === name) as Tool
  const context: ToolContext = { cwd: dir, sessionId: 'test', signal: new AbortController().signal }
  return found.execute(found.parse(args), context)
}

const starts = (): number =>
  existsSync(join(dir, 'starts'))
    ? readFileSync(join(dir, 'starts'), 'utf8').split('\n').filter(Boolean).length
    : 0

/** A sandbox that confines nothing but records what it was asked: the server runs under a marker. */
function fakeSandbox(): {
  launch: (start: ServerStart) => Promise<ServerLaunch>
  asked: ServerStart[]
  released: number
} {
  const fake = {
    asked: [] as ServerStart[],
    released: 0,
    launch: (start: ServerStart): Promise<ServerLaunch> => {
      fake.asked.push(start)
      return Promise.resolve({
        ok: true,
        command: {
          file: start.command,
          args: start.args,
          env: { ...start.env, INSIDE: 'the fake sandbox' },
          cwd: start.cwd,
        },
        release: () => {
          fake.released += 1
          return Promise.resolve()
        },
      })
    },
  }
  return fake
}

describe('a stdio server and the sandbox', () => {
  it('is started through the sandbox with the closed defaults when the config says nothing', async () => {
    const sandbox = fakeSandbox()
    const hub = await connect(
      { files: server({ pages: tools('env') }) },
      { launch: sandbox.launch },
    )

    expect(hub.status()).toEqual([
      { name: 'files', state: 'connected', tools: ['mcp__files__env'], sandbox: 'sandboxed' },
    ])
    expect((await call(hub, 'mcp__files__env', { name: 'INSIDE' })).content).toBe(
      'the fake sandbox',
    )
    expect(sandbox.asked).toHaveLength(1)
    expect(sandbox.asked[0]).toMatchObject({
      name: 'files',
      command: process.execPath,
      cwd: dir,
      sandbox: {
        enabled: true,
        projectWritable: false,
        network: false,
        allowedDomains: [],
        writableRoots: [],
        readableRoots: [],
      },
    })
    expect(sandbox.asked[0]?.env.WANLI_KEY).toBeUndefined()
  })

  it('hands the settings of the server to the sandbox', async () => {
    const sandbox = fakeSandbox()
    const settings = { network: false, allowedDomains: ['ok.example'], writableRoots: [dir] }
    await connect({ files: server({}, settings) }, { launch: sandbox.launch })

    expect(sandbox.asked[0]?.sandbox).toMatchObject(settings)
  })

  it('is not started when the sandbox cannot be applied, and says how to trust it', async () => {
    const hub = await connect(
      { files: server() },
      { launch: () => Promise.resolve({ ok: false, reason: 'bubblewrap is not installed' }) },
    )

    expect(starts()).toBe(0)
    expect(hub.tools).toEqual([])
    const [status] = hub.status()
    expect(status).toMatchObject({ name: 'files', state: 'failed', sandbox: 'sandboxed' })
    expect(status?.error).toContain('the sandbox cannot be applied (bubblewrap is not installed)')
    expect(status?.error).toContain('mcp.servers.files.sandbox.enabled')
  })

  it('is not started when the sandbox fails while it is asked', async () => {
    const hub = await connect(
      { files: server() },
      { launch: () => Promise.reject(new Error('boom')) },
    )

    expect(starts()).toBe(0)
    expect(hub.status()[0]).toMatchObject({ state: 'failed', sandbox: 'sandboxed' })
    expect(hub.status()[0]?.error).toContain('boom')
  })

  it('is not started in a session that has no sandbox to offer', async () => {
    const hub = await connect({ files: server(), explicit: server({}, { enabled: true }) })

    expect(starts()).toBe(0)
    for (const status of hub.status()) {
      expect(status).toMatchObject({ state: 'failed', sandbox: 'sandboxed' })
      expect(status.error).toContain('this session has no sandbox to start it in')
    }
  })

  it('runs unconfined, without asking the sandbox, only when it is marked as trusted', async () => {
    const sandbox = fakeSandbox()
    const hub = await connect(
      {
        trusted: server({ pages: tools('env') }, { enabled: false }),
        confined: server({ pages: tools('env') }),
      },
      { launch: sandbox.launch },
    )

    expect(hub.status()).toEqual([
      { name: 'trusted', state: 'connected', tools: ['mcp__trusted__env'], sandbox: 'unconfined' },
      {
        name: 'confined',
        state: 'connected',
        tools: ['mcp__confined__env'],
        sandbox: 'sandboxed',
      },
    ])
    expect(sandbox.asked.map((start) => start.name)).toEqual(['confined'])
    expect((await call(hub, 'mcp__trusted__env', { name: 'INSIDE' })).content).toBe('(unset)')
  })

  it('does not say how an HTTP server is confined', async () => {
    const hub = await connect({
      remote: {
        url: 'http://127.0.0.1:9/mcp',
        args: [],
        env: {},
        headers: {},
        enabled: false,
        timeoutMs: 1000,
      },
    })
    expect(hub.status()).toEqual([{ name: 'remote', state: 'disabled', tools: [] }])
  })
})

describe('reconnecting a sandboxed server', () => {
  it('starts it through the sandbox again, and gives back what the sandbox set up each time', async () => {
    const sandbox = fakeSandbox()
    const hub = await connect(
      { s: server({ pages: tools('crash', 'env') }) },
      { launch: sandbox.launch },
    )

    expect((await call(hub, 'mcp__s__crash')).isError).toBe(true)
    await expect.poll(() => sandbox.released).toBe(1)
    const again = await call(hub, 'mcp__s__env', { name: 'INSIDE' })

    expect(again.content).toBe('the fake sandbox')
    expect(sandbox.asked).toHaveLength(2)
    expect(starts()).toBe(2)
    await hub.close()
    expect(sandbox.released).toBe(2)
  })

  it('keeps the server down, with its tools, while the sandbox refuses, and brings it back once it does not', async () => {
    const sandbox = fakeSandbox()
    let broken = false
    const hub = await connect(
      { s: server({ pages: tools('crash', 'echo') }) },
      {
        launch: (start) =>
          broken
            ? Promise.resolve({ ok: false, reason: 'namespaces are off' })
            : sandbox.launch(start),
      },
    )
    await call(hub, 'mcp__s__crash')
    broken = true

    const refused = await call(hub, 'mcp__s__echo', { text: 'x' })
    expect(refused.isError).toBe(true)
    expect(refused.content).toContain('namespaces are off')
    expect(starts()).toBe(1)
    expect(hub.status()[0]).toMatchObject({
      state: 'failed',
      tools: ['mcp__s__crash', 'mcp__s__echo'],
    })

    broken = false
    await hub.reconnect('s')
    expect((await call(hub, 'mcp__s__echo', { text: 'x' })).content).toBe('{"text":"x"}')
    expect(starts()).toBe(2)
  })

  it('starts nothing when it was given up while the sandbox was still being set up', async () => {
    const sandbox = fakeSandbox()
    let proceed: () => void = () => undefined
    const gate = new Promise<void>((done) => (proceed = done))
    const hub = await connect(
      { s: { ...server(), timeoutMs: 100 } },
      {
        launch: async (start) => {
          await gate
          return sandbox.launch(start)
        },
      },
    )
    expect(hub.status()[0]?.state).toBe('failed')

    proceed()
    await expect.poll(() => sandbox.released).toBe(1)
    expect(starts()).toBe(0)
  })
})

describe('a server the sandbox starts itself', () => {
  it('is spoken to over the streams it is given and killed on close', async () => {
    let kills = 0
    const hub = await connect(
      { s: server({ pages: tools('echo'), ignoreStdinEnd: true }) },
      {
        launch: (start) => {
          const child = spawn(start.command, start.args, {
            cwd: start.cwd,
            env: start.env,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
          return Promise.resolve({
            ok: true,
            process: {
              stdin: child.stdin,
              stdout: child.stdout,
              stderr: child.stderr,
              exited: new Promise<string>((done) =>
                child.on('exit', (code) => done(`the container ended with ${String(code)}`)),
              ),
              kill: () => {
                kills += 1
                child.kill('SIGKILL')
              },
            },
          })
        },
        killGraceMs: 50,
      },
    )

    expect((await call(hub, 'mcp__s__echo', { text: 'hi' })).content).toBe('{"text":"hi"}')
    await hub.close()
    expect(kills).toBeGreaterThan(0)
  })

  it('is reported as failed with how the container ended, and started again by the next call', async () => {
    let launches = 0
    const hub = await connect(
      { s: server({ pages: tools('crash', 'echo') }) },
      {
        launch: (start) => {
          launches += 1
          const child = spawn(start.command, start.args, {
            cwd: start.cwd,
            env: start.env,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
          return Promise.resolve({
            ok: true,
            process: {
              stdin: child.stdin,
              stdout: child.stdout,
              stderr: child.stderr,
              exited: new Promise<string>((done) =>
                child.on('exit', (code) => done(`the container ended with ${String(code)}`)),
              ),
              kill: () => void child.kill('SIGKILL'),
            },
          })
        },
      },
    )

    await call(hub, 'mcp__s__crash')
    await expect.poll(() => hub.status()[0]?.error).toContain('the container ended with 3')
    expect((await call(hub, 'mcp__s__echo', { text: 'x' })).content).toBe('{"text":"x"}')
    expect(launches).toBe(2)
  })
})

describe('a server without network that did not start or did not last', () => {
  const HINT =
    /^This server runs without network\. If it needs the network \(npx -y downloads packages, for example\), set mcp\.servers\.files\.sandbox\.network: true or mcp\.servers\.files\.sandbox\.allowedDomains: \[registry\.npmjs\.org\] in the user config\.$/
  const error = (hub: McpHub): string => hub.status()[0]?.error ?? ''
  const hint = (hub: McpHub): string | undefined => hub.status()[0]?.hint

  it('says how to give it the network when it exits while it is started', async () => {
    const hub = await connect(
      { files: server({ initialize: 'exit' }) },
      { launch: fakeSandbox().launch },
    )

    expect(hub.status()[0]?.state).toBe('failed')
    expect(hint(hub)).toMatch(HINT)
  })

  it('says so when it goes soon after it connected', async () => {
    const hub = await connect(
      { files: server({ pages: tools('crash'), failStarts: [2, 3] }) },
      { launch: fakeSandbox().launch },
    )

    await call(hub, 'mcp__files__crash')

    expect(hub.status()[0]?.state).toBe('failed')
    expect(hint(hub)).toMatch(HINT)
  })

  it('does not say so when the server has the network or a list of hosts', async () => {
    for (const sandbox of [{ network: true }, { allowedDomains: ['registry.npmjs.org'] }]) {
      const hub = await connect(
        { files: server({ initialize: 'exit' }, sandbox) },
        { launch: fakeSandbox().launch },
      )
      expect(hub.status()[0]?.state).toBe('failed')
      expect(hint(hub)).toBeUndefined()
    }
  })

  it('does not say so when the sandbox refused it, or when it runs unconfined', async () => {
    const refused = await connect(
      { files: server() },
      { launch: () => Promise.resolve({ ok: false, reason: 'bubblewrap is not installed' }) },
    )
    const trusted = await connect({ files: server({ initialize: 'exit' }, { enabled: false }) })

    expect(error(refused)).toMatch(/sandbox cannot be applied/)
    expect(hint(refused)).toBeUndefined()
    expect(trusted.status()[0]?.state).toBe('failed')
    expect(hint(trusted)).toBeUndefined()
  })
})
