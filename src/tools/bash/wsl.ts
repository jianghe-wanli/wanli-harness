import { readFileSync, readdirSync, statSync } from 'node:fs'
import { release } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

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
  /** `PATH` that Windows directories may have been appended to. */
  pathVar?: string
}

const BINFMT_DIR = '/proc/sys/fs/binfmt_misc'
const INTEROP_DIR = '/run/WSL'
const WINDOWS_FILESYSTEMS = new Set(['9p', 'drvfs', 'virtiofs'])
const MAX_EXECUTABLES = 3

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

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Mount points of Windows drives listed in a /proc/mounts style table. */
function windowsMounts(table: string): string[] {
  const found: string[] = []
  for (const line of table.split('\n')) {
    const [, target, type] = line.split(' ')
    if (target === undefined || type === undefined || !WINDOWS_FILESYSTEMS.has(type)) continue
    const path = target.replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(parseInt(octal, 8)),
    )
    if (isAbsolute(path)) found.push(path)
  }
  return found
}

function findWindowsExecutables(sources: WslSources): string[] {
  const candidates: string[] = []
  for (const dir of (sources.pathVar ?? '').split(delimiter)) {
    if (dir !== '' && isAbsolute(dir)) candidates.push(join(dir, 'cmd.exe'))
  }
  for (const mount of windowsMounts(readText(sources.mountsFile ?? '/proc/mounts'))) {
    candidates.push(join(mount, 'Windows', 'System32', 'cmd.exe'))
  }
  const found: string[] = []
  for (const candidate of candidates) {
    if (found.length >= MAX_EXECUTABLES) break
    if (!found.includes(candidate) && isFile(candidate)) found.push(candidate)
  }
  return found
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
  return { interopDir, windowsExecutables: findWindowsExecutables(sources) }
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
