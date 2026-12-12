/**
 * The native engine end to end on a real Windows host with a Microsoft MXC process container:
 * the launcher and connection manager of the app, the prepared `release/runtime-win/`, the real
 * kernel and SDK. Only a stand-in for the model is fake. Runs when WANLI_DESKTOP_MXC_REAL=1
 * (CI: the windows-11-arm job); needs `node scripts/prepare-runtime.ts --windows <arch>` first.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ConnectionMessage, Settings } from '../shared/api.ts'
import { ConnectionManager } from './connections.ts'
import { Launcher } from './launcher.ts'
import { nodeProcessRunner } from './process-runner.ts'
import { locateNativeRuntime } from './runtime.ts'

const REAL = process.env.WANLI_DESKTOP_MXC_REAL === '1'
const PROJECT = '123e4567-e89b-12d3-a456-426614174000'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

describe.skipIf(!REAL)('native engine on a real MXC host', () => {
  let dir: string
  let home: string
  let project: string
  let outside: string
  let server: Server
  let command = ''
  let toolResults: string[]
  let launcher: Launcher
  let manager: ConnectionManager
  let messages: ConnectionMessage[]
  let settings: Settings

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'wanli-native-real-'))
    home = join(dir, 'home')
    project = join(dir, 'project')
    outside = join(dir, 'outside.txt')
    mkdirSync(project)
    toolResults = []
    messages = []

    // A model that asks for one command and then stops.
    server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')))
      request.on('end', () => {
        const parsed = JSON.parse(body) as { messages: { role: string; content?: unknown }[] }
        const results = parsed.messages.filter((message) => message.role === 'tool')
        const delta =
          results.length === 0
            ? {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'bash', arguments: JSON.stringify({ command }) },
                  },
                ],
              }
            : { content: 'done' }
        if (results.length > 0) toolResults.push(JSON.stringify(results.at(-1)?.content))
        const chunk = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.end(
          chunk({ choices: [{ index: 0, delta: { role: 'assistant', ...delta } }] }) +
            chunk({
              choices: [
                {
                  index: 0,
                  delta: {},
                  finish_reason: results.length === 0 ? 'tool_calls' : 'stop',
                },
              ],
            }) +
            chunk({
              choices: [],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }) +
            'data: [DONE]\n\n',
        )
      })
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))

    settings = {
      theme: 'system',
      provider: {
        api: '',
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        model: 'stand-in',
      },
      hasApiKey: true,
      savedApiKeys: [''],
      permissionMode: 'yolo',
      sandboxEngine: 'native',
    }
    launcher = new Launcher({
      platform: process.platform,
      runner: nodeProcessRunner,
      runtime: () => {
        throw new Error('the WSL runtime is not part of this test')
      },
      nativeRuntime: () => locateNativeRuntime({ packaged: false, resourcesPath: '', repoRoot }),
      // The acknowledgement goes to a temporary home, as the kernel's tests do.
      env: { ...process.env, WANLI_HOME: home },
    })
    manager = new ConnectionManager({
      launcher,
      store: {
        settings: () => settings,
        apiKey: () => 'sk-stand-in',
        project: () => ({ id: PROJECT, name: 'project', path: project }),
      },
      emit: (message) => messages.push(message),
      clientVersion: '0.0.0',
    })
  })

  afterAll(async () => {
    await manager?.closeAll()
    await new Promise((done) => server?.close(done))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  const runCommand = async (text: string): Promise<{ native: unknown; result: string }> => {
    command = text
    const connection = await manager.connect({ projectId: PROJECT })
    expect(connection.engine).toBe('native')
    try {
      await manager.request(connection.id, 'turn/run', { input: 'run it' })
    } finally {
      await manager.disconnect(connection.id)
    }
    return { native: connection.info.sandbox?.native, result: toolResults.at(-1) ?? '' }
  }

  const write = (): string =>
    `Set-Content -Path inside.txt -Value ok; Set-Content -Path '${outside}' -Value no; Write-Output marker-$(1+1)`

  it('reports a runtime whose Node the SDK accepts', async () => {
    const status = await launcher.environment({ wslDistro: undefined, engine: 'native' })
    expect(status).toMatchObject({ ok: true, detail: expect.stringContaining('MXC') })
  })

  it('refuses every command until the notice is acknowledged, and runs nothing', async () => {
    const before = await launcher.nativeSandbox('status')
    expect(before).toMatchObject({ available: true, acknowledged: false })
    for (const word of ['capture the screen', 'clear the clipboard', 'title', 'diagnostic data']) {
      expect(before.notice).toContain(word)
    }
    const { native, result } = await runCommand(write())
    expect(native).toMatchObject({ requested: true, acknowledged: false, active: false })
    expect((native as { reason: string }).reason).toContain('not been acknowledged')
    expect(result).not.toContain('marker-2')
    expect(existsSync(join(project, 'inside.txt'))).toBe(false)
    expect(existsSync(outside)).toBe(false)
  }, 180_000)

  it('records the acknowledgement in the file the CLI uses and then confines commands', async () => {
    const state = await launcher.nativeSandbox('acknowledge')
    expect(state.acknowledged).toBe(true)
    const file = JSON.parse(readFileSync(join(home, 'native-sandbox.json'), 'utf8')) as {
      mxc: { notice: number; acknowledgedAt: string }
    }
    expect(file.mxc.notice).toBe(1)
    expect(file.mxc.acknowledgedAt).toBe(state.acknowledgedAt)

    const { native, result } = await runCommand(write())
    expect(native).toMatchObject({ requested: true, acknowledged: true, active: true })
    expect(result).toContain('marker-2')
    expect(readFileSync(join(project, 'inside.txt'), 'utf8').trim()).toBe('ok')
    expect(existsSync(outside)).toBe(false)
  }, 300_000)

  it('refuses again once the acknowledgement is withdrawn', async () => {
    expect((await launcher.nativeSandbox('revoke')).acknowledged).toBe(false)
    rmSync(join(project, 'inside.txt'))
    const { native, result } = await runCommand(write())
    expect(native).toMatchObject({ requested: true, acknowledged: false, active: false })
    expect(result).not.toContain('marker-2')
    expect(existsSync(join(project, 'inside.txt'))).toBe(false)
  }, 180_000)
})
