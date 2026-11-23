/**
 * Prepares `release/runtime/`, which electron-builder ships as
 * `resources/runtime/`: the pinned Linux Node.js binary, the built kernel
 * with its runtime dependencies, and a manifest.
 *
 *   node scripts/prepare-runtime.ts [--skip-kernel-build]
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
  RuntimeError,
  sha256,
  verifyRuntime,
} from './lib/runtime.ts'
import { smokeTest } from './lib/smoke.ts'
import { readTarFiles } from './lib/tar.ts'

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoDir = resolve(desktopDir, '..')
const releaseDir = join(desktopDir, 'release')
const cacheDir = join(releaseDir, '.cache')
const runtimeDir = join(releaseDir, 'runtime')
const stagingDir = join(releaseDir, 'runtime.staging')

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

async function nodeArchive(): Promise<Buffer> {
  const name = `node-v${NODE_RELEASE.version}-${NODE_RELEASE.platform}-${NODE_RELEASE.arch}.tar.gz`
  const cached = join(cacheDir, name)
  if (existsSync(cached)) {
    const data = readFileSync(cached)
    if (sha256(data) === NODE_RELEASE.sha256) {
      log(`using cached ${name}`)
      return data
    }
    log(`cached ${name} does not match the pinned hash; downloading again`)
    rmSync(cached)
  }
  const mirror = (process.env.WANLI_NODE_MIRROR ?? 'https://nodejs.org/dist').replace(/\/+$/, '')
  const url = `${mirror}/v${NODE_RELEASE.version}/${name}`
  log(`downloading ${url}`)
  const response = await fetch(url)
  if (!response.ok) throw new RuntimeError(`download failed: ${response.status} for ${url}`)
  const data = Buffer.from(await response.arrayBuffer())
  const actual = sha256(data)
  if (actual !== NODE_RELEASE.sha256) {
    throw new RuntimeError(
      `${name} has SHA-256 ${actual}, expected ${NODE_RELEASE.sha256}; refusing to use it`,
    )
  }
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(cached, data)
  return data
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

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const unknown = args.filter((arg) => arg !== '--skip-kernel-build')
  if (unknown.length > 0) throw new RuntimeError(`unknown argument: ${unknown.join(' ')}`)

  rmSync(stagingDir, { recursive: true, force: true })
  mkdirSync(stagingDir, { recursive: true })

  stageNode(await nodeArchive())
  if (!args.includes('--skip-kernel-build')) buildKernel()
  const kernelVersion = stageKernel()

  const manifest = buildManifest({ kernelVersion, files: hashTree(stagingDir) })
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
