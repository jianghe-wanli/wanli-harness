import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { release } from 'node:os'
import { isAbsolute, join } from 'node:path'

/**
 * What a WSL host exposes that lets a Linux process start Windows programs:
 * executing a Windows binary makes the kernel (binfmt_misc) run WSL's `/init`,
 * which asks the session's interop server, a unix socket below `interopDir`,
 * to start the program on Windows as the user, outside any Linux sandbox.
 */
export interface WslHost {
  /** Directory holding the interop sockets (`/run/WSL`). */
  interopDir: string
  /** Windows programs found on this host, used to check that they cannot be started. */
  windowsExecutables: string[]
  /** Candidates that exist but could not be read, so nothing is known about them. */
  uninspected?: string[]
  /** Mount points of the Windows drives (`/mnt/c`), hidden in the sandbox. */
  drives?: string[]
  /** Set when the mount table could not be read, so the drives are not known. */
  drivesUnknown?: string
}

/** Where WSL is detected from; every field is injectable for tests. */
export interface WslSources {
  /** Mounted binfmt_misc directory. */
  binfmtDir?: string
  /** Kernel version strings. */
  kernel?: string[]
  interopDir?: string
  /** A file in /proc/mounts format. */
  mountsFile?: string
}

const BINFMT_DIR = '/proc/sys/fs/binfmt_misc'
const INTEROP_DIR = '/run/WSL'
const WINDOWS_FILESYSTEMS = new Set(['9p', 'drvfs', 'virtiofs'])
const MAX_EXECUTABLES = 3
/** WSL mounts its GPU drivers and libraries here over 9p; Linux programs load them, and they are not a drive. */
const WSL_SYSTEM_DIR = '/usr/lib/wsl'

/** Variables that point at, or configure, the interop channel. */
export const INTEROP_ENV = ['WSL_INTEROP', 'WSLENV']

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function listNames(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/**
 * Whether `path` is a regular file with the `MZ` magic that the interop
 * handler is registered for; `unknown` when it exists but cannot be read.
 */
function windowsProgram(path: string): 'yes' | 'no' | 'unknown' {
  try {
    if (!statSync(path).isFile()) return 'no'
    const fd = openSync(path, 'r')
    try {
      const magic = Buffer.alloc(2)
      return readSync(fd, magic, 0, 2, 0) === 2 && magic.toString('latin1') === 'MZ' ? 'yes' : 'no'
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'no' : 'unknown'
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Mount points of Windows drives listed in a /proc/mounts style table: every mount of a
 * filesystem type WSL shares Windows files over, except WSL's own system directory. A share
 * that is not recognised counts as a drive, which only hides more.
 */
export function windowsMounts(table: string): string[] {
  const found: string[] = []
  for (const line of table.split('\n')) {
    const [, target, type] = line.split(' ')
    if (target === undefined || type === undefined || !WINDOWS_FILESYSTEMS.has(type)) continue
    const path = target.replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(parseInt(octal, 8)),
    )
    if (!isAbsolute(path) || path === '/') continue
    if (path === WSL_SYSTEM_DIR || path.startsWith(`${WSL_SYSTEM_DIR}/`)) continue
    if (!found.includes(path)) found.push(path)
  }
  return found
}

/**
 * Only the system directory of a mounted Windows drive is searched. `PATH`
 * is not: the probe starts what is found here before anything was approved,
 * and a `PATH` entry can point into the project.
 */
function findWindowsExecutables(drives: string[]): { found: string[]; uninspected: string[] } {
  const found: string[] = []
  const uninspected: string[] = []
  for (const mount of drives) {
    if (found.length >= MAX_EXECUTABLES) break
    const candidate = join(mount, 'Windows', 'System32', 'cmd.exe')
    if (found.includes(candidate) || uninspected.includes(candidate)) continue
    const kind = windowsProgram(candidate)
    if (kind === 'yes') found.push(candidate)
    else if (kind === 'unknown') uninspected.push(candidate)
  }
  return { found, uninspected }
}

/**
 * Describes the WSL host this process runs on, or returns undefined when it
 * is not WSL. Any single sign is enough: a wrong "yes" only hides one more
 * directory, a wrong "no" would leave the escape open.
 */
export function detectWsl(sources: WslSources = {}): WslHost | undefined {
  const interopDir = sources.interopDir ?? INTEROP_DIR
  const kernel = sources.kernel ?? [
    release(),
    readText('/proc/sys/kernel/osrelease'),
    readText('/proc/version'),
  ]
  const isWsl =
    listNames(sources.binfmtDir ?? BINFMT_DIR).some((name) => name.startsWith('WSLInterop')) ||
    kernel.some((text) => /microsoft/i.test(text)) ||
    isDir(interopDir)
  if (!isWsl) return undefined
  const mounted = readDrives(sources.mountsFile)
  const { found, uninspected } = findWindowsExecutables(mounted.drives ?? [])
  return {
    interopDir,
    windowsExecutables: found,
    ...(uninspected.length > 0 ? { uninspected } : {}),
    ...mounted,
  }
}

/** The Windows drives mounted right now, or why they could not be listed. */
export function readDrives(mountsFile = '/proc/mounts'): Pick<WslHost, 'drives' | 'drivesUnknown'> {
  try {
    const drives = windowsMounts(readFileSync(mountsFile, 'utf8'))
    return drives.length > 0 ? { drives } : {}
  } catch (error) {
    return {
      drivesUnknown: `${mountsFile}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/** `env` without the variables that lead to the interop channel. */
export function withoutInteropEnv(env: Record<string, string>): Record<string, string> {
  const result = { ...env }
  for (const name of INTEROP_ENV) delete result[name]
  return result
}

/**
 * Runs inside the sandbox as `bash -c SCRIPT bash <interopDir> <exe>...` and
 * exits 0 only when the interop channel is out of reach: no interop variable,
 * nothing visible in the interop directory, and no Windows program starts.
 * On failure it prints one line saying what was reachable.
 */
export const INTEROP_CHECK_SCRIPT = `
dir=$1; shift
for name in ${INTEROP_ENV.join(' ')}; do
  if [ -n "\${!name+set}" ]; then echo "$name is set inside the sandbox"; exit 1; fi
done
if [ -e "$dir" ] || [ -L "$dir" ]; then
  if [ -L "$dir" ] || [ ! -d "$dir" ] || [ ! -r "$dir" ] || [ ! -x "$dir" ]; then
    echo "$dir could not be inspected inside the sandbox"; exit 1
  fi
  shopt -s nullglob dotglob
  entries=("$dir"/*)
  if [ "\${#entries[@]}" -ne 0 ]; then echo "$dir is visible inside the sandbox"; exit 1; fi
fi
for exe in "$@"; do
  if "$exe" /c exit 0 >/dev/null 2>&1 </dev/null; then
    echo "$exe started from inside the sandbox"; exit 1
  fi
done
exit 0
`
