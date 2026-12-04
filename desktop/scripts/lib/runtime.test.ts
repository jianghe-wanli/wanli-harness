import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildManifest,
  hashTree,
  KERNEL_ENTRY,
  MANIFEST_FILE,
  NODE_BINARY,
  parseManifest,
  RuntimeError,
  shipsSdkFile,
  verifyRuntime,
  WINDOWS_NODE_BINARY,
} from './runtime.ts'

let root: string

function put(relative: string, content: string): void {
  const path = join(root, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function seal(): string {
  const manifest = buildManifest({ kernelVersion: '1.2.3', files: hashTree(root) })
  writeFileSync(join(root, MANIFEST_FILE), JSON.stringify(manifest))
  return manifest.version
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wanli-runtime-'))
  put(NODE_BINARY, 'node')
  put(KERNEL_ENTRY, 'entry')
  put('kernel/package.json', '{}')
  put('kernel/node_modules/yaml/index.js', 'yaml')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('buildManifest', () => {
  it('names the entry points and gives a version that is a safe directory name', () => {
    const manifest = buildManifest({ kernelVersion: '1.2.3+build', files: hashTree(root) })
    expect(manifest.version).toMatch(/^1\.2\.3-build-[0-9a-f]{12}$/)
    expect(manifest.kernel).toEqual({ version: '1.2.3+build', entry: KERNEL_ENTRY })
    expect(manifest.node.binary).toBe(NODE_BINARY)
    expect(manifest.executables).toEqual([NODE_BINARY])
    expect(Object.keys(manifest.files)).toContain('kernel/node_modules/yaml/index.js')
  })

  it('changes the version when any file changes and only then', () => {
    const before = buildManifest({ kernelVersion: '1.2.3', files: hashTree(root) }).version
    expect(buildManifest({ kernelVersion: '1.2.3', files: hashTree(root) }).version).toBe(before)
    put('kernel/node_modules/yaml/index.js', 'yaml2')
    expect(buildManifest({ kernelVersion: '1.2.3', files: hashTree(root) }).version).not.toBe(
      before,
    )
  })

  it('refuses a runtime without the node binary or the kernel entry', () => {
    const files = hashTree(root)
    delete files[NODE_BINARY]
    expect(() => buildManifest({ kernelVersion: '1.2.3', files })).toThrow(
      /missing node\/bin\/node/,
    )
    expect(() => buildManifest({ kernelVersion: '../x', files: hashTree(root) })).toThrow(
      RuntimeError,
    )
  })
})

describe('the native Windows runtime', () => {
  const SDK = 'kernel/node_modules/@microsoft/mxc-sdk'
  const windowsFiles = (): Record<string, string> => {
    put(WINDOWS_NODE_BINARY, 'node')
    put(`${SDK}/package.json`, '{}')
    put(`${SDK}/dist/v1/index.js`, 'sdk')
    put(`${SDK}/bin/arm64/mxc_ffi.dll`, 'dll')
    put(`${SDK}/bin/arm64/wxc-exec.exe`, 'exe')
    return hashTree(root)
  }

  it('names the Windows Node and needs the SDK with the binaries of its architecture', () => {
    const files = windowsFiles()
    const manifest = buildManifest({ kernelVersion: '1.2.3', files, windows: 'arm64' })
    expect(manifest.node).toEqual({
      version: '24.23.0',
      platform: 'win32',
      arch: 'arm64',
      binary: 'node/node.exe',
    })
    expect(() => buildManifest({ kernelVersion: '1.2.3', files, windows: 'x64' })).toThrow(
      /missing .*bin\/x64\/mxc_ffi\.dll/,
    )
    delete files[`${SDK}/dist/v1/index.js`]
    expect(() => buildManifest({ kernelVersion: '1.2.3', files, windows: 'arm64' })).toThrow(
      /missing .*dist\/v1\/index\.js/,
    )
  })

  it('ships only what the kernel loads on that architecture', () => {
    const shipped = (path: string): boolean => shipsSdkFile(path, 'x64')
    expect(
      [
        '@microsoft/mxc-sdk/package.json',
        '@microsoft/mxc-sdk/dist/v1/index.js',
        '@microsoft/mxc-sdk/bin/x64/mxc_ffi.dll',
        '@microsoft/mxc-sdk/bin/x64/wxc-exec.exe',
        'koffi/index.js',
        'koffi/src/koffi/src/static.js',
        '@koromix/koffi-win32-x64/koffi.node',
        'semver/index.js',
      ].filter((path) => !shipped(path)),
    ).toEqual([])
    expect(
      [
        '@microsoft/mxc-sdk/bin/arm64/mxc_ffi.dll',
        '@microsoft/mxc-sdk/bin/x64/wxc-test-proxy.exe',
        '@microsoft/mxc-sdk/bin/linux-x64/lxc-exec',
        '@microsoft/mxc-sdk/dist/v1/index.d.ts',
        '@koromix/koffi-win32-arm64/koffi.node',
        '@koromix/koffi-linux-x64/koffi.node',
        'koffi/src/koffi/src/ffi.cc',
        'koffi/vendor/node-api-headers/include/node_api.h',
        'node-pty/prebuilds/win32-x64/pty.node',
        'node-addon-api/napi.h',
      ].filter(shipped),
    ).toEqual([])
  })
})

describe('hashTree', () => {
  it.skipIf(process.platform === 'win32')('refuses symbolic links', () => {
    symlinkSync('/etc/passwd', join(root, 'kernel/link'))
    expect(() => hashTree(root)).toThrow(/kernel\/link is neither/)
  })
})

describe('verifyRuntime', () => {
  it('accepts an untouched runtime and returns its manifest', () => {
    const version = seal()
    expect(verifyRuntime(root).version).toBe(version)
  })

  it('rejects a changed, a missing and an added file', () => {
    seal()
    put(KERNEL_ENTRY, 'tampered')
    expect(() => verifyRuntime(root)).toThrow(/kernel\/dist\/bin.js does not match/)
    put(KERNEL_ENTRY, 'entry')
    rmSync(join(root, 'kernel/node_modules/yaml/index.js'))
    expect(() => verifyRuntime(root)).toThrow(/listed in the manifest but missing/)
    put('kernel/node_modules/yaml/index.js', 'yaml')
    put('kernel/extra.js', 'x')
    expect(() => verifyRuntime(root)).toThrow(/kernel\/extra.js is not listed/)
  })

  it('rejects a missing manifest and a version that does not match the file list', () => {
    expect(() => verifyRuntime(root)).toThrow(/manifest.json is missing/)
    const manifest = buildManifest({ kernelVersion: '1.2.3', files: hashTree(root) })
    writeFileSync(join(root, MANIFEST_FILE), JSON.stringify({ ...manifest, version: '1.2.3-old' }))
    expect(() => verifyRuntime(root)).toThrow(/version does not match/)
  })
})

describe('parseManifest', () => {
  const valid = (): Record<string, unknown> =>
    JSON.parse(
      JSON.stringify(buildManifest({ kernelVersion: '1.2.3', files: hashTree(root) })),
    ) as Record<string, unknown>

  it('rejects malformed manifests', () => {
    expect(() => parseManifest('not json')).toThrow(/not valid JSON/)
    expect(() => parseManifest('[]')).toThrow(/schema/)
    expect(() => parseManifest(JSON.stringify({ ...valid(), schema: 2 }))).toThrow(/schema/)
    expect(() => parseManifest(JSON.stringify({ ...valid(), version: '../../etc' }))).toThrow(
      /safe directory name/,
    )
    expect(() => parseManifest(JSON.stringify({ ...valid(), node: {} }))).toThrow(/node entry/)
    expect(() => parseManifest(JSON.stringify({ ...valid(), executables: ['nope'] }))).toThrow(
      /does not list it/,
    )
  })

  it('rejects file paths that leave the runtime directory', () => {
    const hash = 'a'.repeat(64)
    for (const path of ['../evil', '/abs', 'a//b', 'a\\b', 'a/./b']) {
      const manifest = valid()
      manifest.files = { ...(manifest.files as object), [path]: hash }
      expect(() => parseManifest(JSON.stringify(manifest)), path).toThrow(/unsafe path/)
    }
  })
})
