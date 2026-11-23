import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { locateRuntime } from './runtime.ts'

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

  it('honours the development overrides only when not packaged', () => {
    put('other/bin.js')
    put('runtime/manifest.json', JSON.stringify({ version: '1.2.3' }))
    put('runtime/node/bin/node')
    put('runtime/dist/bin.js')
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
      {
        kind: 'bundled',
        entry: 'dist/bin.js',
      },
    )
  })

  it('reads the version from the manifest and finds node and the harness', () => {
    put('runtime/manifest.json', JSON.stringify({ version: '1.2.3' }))
    put('runtime/node/bin/node')
    put('runtime/dist/bin.js')
    expect(packaged()).toEqual({
      kind: 'bundled',
      dir: join(dir, 'runtime'),
      version: '1.2.3',
      node: 'node/bin/node',
      entry: 'dist/bin.js',
    })
  })

  it('prefers the paths the manifest names and finds an unpacked Node release', () => {
    put('runtime/manifest.json', JSON.stringify({ version: '2.0.0', entry: 'app\\main.js' }))
    put('runtime/node-v22.18.0-linux-x64/bin/node')
    put('runtime/app/main.js')
    put('runtime/dist/bin.js')
    expect(packaged()).toMatchObject({
      node: 'node-v22.18.0-linux-x64/bin/node',
      entry: 'app/main.js',
    })
  })

  it('ignores manifest paths that leave the runtime folder', () => {
    put(
      'runtime/manifest.json',
      JSON.stringify({ version: '2.0.0', node: '../evil/node', entry: '/etc/passwd' }),
    )
    put('evil/node')
    put('runtime/node/bin/node')
    put('runtime/dist/bin.js')
    expect(packaged()).toMatchObject({ node: 'node/bin/node', entry: 'dist/bin.js' })
  })

  it('refuses an incomplete runtime', () => {
    expect(packaged).toThrow(/清单/)
    put('runtime/manifest.json', JSON.stringify({ version: "1'; rm -rf ~; '" }))
    expect(packaged).toThrow(/版本号/)
    put('runtime/manifest.json', JSON.stringify({ version: '1.0.0' }))
    expect(packaged).toThrow(/Node/)
    put('runtime/node/bin/node')
    expect(packaged).toThrow(/内核/)
  })
})
