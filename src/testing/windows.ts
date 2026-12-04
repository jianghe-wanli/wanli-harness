import { execFileSync } from 'node:child_process'
import { symlinkSync } from 'node:fs'
import { parse } from 'node:path'
import { errorMessage } from '../core/errors.ts'

/** A host that does not resolve; nothing may ever try to reach it. */
export const REMOTE_HOST = 'wanli-attacker.invalid'

/** A share on `REMOTE_HOST`, in the spelling the host platform uses for a link target. */
export const REMOTE_TARGET = `\\\\${REMOTE_HOST}\\share\\dir`

/**
 * Creates a link without looking at its target (the type is given, so Node
 * does not stat it). Returns why not when the host forbids creating links.
 */
export function tryLink(
  target: string,
  path: string,
  type: 'file' | 'dir' | 'junction',
): string | undefined {
  try {
    symlinkSync(target, path, type)
    return undefined
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES') {
      return `this host does not let the test create a ${type} link (${code})`
    }
    throw error
  }
}

/** A drive letter mapped to a local directory through the loopback share, or why it could not be. */
export function tryMapDrive(dir: string): { root: string; unmap(): void } | string {
  if (process.platform !== 'win32') return 'mapped drives exist only on Windows'
  const { root } = parse(dir)
  const letter = /^([A-Za-z]):[\\/]$/.exec(root)?.[1]
  if (letter === undefined) return `${dir} is not on a lettered drive`
  const share = `\\\\localhost\\${letter}$\\${dir.slice(root.length)}`
  let output: string
  try {
    output = execFileSync('net.exe', ['use', '*', share], { encoding: 'utf8', stdio: 'pipe' })
  } catch (error) {
    return `net use could not map ${share} on this host: ${errorMessage(error)}`
  }
  const mapped = /\b([A-Za-z]):/.exec(output)?.[1]
  if (mapped === undefined) return `net use did not say which drive it mapped: ${output.trim()}`
  return {
    root: `${mapped.toUpperCase()}:\\`,
    unmap() {
      execFileSync('net.exe', ['use', `${mapped}:`, '/delete', '/y'], { stdio: 'pipe' })
    },
  }
}

/** Makes an empty NTFS directory case-sensitive, or says why this host cannot. */
export function tryCaseSensitive(dir: string): string | undefined {
  if (process.platform !== 'win32') return 'per-directory case sensitivity exists only on Windows'
  try {
    execFileSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', dir, 'enable'], { stdio: 'pipe' })
    return undefined
  } catch (error) {
    const said = (error as { stdout?: Buffer }).stdout?.toString().trim()
    return `fsutil could not make a directory case-sensitive on this host: ${said || errorMessage(error)}`
  }
}
