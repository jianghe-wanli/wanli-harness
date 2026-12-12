import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DesktopError } from './errors.ts'
import { SettingsStore } from './settings-store.ts'
import type { Cipher } from './settings-store.ts'

const SECRET = 'sk-test-0123456789'

function fakeCipher(available = true): Cipher {
  return {
    available: () => available,
    encrypt: (text) => Buffer.from(`enc:${[...text].reverse().join('')}`),
    decrypt: (data) => {
      const text = data.toString()
      if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
      return [...text.slice(4)].reverse().join('')
    },
  }
}

describe('SettingsStore', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wanli-settings-'))
    file = join(dir, 'nested', 'settings.json')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const open = (cipher = fakeCipher(), platform: NodeJS.Platform = 'linux') =>
    new SettingsStore({ file, cipher, platform })

  it('starts with defaults and no key', () => {
    expect(open().settings()).toEqual({
      theme: 'system',
      provider: { api: '', baseUrl: '', model: '' },
      hasApiKey: false,
      savedApiKeys: [],
      permissionMode: 'default',
      sandboxEngine: 'wsl2',
    })
  })

  it('persists a patch and reads it back in a new instance', () => {
    const updated = open().update({
      theme: 'dark',
      provider: { api: 'anthropic', baseUrl: ' https://api.example.com/v1 ', model: 'm-1' },
      permissionMode: 'accept-edits',
      wslDistro: 'Ubuntu-22.04',
    })
    expect(updated).toEqual({
      theme: 'dark',
      provider: { api: 'anthropic', baseUrl: 'https://api.example.com/v1', model: 'm-1' },
      hasApiKey: false,
      savedApiKeys: [],
      permissionMode: 'accept-edits',
      wslDistro: 'Ubuntu-22.04',
      sandboxEngine: 'wsl2',
    })
    expect(open().settings()).toEqual(updated)
    expect(open().update({ wslDistro: undefined }).wslDistro).toBeUndefined()
  })

  it('keeps WSL 2 until the native engine is chosen, and only on Windows', () => {
    const windows = (): SettingsStore => open(fakeCipher(), 'win32')
    expect(windows().settings().sandboxEngine).toBe('wsl2')
    expect(windows().update({ sandboxEngine: 'native' }).sandboxEngine).toBe('native')
    expect(windows().update({ theme: 'dark' }).sandboxEngine).toBe('native')
    // The same file read on Linux turns nothing on, and Linux cannot choose it.
    expect(open().settings().sandboxEngine).toBe('wsl2')
    expect(() => open().update({ sandboxEngine: 'native' })).toThrow(DesktopError)
    expect(windows().update({ sandboxEngine: 'wsl2' }).sandboxEngine).toBe('wsl2')
    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('sandboxEngine')
    expect(() => windows().update({ sandboxEngine: 'mxc' })).toThrow(DesktopError)
  })

  it('refuses invalid patches and keeps the stored settings', () => {
    const store = open()
    const bad: unknown[] = [
      null,
      'x',
      { theme: 'pink' },
      { permissionMode: 'root' },
      { provider: { api: '', baseUrl: 'ftp://x', model: 'm' } },
      { provider: { api: '', baseUrl: 'https://user:pw@x', model: 'm' } },
      { provider: { api: '', baseUrl: 'https://x', model: '--mode' } },
      { provider: { api: '', baseUrl: 'https://x' } },
      { provider: { baseUrl: 'https://x', model: 'm' } },
      { provider: { api: 'claude', baseUrl: 'https://x', model: 'm' } },
      { provider: { api: '--mode', baseUrl: 'https://x', model: 'm' } },
      { wslDistro: '-d evil' },
      { hasApiKey: true },
      { apiKey: 'x' },
    ]
    for (const patch of bad) expect(() => store.update(patch), JSON.stringify(patch)).toThrow()
    expect(store.settings().theme).toBe('system')
  })

  it('stores the key encrypted and never in the clear or in settings()', () => {
    const store = open()
    store.setApiKey(SECRET)
    expect(store.settings().hasApiKey).toBe(true)
    expect(JSON.stringify(store.settings())).not.toContain(SECRET)
    const onDisk = readFileSync(file, 'utf8')
    expect(onDisk).not.toContain(SECRET)
    expect(Buffer.from(JSON.parse(onDisk).apiKeys.config as string, 'base64').toString()).toMatch(
      /^enc:/,
    )
    expect(open().apiKey()).toBe(SECRET)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('removes the key with an empty string', () => {
    const store = open()
    store.setApiKey(SECRET)
    store.setApiKey('')
    expect(store.settings().hasApiKey).toBe(false)
    expect(store.apiKey()).toBeUndefined()
    expect(readFileSync(file, 'utf8')).not.toContain('apiKey')
  })

  it('keeps one key per API choice and hands out only the key of the chosen one', () => {
    const choose = (store: SettingsStore, api: string): void => {
      store.update({ provider: { api, baseUrl: '', model: '' } })
    }
    const store = open()
    store.setApiKey('key-for-config')
    store.setApiKey('key-for-anthropic', 'anthropic')
    expect(store.settings()).toMatchObject({ hasApiKey: true, savedApiKeys: ['', 'anthropic'] })
    expect(store.apiKey()).toBe('key-for-config')

    choose(store, 'anthropic')
    expect(open().apiKey()).toBe('key-for-anthropic')
    // No key for this choice: another one's key is never used in its place.
    choose(store, 'gemini')
    expect(store.settings().hasApiKey).toBe(false)
    expect(open().apiKey()).toBeUndefined()

    // Without an API the key is the chosen one's; removing it leaves the others.
    store.setApiKey('key-for-gemini')
    expect(store.apiKey()).toBe('key-for-gemini')
    store.setApiKey('', 'anthropic')
    expect(open().settings().savedApiKeys).toEqual(['', 'gemini'])
    choose(store, '')
    expect(open().apiKey()).toBe('key-for-config')

    expect(() => store.setApiKey('k', 'azure')).toThrow()
    expect(() => store.setApiKey('k', '__proto__')).toThrow()
    const onDisk = readFileSync(file, 'utf8')
    expect(onDisk).not.toContain('key-for-')
    expect(JSON.stringify(store.settings())).not.toContain('key-for-')
  })

  it.each([
    ['', 'config'],
    ['anthropic', 'anthropic'],
  ])(
    'takes the single key of an older file as the key of the API chosen in it (%s)',
    (api, slot) => {
      const old = fakeCipher().encrypt(SECRET).toString('base64')
      open().update({ theme: 'light' })
      writeFileSync(
        file,
        JSON.stringify({
          provider: api === '' ? { baseUrl: '', model: '' } : { api, baseUrl: '', model: '' },
          apiKey: old,
        }),
      )
      const store = open()
      expect(store.settings()).toMatchObject({ hasApiKey: true, savedApiKeys: [api] })
      expect(store.apiKey()).toBe(SECRET)
      // Reading changes nothing on disk; the next save writes the new shape.
      expect(JSON.parse(readFileSync(file, 'utf8')).apiKey).toBe(old)
      store.update({ provider: { api: 'gemini', baseUrl: '', model: '' } })
      const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
      expect(saved.apiKey).toBeUndefined()
      expect(saved.apiKeys).toEqual({ [slot]: old })
      expect(store.apiKey()).toBeUndefined()
    },
  )

  it('reads only well-formed keys of known API choices from the file', () => {
    const good = fakeCipher().encrypt(SECRET).toString('base64')
    open().update({ theme: 'light' })
    writeFileSync(
      file,
      JSON.stringify({
        apiKeys: { gemini: good, openai: 'not base64 !!', azure: good, config: 7 },
      }),
    )
    expect(open().settings().savedApiKeys).toEqual(['gemini'])
  })

  it('refuses to store a key when no encryption is available', () => {
    const store = open(fakeCipher(false))
    expect(() => store.setApiKey(SECRET)).toThrow(/没有保存/)
    expect(store.settings().hasApiKey).toBe(false)
    expect(() => store.setApiKey('')).not.toThrow()
  })

  it('refuses keys with line breaks and non-strings', () => {
    const store = open()
    expect(() => store.setApiKey('a\nb')).toThrow()
    expect(() => store.setApiKey(42)).toThrow()
    expect(() => store.setApiKey('x'.repeat(5000))).toThrow()
  })

  it('reports a key that can no longer be decrypted instead of returning garbage', () => {
    open().setApiKey(SECRET)
    const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    data.apiKeys = { config: Buffer.from('tampered').toString('base64') }
    writeFileSync(file, JSON.stringify(data))
    expect(() => open().apiKey()).toThrow(/解密失败/)
  })

  it('adds, deduplicates, lists and removes projects', () => {
    const store = open()
    const first = store.addProject('/home/me/cart')
    expect(first).toMatchObject({ name: 'cart', path: '/home/me/cart' })
    expect(store.addProject('/home/me/cart')).toEqual(first)
    const second = store.addProject('/home/me/Cart')
    expect(second.id).not.toBe(first.id)
    expect(open().projects()).toEqual([first, second])
    expect(store.project(first.id)).toEqual(first)
    store.removeProject(first.id)
    expect(store.projects()).toEqual([second])
    expect(() => store.project(first.id)).toThrow(/不在列表/)
  })

  it('names and compares Windows paths the Windows way', () => {
    const store = open(fakeCipher(), 'win32')
    const project = store.addProject('C:\\Users\\me\\cart')
    expect(project.name).toBe('cart')
    expect(store.addProject('c:\\users\\me\\CART')).toEqual(project)
    const lower = store.addProject('\\\\wsl.localhost\\Ubuntu\\home\\me\\cart')
    const upper = store.addProject('\\\\wsl.localhost\\Ubuntu\\home\\me\\Cart')
    expect(upper.id).not.toBe(lower.id)
    expect(store.addProject('\\\\WSL.LOCALHOST\\ubuntu\\home\\me\\Cart')).toEqual(upper)
    expect(store.projects()).toHaveLength(3)
  })

  it('treats the file as untrusted: bad fields fall back, bad projects are dropped', () => {
    open().update({ theme: 'light' })
    writeFileSync(
      file,
      JSON.stringify({
        theme: 'neon',
        provider: { api: 'file', baseUrl: 'javascript:alert(1)', model: 'ok-model' },
        permissionMode: 'yolo',
        wslDistro: '--exec',
        apiKey: 'not base64 !!',
        projects: [
          { id: 'x', name: 'bad id', path: '/a' },
          { id: '123e4567-e89b-12d3-a456-426614174000', name: 'ok', path: '/b' },
          { id: '123e4567-e89b-12d3-a456-426614174000', name: 'dup', path: '/c' },
          'nonsense',
        ],
      }),
    )
    const store = open()
    expect(store.settings()).toEqual({
      theme: 'system',
      provider: { api: '', baseUrl: '', model: 'ok-model' },
      hasApiKey: false,
      savedApiKeys: [],
      permissionMode: 'yolo',
      sandboxEngine: 'wsl2',
    })
    expect(store.projects()).toEqual([
      { id: '123e4567-e89b-12d3-a456-426614174000', name: 'ok', path: '/b' },
    ])
  })

  it('keeps an unreadable file aside and starts from defaults', () => {
    open().update({ theme: 'dark' })
    writeFileSync(file, '{ not json')
    expect(open().settings().theme).toBe('system')
    expect(readFileSync(`${file}.unreadable`, 'utf8')).toBe('{ not json')
  })

  it('persists window state without leaking it into settings()', () => {
    const store = open()
    expect(store.windowState()).toEqual({ width: 1280, height: 820, maximized: false })

    store.setWindowState({ width: 1120, height: 740, x: 140, y: 90, maximized: true })
    expect(store.settings()).not.toHaveProperty('window')

    const reopened = open()
    expect(reopened.windowState()).toEqual({
      width: 1120,
      height: 740,
      x: 140,
      y: 90,
      maximized: true,
    })
  })

  it('sanitizes untrusted window bounds from disk cleanly', () => {
    open().update({ theme: 'dark' })
    const existing = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    existing.window = {
      width: 400,
      height: 750,
      x: 999999,
      y: 100,
      maximized: 'nope',
      extra: 'ignored',
    }
    writeFileSync(file, JSON.stringify(existing))

    const reopened = open()
    expect(reopened.settings().theme).toBe('dark')
    expect(reopened.windowState()).toEqual({
      width: 1280,
      height: 750,
      maximized: false,
    })

    writeFileSync(file, JSON.stringify({ window: 'corrupt' }))
    expect(open().windowState()).toEqual({
      width: 1280,
      height: 820,
      maximized: false,
    })
  })
})
