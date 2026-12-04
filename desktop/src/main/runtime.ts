import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DesktopError } from './errors.ts'

/**
 * Where the harness comes from. `dev`: the repository's build and a `node`
 * found on the PATH of the machine (or distribution) it runs on. `bundled`:
 * the Linux Node and harness the installer ships in `resources/runtime/`,
 * which the launcher copies to `~/.wanli/desktop-runtime/<version>/`.
 */
export type RuntimeSource =
  | {
      kind: 'dev'
      /** Host path of the harness entry script. */
      entry: string
      /** Command name or absolute Linux path. */
      node: string
    }
  | {
      kind: 'bundled'
      /** Host path of `resources/runtime`. */
      dir: string
      version: string
      /** Paths inside `dir`, with forward slashes. */
      node: string
      entry: string
    }

const MANIFEST_NAME = 'manifest.json'
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const RELATIVE = /^[A-Za-z0-9._+-]+(\/[A-Za-z0-9._+-]+)*$/

/** Finds the harness for this run. Throws a `DesktopError` saying what is missing. */
export function locateRuntime(input: {
  packaged: boolean
  /** `process.resourcesPath`. */
  resourcesPath: string
  /** The repository checkout, when running from source. */
  repoRoot: string
  env?: NodeJS.ProcessEnv
}): RuntimeSource {
  const env = input.env ?? process.env
  if (!input.packaged) {
    // Overrides for development only; a packaged app ignores them.
    const override = env.WANLI_DESKTOP_HARNESS_ENTRY
    const entry =
      override !== undefined && override !== '' && isAbsolute(override)
        ? override
        : join(input.repoRoot, 'dist', 'bin.js')
    if (!existsSync(entry)) {
      throw new DesktopError(
        'runtime_missing',
        `找不到内核的构建产物 ${entry}。请先在仓库根目录运行 npm run build。`,
      )
    }
    const node = env.WANLI_DESKTOP_NODE
    return { kind: 'dev', entry, node: node !== undefined && node !== '' ? node : 'node' }
  }

  const dir = join(input.resourcesPath, 'runtime')
  const broken = (what: string): DesktopError =>
    new DesktopError('runtime_missing', `安装包自带的运行环境不完整（${what}）。请重新安装 Wanli。`)

  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(join(dir, MANIFEST_NAME), 'utf8'))
  } catch {
    throw broken('缺少清单文件')
  }
  // The layout `desktop/scripts/lib/runtime.ts` writes.
  if (!isRecord(manifest)) throw broken('清单文件无效')
  const version = manifest.version
  if (typeof version !== 'string' || !VERSION.test(version)) throw broken('清单里的版本号无效')
  const node = isRecord(manifest.node) ? inside(dir, manifest.node.binary) : undefined
  if (node === undefined) throw broken('缺少 Node')
  const entry = isRecord(manifest.kernel) ? inside(dir, manifest.kernel.entry) : undefined
  if (entry === undefined) throw broken('缺少内核')
  return { kind: 'bundled', dir, version, node, entry }
}

/** The Windows Node and kernel that run outside WSL, for the native MXC sandbox. Host paths. */
export interface NativeRuntime {
  node: string
  entry: string
  version: string
}

/**
 * Finds `resources/runtime-win/`, which only the Windows installer carries. Running from
 * source it is `desktop/release/runtime-win/`, written by `npm run runtime:win`.
 */
export function locateNativeRuntime(input: {
  packaged: boolean
  resourcesPath: string
  repoRoot: string
}): NativeRuntime {
  const dir = input.packaged
    ? join(input.resourcesPath, 'runtime-win')
    : join(input.repoRoot, 'desktop', 'release', 'runtime-win')
  const broken = (what: string): DesktopError =>
    new DesktopError(
      'runtime_missing',
      input.packaged
        ? `安装包里没有完整的原生 Windows 运行环境（${what}）。请重新安装 Wanli。`
        : `找不到原生 Windows 运行环境 ${dir}（${what}）。请先在 desktop/ 里运行 npm run runtime:win。`,
    )
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(join(dir, MANIFEST_NAME), 'utf8'))
  } catch {
    throw broken('缺少清单文件')
  }
  if (!isRecord(manifest)) throw broken('清单文件无效')
  const version = manifest.version
  if (typeof version !== 'string' || !VERSION.test(version)) throw broken('清单里的版本号无效')
  if (!isRecord(manifest.node) || manifest.node.platform !== 'win32') {
    throw broken('不是 Windows 的 Node')
  }
  const node = inside(dir, manifest.node.binary)
  if (node === undefined) throw broken('缺少 Node')
  const entry = isRecord(manifest.kernel) ? inside(dir, manifest.kernel.entry) : undefined
  if (entry === undefined) throw broken('缺少内核')
  return { node: join(dir, ...node.split('/')), entry: join(dir, ...entry.split('/')), version }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function inside(dir: string, declared: unknown): string | undefined {
  if (typeof declared !== 'string' || !RELATIVE.test(declared)) return undefined
  if (declared.split('/').includes('..')) return undefined
  return existsSync(join(dir, ...declared.split('/'))) ? declared : undefined
}
