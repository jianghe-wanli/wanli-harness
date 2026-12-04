import { spawnSync } from 'node:child_process'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { RuntimeError } from './runtime.ts'
import type { RuntimeManifest } from './runtime.ts'

/**
 * Starts the bundled kernel with the bundled Node and checks it answers
 * `--version` and `--help`. Returns false, without running anything, on a
 * host that cannot execute the bundled binary.
 */
export function smokeTest(root: string, manifest: RuntimeManifest): boolean {
  const windows = manifest.node.platform === 'win32'
  // Windows on ARM runs x64 programs too.
  const runs =
    process.platform === manifest.node.platform &&
    (process.arch === manifest.node.arch ||
      (windows && process.arch === 'arm64' && manifest.node.arch === 'x64'))
  if (!runs) return false
  // Node on Windows does not start without knowing where the system is.
  const env: NodeJS.ProcessEnv = windows ? { SystemRoot: process.env.SystemRoot } : {}
  for (const path of manifest.executables) chmodSync(join(root, path), 0o755)
  const node = join(root, manifest.node.binary)
  const entry = join(root, manifest.kernel.entry)
  // An empty environment proves the runtime needs nothing from the host's Node or npm.
  const run = (args: string[]): string => {
    const result = spawnSync(node, [entry, ...args], { encoding: 'utf8', env, timeout: 30_000 })
    if (result.error)
      throw new RuntimeError(`could not start the bundled Node: ${result.error.message}`)
    if (result.status !== 0) {
      throw new RuntimeError(
        `bundled kernel exited with ${result.status} for ${args.join(' ')}: ${result.stderr.trim()}`,
      )
    }
    return result.stdout
  }
  const nodeVersion = spawnSync(node, ['--version'], { encoding: 'utf8', env }).stdout?.trim()
  if (nodeVersion !== `v${manifest.node.version}`) {
    throw new RuntimeError(
      `bundled Node reports ${nodeVersion}, manifest says ${manifest.node.version}`,
    )
  }
  const version = run(['--version']).trim()
  if (!version.endsWith(` ${manifest.kernel.version}`)) {
    throw new RuntimeError(
      `bundled kernel reports "${version}", manifest says ${manifest.kernel.version}`,
    )
  }
  if (!run(['--help']).includes('--version')) {
    throw new RuntimeError('bundled kernel printed no usage for --help')
  }
  if (windows) {
    // The kernel finds the SDK by name from its own directory, and the SDK finds its native library.
    const probe = spawnSync(
      node,
      [
        '--input-type=module',
        '-e',
        "const sdk = await import('@microsoft/mxc-sdk/v1'); if (typeof sdk.spawn !== 'function') throw new Error('no spawn()')",
      ],
      { encoding: 'utf8', env, cwd: join(root, 'kernel'), timeout: 30_000 },
    )
    if (probe.status !== 0) {
      throw new RuntimeError(`bundled kernel cannot load the MXC SDK: ${probe.stderr.trim()}`)
    }
  }
  return true
}
