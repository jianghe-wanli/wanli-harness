import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { ProtocolClient, ProtocolRequestError } from './protocol-client.ts'
import type { HarnessProcess, ProtocolClientOptions } from './protocol-client.ts'

class FakeProcess extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  written: string[] = []
  killed: string[] = []
  stdinEnded = false
  /** When false, a kill is recorded but the process "survives". */
  diesOnKill = true

  constructor() {
    super()
    this.stdin.on('data', (chunk: Buffer) => this.written.push(chunk.toString('utf8')))
    this.stdin.on('end', () => (this.stdinEnded = true))
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killed.push(signal)
    if (this.diesOnKill || signal === 'SIGKILL') setImmediate(() => this.emit('exit', null, signal))
    return true
  }

  sent(): Record<string, unknown>[] {
    return this.written
      .join('')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  say(line: unknown): void {
    this.stdout.write(`${JSON.stringify(line)}\n`)
  }
}

function setup(options: ProtocolClientOptions = {}) {
  const child = new FakeProcess()
  const notifications: [string, unknown][] = []
  const requests: [number, string, unknown][] = []
  const closes: (string | undefined)[] = []
  const client = new ProtocolClient(
    child as unknown as HarnessProcess,
    {
      onNotification: (method, params) => notifications.push([method, params]),
      onRequest: (id, method, params) => requests.push([id, method, params]),
      onClose: (error) => closes.push(error),
    },
    options,
  )
  return { child, client, notifications, requests, closes }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('ProtocolClient', () => {
  it('pairs responses with requests regardless of order', async () => {
    const { child, client } = setup()
    const first = client.request('status/get', {})
    const second = client.request('session/list', { all: true })
    await tick()
    expect(child.sent()).toEqual([
      { id: 1, method: 'status/get', params: {} },
      { id: 2, method: 'session/list', params: { all: true } },
    ])
    child.say({ id: 2, result: 'two' })
    child.say({ id: 1, result: 'one' })
    await expect(first).resolves.toBe('one')
    await expect(second).resolves.toBe('two')
  })

  it('rejects with the code and message of an error response', async () => {
    const { child, client } = setup()
    const pending = client.request('turn/run', { input: 'x' })
    child.say({ id: 1, error: { code: 'busy', message: 'a turn is running' } })
    const error = await pending.catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ProtocolRequestError)
    expect(error).toMatchObject({ code: 'busy', message: 'a turn is running' })
  })

  it('reassembles lines split across chunks, including inside a multi-byte character', async () => {
    const { child, client, notifications } = setup()
    const bytes = Buffer.from(
      `${JSON.stringify({ method: 'turn/event', params: { text: '江河万里' } })}\n${JSON.stringify({ id: 1, result: 1 })}\n`,
    )
    const pending = client.request('status/get', {})
    for (let i = 0; i < bytes.length; i += 5) child.stdout.write(bytes.subarray(i, i + 5))
    await expect(pending).resolves.toBe(1)
    expect(notifications).toEqual([['turn/event', { text: '江河万里' }]])
  })

  it('hands several lines of one chunk over in order, with requests of the server', async () => {
    const { child, client, notifications, requests } = setup()
    child.stdout.write(
      `${JSON.stringify({ method: 'a', params: 1 })}\r\n\n${JSON.stringify({ id: 7, method: 'approval/ask', params: { x: 1 } })}\n${JSON.stringify({ method: 'b' })}\n`,
    )
    await tick()
    expect(notifications).toEqual([
      ['a', 1],
      ['b', undefined],
    ])
    expect(requests).toEqual([[7, 'approval/ask', { x: 1 }]])
    client.respond(7, { decision: 'allow' })
    client.respondError(8, 'unknown_method', 'no')
    await tick()
    expect(child.sent()).toEqual([
      { id: 7, result: { decision: 'allow' } },
      { id: 8, error: { code: 'unknown_method', message: 'no' } },
    ])
  })

  it('times a request out and ignores the late response', async () => {
    vi.useFakeTimers()
    try {
      const { child, client, closes } = setup()
      const pending = client.request('status/get', {}, 1000)
      const caught = pending.catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(1000)
      expect(await caught).toMatchObject({ code: 'timeout' })
      child.say({ id: 1, result: 'late' })
      await vi.advanceTimersByTimeAsync(1)
      expect(closes).toEqual([])
      expect(client.ended).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects everything pending and reports stderr when the process exits by itself', async () => {
    const { child, client, closes } = setup({ redact: (text) => text.replaceAll('s3cret', '***') })
    const pending = client.request('turn/run', { input: 'x' }).catch((error: unknown) => error)
    child.stderr.write('warning: something\nfatal: key s3cret rejected\n')
    await tick()
    child.emit('exit', 3, null)
    expect(await pending).toMatchObject({ code: 'closed' })
    expect(closes).toHaveLength(1)
    expect(closes[0]).toContain('退出码 3')
    expect(closes[0]).toContain('fatal: key *** rejected')
    expect(closes[0]).not.toContain('s3cret')
    expect(client.ended).toBe(true)
    await expect(client.request('status/get', {})).rejects.toMatchObject({ code: 'closed' })
  })

  it('decodes stderr with the given decoder', async () => {
    const { child, closes } = setup({ decode: (bytes) => bytes.toString('utf16le') })
    child.stderr.write(Buffer.from('找不到路径\r\n', 'utf16le'))
    await tick()
    child.emit('exit', 1, null)
    expect(closes[0]).toContain('找不到路径')
  })

  it('reports a process that cannot be started', async () => {
    const { child, client, closes } = setup()
    const pending = client.request('initialize', {}).catch((error: unknown) => error)
    child.emit('error', new Error('spawn wsl.exe ENOENT'))
    expect(await pending).toMatchObject({ code: 'closed' })
    expect(closes[0]).toContain('ENOENT')
  })

  it('close() ends stdin and reports a close without an error', async () => {
    const { child, client, closes } = setup()
    child.stdin.on('end', () => setImmediate(() => child.emit('exit', 0, null)))
    const pending = client.request('turn/run', { input: 'x' }).catch((error: unknown) => error)
    await client.close()
    expect(child.stdinEnded).toBe(true)
    expect(child.killed).toEqual([])
    expect(closes).toEqual([undefined])
    expect(await pending).toMatchObject({ code: 'closed' })
    await client.close()
    expect(closes).toHaveLength(1)
  })

  it('close() escalates to SIGTERM and SIGKILL when the process stays', async () => {
    vi.useFakeTimers()
    try {
      const { child, client, closes } = setup({ closeGraceMs: 500 })
      child.diesOnKill = false
      const closing = client.close()
      await vi.advanceTimersByTimeAsync(500)
      expect(child.killed).toEqual(['SIGTERM'])
      await vi.advanceTimersByTimeAsync(500)
      expect(child.killed).toEqual(['SIGTERM', 'SIGKILL'])
      await vi.advanceTimersByTimeAsync(1)
      await closing
      expect(closes).toEqual([undefined])
    } finally {
      vi.useRealTimers()
    }
  })

  it('ends the connection when stdout carries something that is not a protocol line', async () => {
    const { child, client, closes } = setup()
    const pending = client.request('turn/run', { input: 'x' }).catch((error: unknown) => error)
    child.stdout.write('npm WARN something\n')
    expect(await pending).toMatchObject({ code: 'closed' })
    expect(child.killed).toEqual(['SIGKILL'])
    expect(closes[0]).toContain('不是协议消息')
    expect(client.ended).toBe(true)
  })

  it('ends the connection when a line exceeds the size limit', async () => {
    const { child, closes } = setup({ maxLineBytes: 64 })
    child.stdout.write('x'.repeat(40))
    child.stdout.write('x'.repeat(40))
    await tick()
    await tick()
    expect(child.killed).toEqual(['SIGKILL'])
    expect(closes[0]).toContain('过大')
  })

  it('ignores responses nobody waits for', async () => {
    const { child, client, closes } = setup()
    child.say({ id: 99, result: 1 })
    await tick()
    expect(closes).toEqual([])
    expect(client.ended).toBe(false)
  })
})
