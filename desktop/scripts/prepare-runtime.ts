/**
 * Prepares `release/runtime/`, which electron-builder ships as
 * `resources/runtime/`: the pinned Linux Node.js binary, the built kernel
 * with its runtime dependencies, and a manifest.
 *
 * With `--windows <x64|arm64>` it prepares `release/runtime-win/` instead,
 * which the Windows installer ships as `resources/runtime-win/` for the
 * native MXC sandbox: the pinned Windows Node.js binary, the same kernel, and
 * the part of `@microsoft/mxc-sdk` a Windows process container needs.
 *
 *   node scripts/prepare-runtime.ts [--skip-kernel-build] [--windows <x64|arm64>]
 *
 * Runs on Linux and Windows. Needs network access for the Node.js download
 * (verified against a pinned SHA-256) and for `npm ci`.
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import {
  buildManifest,
  hashTree,
  KERNEL_ENTRY,
  MANIFEST_FILE,
  NODE_BINARY,
  NODE_RELEASE,
  MXC_SDK,
  RuntimeError,
  sha256,
  shipsSdkFile,
  verifyRuntime,
  WINDOWS_NODE_BINARY,
  WINDOWS_NODE_RELEASE,
} from './lib/runtime.ts'
import type { WindowsArch } from './lib/runtime.ts'
import { smokeTest } from './lib/smoke.ts'
import { readTarFiles } from './lib/tar.ts'

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoDir = resolve(desktopDir, '..')
const releaseDir = join(desktopDir, 'release')
const cacheDir = join(releaseDir, '.cache')
let runtimeDir = join(releaseDir, 'runtime')
let stagingDir = join(releaseDir, 'runtime.staging')

function log(message: string): void {
  process.stdout.write(`[runtime] ${message}\n`)
}

function npm(args: string[], cwd: string): void {
  const cli = process.env.npm_execpath
  const result =
    cli && /\.c?js$/.test(cli)
      ? spawnSync(process.execPath, [cli, ...args], { cwd, stdio: 'inherit' })
      : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
          cwd,
          stdio: 'inherit',
          shell: process.platform === 'win32',
        })
  if (result.error) throw result.error
  if (result.status !== 0) throw new RuntimeError(`npm ${args.join(' ')} failed in ${cwd}`)
}

/** Downloads `url` once; the content must have the pinned hash. */
async function pinned(name: string, url: string, expected: string): Promise<Buffer> {
  const cached = join(cacheDir, name)
  if (existsSync(cached)) {
    const data = readFileSync(cached)
    if (sha256(data) === expected) {
      log(`using cached ${name}`)
      return data
    }
    log(`cached ${name} does not match the pinned hash; downloading again`)
    rmSync(cached)
  }
  log(`downloading ${url}`)
  const response = await fetch(url)
  if (!response.ok) throw new RuntimeError(`download failed: ${response.status} for ${url}`)
  const data = Buffer.from(await response.arrayBuffer())
  const actual = sha256(data)
  if (actual !== expected) {
    throw new RuntimeError(
      `${name} has SHA-256 ${actual}, expected ${expected}; refusing to use it`,
    )
  }
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(cached, data)
  return data
}

function nodeMirror(): string {
  return (process.env.WANLI_NODE_MIRROR ?? 'https://nodejs.org/dist').replace(/\/+$/, '')
}

function nodeArchive(): Promise<Buffer> {
  const name = `node-v${NODE_RELEASE.version}-${NODE_RELEASE.platform}-${NODE_RELEASE.arch}.tar.gz`
  return pinned(name, `${nodeMirror()}/v${NODE_RELEASE.version}/${name}`, NODE_RELEASE.sha256)
}

async function stageWindowsNode(arch: WindowsArch): Promise<void> {
  const { version, sha256: hashes, licenseSha256 } = WINDOWS_NODE_RELEASE
  const binary = await pinned(
    `node-v${version}-win-${arch}.exe`,
    `${nodeMirror()}/v${version}/win-${arch}/node.exe`,
    hashes[arch],
  )
  // The standalone node.exe comes without its licence text.
  const license = await pinned(
    `node-v${version}-LICENSE`,
    `https://raw.githubusercontent.com/nodejs/node/v${version}/LICENSE`,
    licenseSha256,
  )
  mkdirSync(join(stagingDir, 'node'), { recursive: true })
  writeFileSync(join(stagingDir, WINDOWS_NODE_BINARY), binary)
  writeFileSync(join(stagingDir, 'node/LICENSE'), license)
}

/**
 * Adds the MXC SDK to the staged kernel's `node_modules`, from the lock file in
 * `scripts/native-sdk/`, keeping only what a Windows process container of `arch` needs.
 */
function stageSdk(arch: WindowsArch): void {
  const source = join(desktopDir, 'scripts/native-sdk')
  const work = join(releaseDir, 'native-sdk.staging')
  rmSync(work, { recursive: true, force: true })
  mkdirSync(work, { recursive: true })
  cpSync(join(source, 'package.json'), join(work, 'package.json'))
  cpSync(join(source, 'package-lock.json'), join(work, 'package-lock.json'))
  log(`installing ${MXC_SDK} for win32-${arch} (npm ci --ignore-scripts)`)
  npm(
    [
      'ci',
      '--omit=dev',
      '--ignore-scripts',
      '--no-bin-links',
      '--no-audit',
      '--no-fund',
      '--os=win32',
      `--cpu=${arch}`,
    ],
    work,
  )
  const from = join(work, 'node_modules')
  const to = join(stagingDir, 'kernel/node_modules')
  let count = 0
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const relative = prefix ? `${prefix}/${name}` : name
      const stat = lstatSync(path)
      if (stat.isDirectory()) walk(path, relative)
      else if (stat.isFile() && shipsSdkFile(relative, arch)) {
        const target = join(to, relative)
        if (existsSync(target)) throw new RuntimeError(`${relative} is already in the kernel`)
        mkdirSync(dirname(target), { recursive: true })
        cpSync(path, target)
        count += 1
      }
    }
  }
  walk(from, '')
  rmSync(work, { recursive: true, force: true })
  log(`kept ${count} files of ${MXC_SDK} and its dependencies`)
}

