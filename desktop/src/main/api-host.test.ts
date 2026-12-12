import { describe, expect, it, vi } from 'vitest'
import type { DesktopApi, NativeSandboxState, Settings } from '../shared/api.ts'
import { createApiHost } from './api-host.ts'
import type { ApiHostOptions } from './api-host.ts'
import { API_METHODS } from './channels.ts'
import { DesktopError } from './errors.ts'

const ID = '123e4567-e89b-12d3-a456-426614174000'
const SETTINGS: Settings = {
  theme: 'system',
  provider: { api: '', baseUrl: '', model: '' },
  hasApiKey: false,
  savedApiKeys: [],
  permissionMode: 'default',
  wslDistro: 'Ubuntu',
  sandboxEngine: 'wsl2',
}
const NATIVE: NativeSandboxState = { available: true, acknowledged: false, notice: 'the notice' }

const PRICING = {
  file: '/home/me/.wanli/config.yaml',
  pricing: { inputPerMillion: 1, cachedInputPerMillion: 0, outputPerMillion: 2, currency: 'USD' },
}

function setup() {
  const options = {
    launcher: {
      environment: vi.fn(async () => ({
        ok: true as const,
        platform: 'linux' as const,
        detail: 'ok',
      })),
      nativeSandbox: vi.fn(async (_command: string) => NATIVE),
      pricing: vi.fn(async (_settings: unknown, _next?: unknown) => PRICING),
    },
    store: {
      settings: vi.fn(() => SETTINGS),
      update: vi.fn(() => ({ ...SETTINGS, theme: 'dark' as const })),
      setApiKey: vi.fn(),
      projects: vi.fn(() => []),
      addProject: vi.fn((path: string) => ({ id: ID, name: 'cart', path })),
      removeProject: vi.fn(),
    },
    connections: {
      connect: vi.fn(async () => 'connection'),
      request: vi.fn(async () => 'result'),
      answer: vi.fn(),
      answerQuestion: vi.fn(),
      disconnect: vi.fn(async () => {}),
      disconnectProject: vi.fn(async () => {}),
      listSessions: vi.fn(async () => []),
      memory: vi.fn(async () => ({ scopes: [] })),
    },
    pickFolder: vi.fn(async (): Promise<string | undefined> => '/home/me/cart'),
    confirmNativeSandbox: vi.fn(async (_notice: string): Promise<boolean> => true),
    windowControl: vi.fn(),
    settingsChanged: vi.fn(),
    log: vi.fn(),
  }
  return { options, host: createApiHost(options as unknown as ApiHostOptions) }
}

