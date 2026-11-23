import { DesktopError } from './errors.ts'

/**
 * Decodes what `wsl.exe` printed. Its own messages (`-l`, errors) are
 * UTF-16LE unless `WSL_UTF8` is set; output of a program run inside the
 * distribution is passed through as the program wrote it (UTF-8).
 */
export function decodeWslOutput(bytes: Uint8Array): string {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le')
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8')
  }
  return looksLikeUtf16(buffer) ? buffer.toString('utf16le') : buffer.toString('utf8')
}

// UTF-8 text never contains NUL; UTF-16LE text of mostly Latin letters has one in every second byte.
function looksLikeUtf16(buffer: Buffer): boolean {
  if (buffer.length < 2 || buffer.length % 2 !== 0) return false
  const sample = buffer.subarray(0, 512)
  let nulAtOdd = 0
  let nulAtEven = 0
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] !== 0) continue
    if (i % 2 === 1) nulAtOdd++
    else nulAtEven++
  }
  return nulAtOdd > 0 && nulAtOdd > nulAtEven
}

export interface WslDistro {
  name: string
  /** Marked with `*` in the list. */
  isDefault: boolean
  /** `Running`, `Stopped`, ... as printed (not localized by `wsl.exe`). */
  state: string
  /** 1 or 2; `undefined` when the column could not be read. */
  version: number | undefined
}

const DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function isDistroName(value: unknown): value is string {
  return typeof value === 'string' && DISTRO_NAME.test(value)
}

/**
 * Parses `wsl.exe -l -v`. The header line is localized and skipped by
 * position; a row is `[*] <name> <state> <version>`.
 */
export function parseDistroList(text: string): WslDistro[] {
  const lines = text
    .replaceAll('\u0000', '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
  const distros: WslDistro[] = []
  for (const line of lines.slice(1)) {
    const isDefault = line.trimStart().startsWith('*')
    const fields = line.trimStart().replace(/^\*/, '').trim().split(/\s+/)
    if (fields.length < 3) continue
    const versionText = fields[fields.length - 1] ?? ''
    const state = fields[fields.length - 2] ?? ''
    const name = fields.slice(0, -2).join(' ')
    if (!isDistroName(name)) continue
    const version = /^[12]$/.test(versionText) ? Number(versionText) : undefined
    distros.push({ name, isDefault, state, version })
  }
  return distros
}

/**
 * Turns the folder a Windows user picked into the path the same folder has
 * inside `distro`. Drive paths map to the default automount (`/mnt/<letter>`);
 * `\\wsl.localhost\<distro>\...` and `\\wsl$\<distro>\...` map to the path
 * inside that distribution. Anything else is refused.
 */
export function toWslPath(windowsPath: string, distro: string): string {
  if (windowsPath.includes('\u0000') || /[\r\n]/.test(windowsPath)) {
    throw new DesktopError('bad_path', '文件夹路径里有不能使用的字符。')
  }
  let path = windowsPath
  // \\?\C:\x and \\?\UNC\server\share are long-path spellings of the forms below.
  if (/^\\\\\?\\UNC\\/i.test(path)) path = `\\\\${path.slice(8)}`
  else if (path.startsWith('\\\\?\\')) path = path.slice(4)

  const drive = /^([A-Za-z]):(?:[\\/]|$)/.exec(path)
  if (drive !== null) {
    const rest = segments(path.slice(2))
    return ['/mnt', (drive[1] ?? '').toLowerCase(), ...rest].join('/')
  }

  const unc = /^[\\/]{2}(wsl\.localhost|wsl\$)[\\/]([^\\/]+)(.*)$/i.exec(path)
  if (unc !== null) {
    const owner = unc[2] ?? ''
    if (owner.toLowerCase() !== distro.toLowerCase()) {
      throw new DesktopError(
        'bad_path',
        `这个文件夹在 WSL 发行版“${owner}”里，而 Wanli 运行在“${distro}”里。请选择“${distro}”里的文件夹，或在设置里更换发行版。`,
      )
    }
    const rest = segments(unc[3] ?? '')
    return `/${rest.join('/')}`
  }

  throw new DesktopError('bad_path', `“${windowsPath}”不在本地磁盘或 WSL 里，不支持网络共享路径。`)
}

function segments(rest: string): string[] {
  const parts = rest.split(/[\\/]+/).filter((part) => part !== '' && part !== '.')
  if (parts.includes('..')) {
    throw new DesktopError('bad_path', '文件夹路径里不能有“..”。')
  }
  return parts
}

/**
 * `WSLENV` that hands `names` to the distribution untranslated (`/u`: only
 * from Windows to WSL), keeping what the user already shares.
 */
export function buildWslenv(existing: string | undefined, names: readonly string[]): string {
  const wanted = new Set(names)
  const kept = (existing ?? '')
    .split(':')
    .filter((entry) => entry !== '' && !wanted.has(entry.split('/')[0] ?? ''))
  return [...kept, ...names.map((name) => `${name}/u`)].join(':')
}
