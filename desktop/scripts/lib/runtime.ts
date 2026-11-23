/**
 * The layout of `resources/runtime/` and its manifest. Shared by the script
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
}): RuntimeManifest {
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(input.kernelVersion)) {
    throw new RuntimeError(`kernel version ${JSON.stringify(input.kernelVersion)} is not usable`)
  }
  for (const required of [NODE_BINARY, KERNEL_ENTRY, 'kernel/package.json']) {
    if (!(required in input.files)) throw new RuntimeError(`runtime is missing ${required}`)
  }
  const sorted: Record<string, string> = {}
  for (const path of Object.keys(input.files).sort()) sorted[path] = input.files[path] as string
  return {
    schema: 1,
    version: `${input.kernelVersion.replaceAll('+', '-')}-${treeDigest(sorted).slice(0, 12)}`,
    kernel: { version: input.kernelVersion, entry: KERNEL_ENTRY },
    node: {
      version: NODE_RELEASE.version,
      platform: NODE_RELEASE.platform,
      arch: NODE_RELEASE.arch,
      binary: NODE_BINARY,
    },
    executables: [NODE_BINARY],
    files: sorted,
  }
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
