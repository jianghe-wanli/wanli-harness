// electron-builder hook, run on the unpacked app before the installer is made.
import { chmodSync, existsSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launcherTarget, linuxLauncher } from './lib/launcher.ts'
import { verifyRuntime } from './lib/runtime.ts'

/** @param {{ appOutDir: string, electronPlatformName: string, packager: { executableName: string } }} context */
export default async function afterPack(context) {
  const platform = context.electronPlatformName
  if (platform !== 'linux' && platform !== 'win32') {
    throw new Error(`packaging for ${platform} is not set up`)
  }

  // The packed app must carry a runtime that matches its manifest.
  const manifest = verifyRuntime(join(context.appOutDir, 'resources', 'runtime'))
  console.log(`  • runtime ${manifest.version} verified in the packed app`)

  if (platform === 'linux') {
    const name = context.packager.executableName
    const executable = join(context.appOutDir, name)
    const target = join(context.appOutDir, launcherTarget(name))
    if (!existsSync(executable) || existsSync(target)) {
      throw new Error(`cannot install the launcher: unexpected layout in ${context.appOutDir}`)
    }
    renameSync(executable, target)
    writeFileSync(executable, linuxLauncher(name))
    chmodSync(executable, 0o755)
    console.log(`  • launcher installed: ${name} refuses to start without the Chromium sandbox`)
  }
}
