import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DesktopError } from './errors.ts'
import { locateNativeRuntime, locateRuntime } from './runtime.ts'

describe('locateRuntime', () => {
  let dir: string
  const put = (relative: string, content = ''): void => {
    mkdirSync(dirname(join(dir, relative)), { recursive: true })
    writeFileSync(join(dir, relative), content)
  }
  const packaged = () =>
    locateRuntime({ packaged: true, resourcesPath: dir, repoRoot: join(dir, 'repo'), env: {} })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wanli-runtime-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('in development uses the build of the repository and node from the PATH', () => {
    put('repo/dist/bin.js')
    expect(
      locateRuntime({ packaged: false, resourcesPath: dir, repoRoot: join(dir, 'repo'), env: {} }),
    ).toEqual({ kind: 'dev', entry: join(dir, 'repo', 'dist', 'bin.js'), node: 'node' })
  })

  it('in development says to build first', () => {
    expect(() =>
      locateRuntime({ packaged: false, resourcesPath: dir, repoRoot: join(dir, 'repo'), env: {} }),
    ).toThrow(/npm run build/)
  })

  const manifest = (over: Record<string, unknown> = {}): string =>
    JSON.stringify({
      schema: 1,
      version: '1.2.3-0123456789ab',
      kernel: { version: '1.2.3', entry: 'kernel/dist/bin.js' },
      node: { version: '22.0.0', platform: 'linux', arch: 'x64', binary: 'node/bin/node' },
      ...over,
    })

  it('honours the development overrides only when not packaged', () => {
    put('other/bin.js')
    put('runtime/manifest.json', manifest())
    put('runtime/node/bin/node')
    put('runtime/kernel/dist/bin.js')
    const env = {
      WANLI_DESKTOP_HARNESS_ENTRY: join(dir, 'other', 'bin.js'),
      WANLI_DESKTOP_NODE: '/opt/node',
    }
    expect(locateRuntime({ packaged: false, resourcesPath: dir, repoRoot: dir, env })).toEqual({
      kind: 'dev',
      entry: join(dir, 'other', 'bin.js'),
      node: '/opt/node',
    })
    expect(locateRuntime({ packaged: true, resourcesPath: dir, repoRoot: dir, env })).toMatchObject(
      { kind: 'bundled', entry: 'kernel/dist/bin.js' },
    )
  })

  it('reads version, node and harness entry from the manifest the packaging writes', () => {
    put('runtime/manifest.json', manifest())
    put('runtime/node/bin/node')
    put('runtime/kernel/dist/bin.js')
    expect(packaged()).toEqual({
      kind: 'bundled',
      dir: join(dir, 'runtime'),
      version: '1.2.3-0123456789ab',
      node: 'node/bin/node',
      entry: 'kernel/dist/bin.js',
    })
  })

  it('refuses manifest paths that leave the runtime folder', () => {
    put('evil/node')
    put('runtime/kernel/dist/bin.js')
    put('runtime/manifest.json', manifest({ node: { binary: '../evil/node' } }))
    expect(packaged).toThrow(/Node/)
    put('runtime/node/bin/node')
    put('runtime/manifest.json', manifest({ kernel: { entry: '/etc/passwd' } }))
    expect(packaged).toThrow(/内核/)
  })

  it('refuses an incomplete runtime', () => {
    expect(packaged).toThrow(/清单/)
    put('runtime/manifest.json', manifest({ version: "1'; rm -rf ~; '" }))
    expect(packaged).toThrow(/版本号/)
    put('runtime/manifest.json', manifest())
    expect(packaged).toThrow(/Node/)
    put('runtime/node/bin/node')
    expect(packaged).toThrow(/内核/)
  })
})

describe('locateNativeRuntime', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wanli-native-runtime-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const manifest = (node: unknown): void => {
    const root = join(dir, 'runtime-win')
    for (const file of ['node/node.exe', 'kernel/dist/bin.js']) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), '')
    }
    writeFileSync(
      join(root, 'manifest.json'),
      JSON.stringify({ version: '0.3.1-abc', node, kernel: { entry: 'kernel/dist/bin.js' } }),
    )
  }
  const locate = () => locateNativeRuntime({ packaged: true, resourcesPath: dir, repoRoot: dir })

  it('gives host paths of the Windows Node and the kernel', () => {
    manifest({ platform: 'win32', binary: 'node/node.exe' })
    expect(locate()).toEqual({
      node: join(dir, 'runtime-win', 'node', 'node.exe'),
      entry: join(dir, 'runtime-win', 'kernel', 'dist', 'bin.js'),
      version: '0.3.1-abc',
    })
  })

  it('refuses a missing runtime, a Linux one and a path that leaves it', () => {
    expect(locate).toThrow(DesktopError)
    manifest({ platform: 'linux', binary: 'node/bin/node' })
    expect(locate).toThrow(/Windows/)
    manifest({ platform: 'win32', binary: '../../evil.exe' })
    expect(locate).toThrow(DesktopError)
  })
})
