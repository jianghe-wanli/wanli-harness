// electron-builder hook: the packed app must carry a runtime that matches its manifest.
import { join } from 'node:path'
import { verifyRuntime } from './lib/runtime.ts'

/** @param {{ appOutDir: string, electronPlatformName: string }} context */
export default async function afterPack(context) {
  if (context.electronPlatformName === 'darwin') {
    throw new Error('packaging for macOS is not set up')
  }
  const manifest = verifyRuntime(join(context.appOutDir, 'resources', 'runtime'))
  console.log(`  • runtime ${manifest.version} verified in the packed app`)
}