describe('createApiHost', () => {
  it('handles exactly the methods of DesktopApi that cross the process boundary', () => {
    const methods: Record<Exclude<keyof DesktopApi, 'onMessage'>, true> = {
      environment: true,
      getSettings: true,
      setSettings: true,
      setApiKey: true,
      nativeSandbox: true,
      acknowledgeNativeSandbox: true,
      revokeNativeSandbox: true,
      getPricing: true,
      setPricing: true,
      listProjects: true,
      addProject: true,
      removeProject: true,
      listSessions: true,
      memory: true,
      connect: true,
      request: true,
      answer: true,
      answerQuestion: true,
      disconnect: true,
      windowControl: true,
    }
    expect([...API_METHODS].sort()).toEqual(Object.keys(methods).sort())
  })

  it('turns the native sandbox on only when the kernel says the notice is acknowledged', async () => {
    const { options, host } = setup()
    const refused = await host('setSettings', [{ sandboxEngine: 'native' }])
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining('告知') })
    expect(options.store.update).not.toHaveBeenCalled()

    options.launcher.nativeSandbox.mockResolvedValue({
      available: false,
      unavailable: '原生 MXC 沙箱只存在于 Windows 11。',
      acknowledged: false,
      notice: '',
    })
    expect(await host('setSettings', [{ sandboxEngine: 'native' }])).toEqual({
      ok: false,
      message: '原生 MXC 沙箱只存在于 Windows 11。',
    })
    expect(options.store.update).not.toHaveBeenCalled()

    options.launcher.nativeSandbox.mockResolvedValue({ ...NATIVE, acknowledged: true })
    expect((await host('setSettings', [{ sandboxEngine: 'native' }])).ok).toBe(true)
    expect(options.store.update).toHaveBeenCalledWith({ sandboxEngine: 'native' })
    expect(
      options.launcher.nativeSandbox.mock.calls.every(([command]) => command === 'status'),
    ).toBe(true)
  })

  it('records nothing unless the user accepts the notice in the main process window', async () => {
    const { options, host } = setup()
    options.confirmNativeSandbox.mockResolvedValueOnce(false)
    expect(await host('acknowledgeNativeSandbox', [])).toEqual({ ok: true, value: NATIVE })
    expect(options.confirmNativeSandbox).toHaveBeenCalledWith('the notice')
    expect(options.launcher.nativeSandbox).not.toHaveBeenCalledWith('acknowledge')
  })

  it('records and withdraws the acknowledgement through the kernel, never by itself', async () => {
    const { options, host } = setup()
    expect(await host('nativeSandbox', [])).toEqual({ ok: true, value: NATIVE })
    await host('acknowledgeNativeSandbox', [])
    expect(options.confirmNativeSandbox).toHaveBeenCalledTimes(1)
    expect(options.launcher.nativeSandbox).toHaveBeenLastCalledWith('acknowledge')
    // Acknowledging is not choosing: the engine stays what it was.
    expect(options.store.update).not.toHaveBeenCalled()

    await host('revokeNativeSandbox', [])
    expect(options.launcher.nativeSandbox).toHaveBeenLastCalledWith('revoke')
    expect(options.store.update).not.toHaveBeenCalled()

    options.store.settings.mockReturnValue({ ...SETTINGS, sandboxEngine: 'native' })
    await host('revokeNativeSandbox', [])
    expect(options.store.update).toHaveBeenCalledWith({ sandboxEngine: 'wsl2' })
    expect(options.settingsChanged).toHaveBeenCalled()
  })

  it('reads and saves prices with the kernel of the engine in the settings', async () => {
    const { options, host } = setup()
    expect(await host('getPricing', [])).toEqual({ ok: true, value: PRICING })
    expect(options.launcher.pricing).toHaveBeenLastCalledWith({
      wslDistro: 'Ubuntu',
      engine: 'wsl2',
    })

    const next = {
      currency: 'CNY',
      inputPerMillion: 2,
      models: { big: { inputPerMillion: 4, outputPerMillion: 16 } },
    }
    // Saved where they were read, not where the settings point by now.
    expect(await host('setPricing', [next, { engine: 'wsl2', distro: 'Debian' }])).toMatchObject({
      ok: true,
    })
    expect(options.launcher.pricing).toHaveBeenLastCalledWith(
      { wslDistro: 'Debian', engine: 'wsl2' },
      {
        currency: 'CNY',
        inputPerMillion: 2,
        cachedInputPerMillion: 0,
        outputPerMillion: 0,
        models: { big: { inputPerMillion: 4, cachedInputPerMillion: 0, outputPerMillion: 16 } },
      },
    )
  })

  it.each([
    ['no prices', undefined],
    ['a negative price', { currency: 'USD', inputPerMillion: -1 }],
    ['a price that is text', { currency: 'USD', inputPerMillion: '1' }],
    ['a price that is not finite', { currency: 'USD', outputPerMillion: Infinity }],
    ['a price out of range', { currency: 'USD', outputPerMillion: 1e7 }],
    ['an unknown field', { currency: 'USD', apiKey: 'x' }],
    ['no currency', { inputPerMillion: 1 }],
    ['a currency with spaces around it', { currency: ' USD' }],
    ['a currency with a line break', { currency: 'US\nD' }],
    ['an empty model name', { currency: 'USD', models: { '': {} } }],
    ['a model name with a control character', { currency: 'USD', models: { 'a\u0000b': {} } }],
    ['an unknown field of a model', { currency: 'USD', models: { m: { currency: 'EUR' } } }],
    ['models that are a list', { currency: 'USD', models: [{}] }],
  ])('refuses %s from the renderer before the kernel is asked', async (_name, pricing) => {
    const { options, host } = setup()
    expect(await host('setPricing', [pricing, {}])).toMatchObject({ ok: false })
    expect(options.launcher.pricing).not.toHaveBeenCalled()
  })

  it.each([
    'inputPerMillion',
    'cachedInputPerMillion',
    'outputPerMillion',
    'cacheWriteInputPerMillion',
  ])('refuses a negative %s from the renderer, for every model or for one', async (key) => {
    const { options, host } = setup()
    for (const pricing of [
      { currency: 'USD', [key]: -0.5 },
      { currency: 'USD', models: { m: { [key]: -0.5 } } },
    ]) {
      expect(await host('setPricing', [pricing, {}])).toMatchObject({ ok: false })
    }
    expect(options.launcher.pricing).not.toHaveBeenCalled()
  })

  it.each([
    ['no home', undefined],
    ['an unknown engine', { engine: 'docker' }],
    ['a distribution that reads as an option', { engine: 'wsl2', distro: '--user' }],
    ['a distribution that is not text', { distro: 1 }],
  ])('refuses prices for %s', async (_name, home) => {
    const { options, host } = setup()
    expect(await host('setPricing', [{ currency: 'USD' }, home])).toMatchObject({ ok: false })
    expect(options.launcher.pricing).not.toHaveBeenCalled()
  })

  it('checks the environment of the engine the user chose', async () => {
    const { options, host } = setup()
    await host('environment', [])
    expect(options.launcher.environment).toHaveBeenLastCalledWith({
      wslDistro: 'Ubuntu',
      engine: 'wsl2',
    })
    options.store.settings.mockReturnValue({ ...SETTINGS, sandboxEngine: 'native' })
    await host('environment', [])
    expect(options.launcher.environment).toHaveBeenLastCalledWith({
      wslDistro: 'Ubuntu',
      engine: 'native',
    })
  })

  it('routes every method', async () => {
    const { options, host } = setup()
    expect(await host('environment', [])).toEqual({
      ok: true,
      value: { ok: true, platform: 'linux', detail: 'ok' },
    })
    expect(options.launcher.environment).toHaveBeenCalledWith({
      wslDistro: 'Ubuntu',
      engine: 'wsl2',
    })
    expect(await host('getSettings', [])).toEqual({ ok: true, value: SETTINGS })
    expect(await host('setSettings', [{ theme: 'dark' }])).toMatchObject({
      value: { theme: 'dark' },
    })
    expect(options.settingsChanged).toHaveBeenCalledWith(expect.objectContaining({ theme: 'dark' }))
    await host('setApiKey', ['k'])
    expect(options.store.setApiKey).toHaveBeenCalledWith('k', undefined)
    await host('setApiKey', ['k', 'gemini'])
    expect(options.store.setApiKey).toHaveBeenLastCalledWith('k', 'gemini')
    expect(await host('listProjects', [])).toEqual({ ok: true, value: [] })
    expect(await host('addProject', [])).toEqual({
      ok: true,
      value: { id: ID, name: 'cart', path: '/home/me/cart' },
    })
    await host('listSessions', [ID])
    expect(options.connections.listSessions).toHaveBeenCalledWith(ID)
    expect(await host('memory', [ID, 'memory/list', {}])).toEqual({
      ok: true,
      value: { scopes: [] },
    })
    expect(options.connections.memory).toHaveBeenCalledWith(ID, 'memory/list', {})
    expect(await host('connect', [{ projectId: ID }])).toEqual({ ok: true, value: 'connection' })
    await host('request', [ID, 'turn/run', { input: 'x' }])
    expect(options.connections.request).toHaveBeenCalledWith(ID, 'turn/run', { input: 'x' })
    await host('answer', [ID, 3, { decision: 'deny' }])
    expect(options.connections.answer).toHaveBeenCalledWith(ID, 3, { decision: 'deny' })
    await host('answerQuestion', [ID, 4, { answer: 'yes' }])
    expect(options.connections.answerQuestion).toHaveBeenCalledWith(ID, 4, { answer: 'yes' })
    await host('disconnect', [ID])
    expect(options.connections.disconnect).toHaveBeenCalledWith(ID)
    expect(await host('windowControl', ['minimize'])).toEqual({ ok: true, value: undefined })
    expect(options.windowControl).toHaveBeenCalledWith('minimize')
  })

  it('adds no project when the picker is dismissed', async () => {
    const { options, host } = setup()
    options.pickFolder.mockResolvedValueOnce(undefined)
    expect(await host('addProject', [])).toEqual({ ok: true, value: undefined })
    expect(options.store.addProject).not.toHaveBeenCalled()
  })

  it('never takes a project path from the renderer', async () => {
    const { options, host } = setup()
    await host('addProject', ['/etc'])
    expect(options.store.addProject).toHaveBeenCalledWith('/home/me/cart')
  })

  it('ends the connections of a project before removing it', async () => {
    const { options, host } = setup()
    const order: string[] = []
    options.connections.disconnectProject.mockImplementation(
      async () => void order.push('disconnect'),
    )
    options.store.removeProject.mockImplementation(() => void order.push('remove'))
    expect(await host('removeProject', [ID])).toEqual({ ok: true, value: undefined })
    expect(order).toEqual(['disconnect', 'remove'])
    expect(await host('removeProject', [{ id: ID }])).toMatchObject({ ok: false })
    expect(order).toHaveLength(2)
  })

  it('refuses unknown methods, inherited names and malformed arguments', async () => {
    const { options, host } = setup()
    for (const method of [
      'onMessage',
      'constructor',
      'toString',
      '__proto__',
      '',
      7,
      null,
      undefined,
    ]) {
      expect(await host(method, []), String(method)).toMatchObject({ ok: false })
    }
    expect(await host('getSettings', 'x')).toMatchObject({ ok: false })
    expect(await host('getSettings', { length: 0 })).toMatchObject({ ok: false })
    expect(await host('getSettings', [1, 2, 3, 4])).toMatchObject({ ok: false })
    expect(await host('windowControl', ['explode'])).toMatchObject({ ok: false })
    expect(options.windowControl).not.toHaveBeenCalled()
    expect(options.log).not.toHaveBeenCalled()
  })

  it('shows expected errors and hides unexpected ones', async () => {
    const { options, host } = setup()
    options.connections.connect.mockRejectedValueOnce(
      new DesktopError('x', '会话正在被另一个进程写入。'),
    )
    expect(await host('connect', [{}])).toEqual({
      ok: false,
      message: '会话正在被另一个进程写入。',
    })
    options.connections.connect.mockRejectedValueOnce(new TypeError('secret internals'))
    const outcome = await host('connect', [{}])
    expect(outcome).toMatchObject({ ok: false })
    expect(JSON.stringify(outcome)).not.toContain('secret internals')
    expect(options.log).toHaveBeenCalledOnce()
  })
})
