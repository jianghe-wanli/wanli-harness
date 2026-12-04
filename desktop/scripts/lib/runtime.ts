/**
 * The layout of `resources/runtime/` (Linux, for WSL 2 and Linux hosts) and
 * `resources/runtime-win/` (native Windows, for the MXC sandbox) and their manifest. Shared by the script
 * that prepares the runtime and the one that verifies a prepared or
 * installed copy.
 */
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const MANIFEST_FILE = 'manifest.json'
export const NODE_BINARY = 'node/bin/node'
export const KERNEL_ENTRY = 'kernel/dist/bin.js'

/** The pinned Node.js build the harness processes run on. */
export const NODE_RELEASE = {
  version: '22.23.5',
  platform: 'linux',
  arch: 'x64',
  /** SHA-256 of `node-v<version>-linux-x64.tar.gz` as published in SHASUMS256.txt. */
  sha256: 'c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1',
} as const

/** The Node.js build the native Windows kernel runs on: the MXC SDK needs 24.21 or later. */
export const WINDOWS_NODE_RELEASE = {
  version: '24.23.0',
  platform: 'win32',
  /** SHA-256 of `win-<arch>/node.exe` as published in SHASUMS256.txt. */
  sha256: {
    x64: '1a86b01b32f129527aaf4226c334a8f75a0d318fd021c9f05112f3b8bac08c25',
    arm64: 'b0cb4f8d5abca68fcdca28271d3971b0619e7d395e44141b0171149b8d54e77d',
  },
  /** SHA-256 of the LICENSE file at the release's tag. */
  licenseSha256: '0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b',
} as const
export const WINDOWS_NODE_BINARY = 'node/node.exe'
export type WindowsArch = keyof typeof WINDOWS_NODE_RELEASE.sha256

export const MXC_SDK = '@microsoft/mxc-sdk'
const SDK_ROOT = `kernel/node_modules/${MXC_SDK}`

/** What the process container needs of the SDK's `bin/<arch>/`; the rest serves other platforms and tiers. */
export const MXC_SDK_BINARIES = ['mxc_ffi.dll', 'wxc-exec.exe'] as const

/**
 * Whether a file of the SDK's dependency tree (path relative to `node_modules`, `/`-separated)
 * is shipped. node-pty and node-addon-api are left out whole: the kernel never asks for a
 * terminal, and the SDK imports node-pty only when one is requested.
 */
export function shipsSdkFile(path: string, arch: WindowsArch): boolean {
  if (/\.(d\.ts|map|md|pdb|lib)$/i.test(path) && !/\/LICENSE[^/]*$/.test(path)) return false
  const within = (prefix: string): string | undefined =>
    path.startsWith(`${prefix}/`) ? path.slice(prefix.length + 1) : undefined
  const sdk = within(MXC_SDK)
  if (sdk !== undefined) {
    if (sdk === 'package.json' || sdk === 'LICENSE.md') return true
    if (sdk.startsWith('dist/')) return sdk.endsWith('.js')
    return MXC_SDK_BINARIES.some((name) => sdk === `bin/${arch}/${name}`)
  }
  const koffi = within('koffi')
  if (koffi !== undefined) {
    return /^(package\.json|LICENSE\.txt|(index|indirect)\.c?js|src\/koffi\/.+\.c?js)$/.test(koffi)
  }
  return within(`@koromix/koffi-win32-${arch}`) !== undefined || within('semver') !== undefined
}

/** `manifest.json` at the root of the runtime directory. */
export interface RuntimeManifest {
  schema: 1
  /**
   * Changes whenever any file of the runtime changes. Safe as a directory
   * name: the app installs the runtime to `~/.wanli/desktop-runtime/<version>/`.
   */
  version: string
  kernel: { version: string; entry: string }
  node: { version: string; platform: string; arch: string; binary: string }
  /** Files that need the executable bit after being copied from a Windows disk. */
  executables: string[]
  /** Every other file of the runtime: path relative to the manifest, `/`-separated, to its SHA-256. */
  files: Record<string, string>
}

export class RuntimeError extends Error {
  override name = 'RuntimeError'
}

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Hashes every file under `root` except the manifest. Refuses anything that
 * is not a regular file or a directory, so a link cannot smuggle content in.
 */
export function hashTree(root: string): Record<string, string> {
  const files: Record<string, string> = {}
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const relative = prefix ? `${prefix}/${name}` : name
      const stat = lstatSync(path)
      if (stat.isDirectory()) walk(path, relative)
      else if (stat.isFile()) {
        if (relative !== MANIFEST_FILE) files[relative] = sha256(readFileSync(path))
      } else throw new RuntimeError(`${relative} is neither a regular file nor a directory`)
    }
  }
  walk(root, '')
  return files
}

