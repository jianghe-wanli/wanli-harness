// electron-builder hook, run on the unpacked app before the installer is made.
import { chmodSync, existsSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launcherTarget, linuxLauncher } from './lib/launcher.ts'
import { verifyRuntime } from './lib/runtime.ts'

/** @param {{ appOutDir: string, electronPlatformName: string, packager: { executableName: string, addElectronFuses: Function, generateFuseConfig: Function } }} context */
export default async function afterPack(context) {
  const platform = context.electronPlatformName
  if (platform !== 'linux' && platform !== 'win32') {
    throw new Error(`packaging for ${platform} is not set up`)
  }

  // The packed app must carry a runtime that matches its manifest.
  const manifest = verifyRuntime(join(context.appOutDir, 'resources', 'runtime'))
  console.log(`  • runtime ${manifest.version} verified in the packed app`)
  if (platform === 'win32') {
    const native = verifyRuntime(join(context.appOutDir, 'resources', 'runtime-win'))
    if (native.node.platform !== 'win32')
      throw new Error('runtime-win does not carry a Windows Node')
    console.log(`  • native Windows runtime ${native.version} verified in the packed app`)
  }

  // Before the Linux launcher takes the executable's name: the fuses live in the Electron binary.
  // Node's own switches open a debugger before any code of the app runs, so they are turned off
  // in the binary; a debugger in the main process could approve calls and read the stored key.
  await context.packager.addElectronFuses(
    context,
    await context.packager.generateFuseConfig({
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
    }),
  )
  console.log('  • fuses set: no Node debugger, NODE_OPTIONS or run-as-node in the packed app')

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
