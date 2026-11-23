import { existsSync, readFileSync, readdirSync } from 'node:fs'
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

const MANIFEST_NAMES = ['manifest.json', 'runtime.json', 'version.json']
const NODE_CANDIDATES = ['node/bin/node', 'bin/node', 'node']
const ENTRY_CANDIDATES = ['dist/bin.js', 'harness/dist/bin.js']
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

  let manifest: Record<string, unknown> | undefined
  for (const name of MANIFEST_NAMES) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (typeof parsed === 'object' && parsed !== null) {
        manifest = parsed as Record<string, unknown>
        break
      }
    } catch {
      // Try the next name.
    }
  }
  if (manifest === undefined) throw broken('缺少清单文件')
  const version = manifest.version
  if (typeof version !== 'string' || !VERSION.test(version)) throw broken('清单里的版本号无效')

  const node = pick(dir, manifest.node, [...NODE_CANDIDATES, ...unpackedNodeDirs(dir)])
  if (node === undefined) throw broken('缺少 Node')
  const entry = pick(dir, manifest.entry, ENTRY_CANDIDATES)
  if (entry === undefined) throw broken('缺少内核')
  return { kind: 'bundled', dir, version, node, entry }
}

function pick(dir: string, declared: unknown, candidates: readonly string[]): string | undefined {
  const all =
    typeof declared === 'string' ? [declared.replaceAll('\\', '/'), ...candidates] : candidates
  return all.find(
    (candidate) =>
      RELATIVE.test(candidate) &&
      !candidate.split('/').includes('..') &&
      existsSync(join(dir, ...candidate.split('/'))),
  )
}

// A Node release unpacked under its own name, e.g. `node-v22.18.0-linux-x64/bin/node`.
function unpackedNodeDirs(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => /^node-v[0-9.]+-linux-[a-z0-9]+$/.test(name))
      .map((name) => `${name}/bin/node`)
  } catch {
    return []
  }
}