export function treeDigest(files: Record<string, string>): string {
  const hash = createHash('sha256')
  for (const path of Object.keys(files).sort()) hash.update(`${path}\0${files[path]}\n`)
  return hash.digest('hex')
}

export function buildManifest(input: {
  kernelVersion: string
  files: Record<string, string>
  /** Set for the native Windows runtime; the Linux one otherwise. */
  windows?: WindowsArch
}): RuntimeManifest {
  const node =
    input.windows === undefined
      ? { ...pick(NODE_RELEASE), binary: NODE_BINARY }
      : {
          version: WINDOWS_NODE_RELEASE.version,
          platform: WINDOWS_NODE_RELEASE.platform,
          arch: input.windows,
          binary: WINDOWS_NODE_BINARY,
        }
  const required = [node.binary, KERNEL_ENTRY, 'kernel/package.json']
  if (input.windows !== undefined) {
    required.push(`${SDK_ROOT}/package.json`, `${SDK_ROOT}/dist/v1/index.js`)
    for (const name of MXC_SDK_BINARIES) required.push(`${SDK_ROOT}/bin/${input.windows}/${name}`)
  }
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(input.kernelVersion)) {
    throw new RuntimeError(`kernel version ${JSON.stringify(input.kernelVersion)} is not usable`)
  }
  for (const path of required) {
    if (!(path in input.files)) throw new RuntimeError(`runtime is missing ${path}`)
  }
  const sorted: Record<string, string> = {}
  for (const path of Object.keys(input.files).sort()) sorted[path] = input.files[path] as string
  return {
    schema: 1,
    version: `${input.kernelVersion.replaceAll('+', '-')}-${treeDigest(sorted).slice(0, 12)}`,
    kernel: { version: input.kernelVersion, entry: KERNEL_ENTRY },
    node,
    executables: [node.binary],
    files: sorted,
  }
}

function pick(release: typeof NODE_RELEASE): { version: string; platform: string; arch: string } {
  return { version: release.version, platform: release.platform, arch: release.arch }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeRelativePath(path: string): boolean {
  if (path === '' || path.includes('\\') || path.includes('\0')) return false
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

/** Validates the shape of a manifest read from disk. */
export function parseManifest(raw: string): RuntimeManifest {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new RuntimeError('manifest is not valid JSON')
  }
  if (!isRecord(value) || value.schema !== 1) throw new RuntimeError('manifest schema is not 1')
  const { version, kernel, node, executables, files } = value
  if (typeof version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(version)) {
    throw new RuntimeError('manifest version is not a safe directory name')
  }
  if (!isRecord(kernel) || typeof kernel.version !== 'string' || typeof kernel.entry !== 'string') {
    throw new RuntimeError('manifest kernel entry is malformed')
  }
  if (
    !isRecord(node) ||
    typeof node.version !== 'string' ||
    typeof node.platform !== 'string' ||
    typeof node.arch !== 'string' ||
    typeof node.binary !== 'string'
  ) {
    throw new RuntimeError('manifest node entry is malformed')
  }
  if (!isRecord(files)) throw new RuntimeError('manifest file list is malformed')
  for (const [path, hash] of Object.entries(files)) {
    if (!isSafeRelativePath(path)) throw new RuntimeError(`manifest lists an unsafe path: ${path}`)
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new RuntimeError(`manifest hash of ${path} is malformed`)
    }
  }
  if (!Array.isArray(executables) || !executables.every((p) => typeof p === 'string')) {
    throw new RuntimeError('manifest executables list is malformed')
  }
  for (const path of [kernel.entry, node.binary, ...(executables as string[])]) {
    if (!(path in files)) throw new RuntimeError(`manifest names ${path} but does not list it`)
  }
  return value as unknown as RuntimeManifest
}

/**
 * Checks a runtime directory against its own manifest: every listed file is
 * present with the recorded hash, nothing else is there, and the version
 * matches the content. Returns the manifest.
 */
export function verifyRuntime(root: string): RuntimeManifest {
  let raw: string
  try {
    raw = readFileSync(join(root, MANIFEST_FILE), 'utf8')
  } catch {
    throw new RuntimeError(`${MANIFEST_FILE} is missing from ${root}`)
  }
  const manifest = parseManifest(raw)
  const actual = hashTree(root)
  for (const [path, hash] of Object.entries(manifest.files)) {
    if (!(path in actual)) throw new RuntimeError(`${path} is listed in the manifest but missing`)
    if (actual[path] !== hash) throw new RuntimeError(`${path} does not match the manifest`)
  }
  for (const path of Object.keys(actual)) {
    if (!(path in manifest.files)) throw new RuntimeError(`${path} is not listed in the manifest`)
  }
  if (!manifest.version.endsWith(`-${treeDigest(manifest.files).slice(0, 12)}`)) {
    throw new RuntimeError('manifest version does not match its file list')
  }
  return manifest
}