function stageNode(archive: Buffer): void {
  const root = `node-v${NODE_RELEASE.version}-${NODE_RELEASE.platform}-${NODE_RELEASE.arch}`
  const files = readTarFiles(gunzipSync(archive), [`${root}/bin/node`, `${root}/LICENSE`])
  mkdirSync(join(stagingDir, 'node/bin'), { recursive: true })
  writeFileSync(join(stagingDir, NODE_BINARY), files.get(`${root}/bin/node`) as Buffer)
  chmodSync(join(stagingDir, NODE_BINARY), 0o755)
  writeFileSync(join(stagingDir, 'node/LICENSE'), files.get(`${root}/LICENSE`) as Buffer)
}

function buildKernel(): void {
  if (!existsSync(join(repoDir, 'node_modules/typescript'))) {
    throw new RuntimeError(`run "npm ci" in ${repoDir} first: the kernel build needs TypeScript`)
  }
  // A stale dist/ would ship files of modules that no longer exist.
  rmSync(join(repoDir, 'dist'), { recursive: true, force: true })
  log('building the kernel (npm run build at the repository root)')
  npm(['run', 'build'], repoDir)
}

function stageKernel(): string {
  const dist = join(repoDir, 'dist')
  if (!existsSync(join(dist, 'bin.js'))) {
    throw new RuntimeError(`${dist}/bin.js is missing; run "npm run build" at the repository root`)
  }
  const kernelDir = join(stagingDir, 'kernel')
  cpSync(dist, join(kernelDir, 'dist'), {
    recursive: true,
    filter: (source) => {
      if (lstatSync(source).isSymbolicLink()) {
        throw new RuntimeError(`${source} is a symbolic link; refusing to ship it`)
      }
      return !source.endsWith('.d.ts') && !source.endsWith('.map')
    },
  })

  const manifestPath = join(repoDir, 'package.json')
  const lockPath = join(repoDir, 'package-lock.json')
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  if (typeof pkg.version !== 'string') throw new RuntimeError('root package.json has no version')

  // Install from the lock file so the shipped dependencies are the tested ones.
  cpSync(manifestPath, join(kernelDir, 'package.json'))
  cpSync(lockPath, join(kernelDir, 'package-lock.json'))
  log('installing runtime dependencies (npm ci --omit=dev)')
  npm(
    ['ci', '--omit=dev', '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund'],
    kernelDir,
  )
  rmSync(join(kernelDir, 'package-lock.json'))
  rmSync(join(kernelDir, 'node_modules/.package-lock.json'), { force: true })

  const dependencies = (pkg.dependencies ?? {}) as Record<string, string>
  for (const name of Object.keys(dependencies)) {
    if (!existsSync(join(kernelDir, 'node_modules', name, 'package.json'))) {
      throw new RuntimeError(`runtime dependency ${name} was not installed`)
    }
  }
  const shipped = {
    name: pkg.name,
    version: pkg.version,
    private: true,
    type: pkg.type,
    license: pkg.license,
    engines: pkg.engines,
    dependencies,
  }
  writeFileSync(join(kernelDir, 'package.json'), `${JSON.stringify(shipped, null, 2)}\n`)
  return pkg.version
}

function parseArgs(argv: string[]): { skipKernelBuild: boolean; windows: WindowsArch | undefined } {
  let skipKernelBuild = false
  let windows: WindowsArch | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--skip-kernel-build') skipKernelBuild = true
    else if (arg === '--windows') {
      const arch = argv[++i]
      if (arch !== 'x64' && arch !== 'arm64') throw new RuntimeError('--windows takes x64 or arm64')
      windows = arch
    } else throw new RuntimeError(`unknown argument: ${String(arg)}`)
  }
  return { skipKernelBuild, windows }
}

async function main(): Promise<void> {
  const { skipKernelBuild, windows } = parseArgs(process.argv.slice(2))
  if (windows !== undefined) {
    runtimeDir = join(releaseDir, 'runtime-win')
    stagingDir = join(releaseDir, 'runtime-win.staging')
  }

  rmSync(stagingDir, { recursive: true, force: true })
  mkdirSync(stagingDir, { recursive: true })

  if (windows === undefined) stageNode(await nodeArchive())
  else await stageWindowsNode(windows)
  if (!skipKernelBuild) buildKernel()
  const kernelVersion = stageKernel()
  if (windows !== undefined) stageSdk(windows)

  const manifest = buildManifest({ kernelVersion, files: hashTree(stagingDir), windows })
  writeFileSync(join(stagingDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)
  verifyRuntime(stagingDir)

  rmSync(runtimeDir, { recursive: true, force: true })
  renameSync(stagingDir, runtimeDir)

  const ran = smokeTest(runtimeDir, manifest)
  log(
    ran
      ? `the bundled Node ${manifest.node.version} starts ${KERNEL_ENTRY}`
      : `not a ${manifest.node.platform}-${manifest.node.arch} host: the bundled Node was not started`,
  )
  log(`runtime ${manifest.version} (${Object.keys(manifest.files).length} files) in ${runtimeDir}`)
}

main().catch((error: unknown) => {
  process.stderr.write(`[runtime] ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
