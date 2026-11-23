/**
 * Verifies a runtime directory against its manifest and, on a host that can
 * execute it, starts the bundled kernel with the bundled Node.
 *
 *   node scripts/verify-runtime.ts [directory] [--require-run]
 *
 * The directory defaults to `release/runtime`. `--require-run` fails when the
 * host cannot execute the bundled binary instead of skipping that part.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyRuntime } from './lib/runtime.ts'
import { smokeTest } from './lib/smoke.ts'

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

try {
  const args = process.argv.slice(2)
  const requireRun = args.includes('--require-run')
  const positional = args.filter((arg) => arg !== '--require-run')
  if (positional.length > 1 || positional.some((arg) => arg.startsWith('--'))) {
    throw new Error('usage: verify-runtime.ts [directory] [--require-run]')
  }
  const root = resolve(positional[0] ?? resolve(desktopDir, 'release/runtime'))
  const manifest = verifyRuntime(root)
  const count = Object.keys(manifest.files).length
  process.stdout.write(
    `[runtime] ${root}: ${manifest.version}, ${count} files match the manifest\n`,
  )
  const ran = smokeTest(root, manifest)
  if (!ran && requireRun) throw new Error('this host cannot execute the bundled Node')
  process.stdout.write(
    ran
      ? `[runtime] bundled Node ${manifest.node.version} starts ${manifest.kernel.entry}\n`
      : '[runtime] bundled Node not started on this host\n',
  )
} catch (error) {
  process.stderr.write(`[runtime] ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
