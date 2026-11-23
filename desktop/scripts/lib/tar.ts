/**
 * Reads the few files the runtime needs out of a tar archive held in memory.
 * Only regular files are returned; links and other entry types are never
 * materialised, so an archive cannot place anything outside what is asked for.
 */

const BLOCK = 512

export class TarError extends Error {
  override name = 'TarError'
}

function text(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length)
  const end = slice.indexOf(0)
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8')
}

function octal(block: Buffer, start: number, length: number, what: string): number {
  const raw = text(block, start, length).trim()
  if (!/^[0-7]*$/.test(raw)) throw new TarError(`tar: ${what} is not an octal number`)
  return raw === '' ? 0 : Number.parseInt(raw, 8)
}

function checksumMatches(block: Buffer): boolean {
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (block[i] ?? 0)
  return sum === octal(block, 148, 8, 'checksum')
}

function paxPath(data: Buffer): string | undefined {
  let offset = 0
  let path: string | undefined
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space === -1) break
    const length = Number.parseInt(data.subarray(offset, space).toString('utf8'), 10)
    if (!Number.isInteger(length) || length <= 0) throw new TarError('tar: malformed pax header')
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8')
    const equals = record.indexOf('=')
    if (equals !== -1 && record.slice(0, equals) === 'path') path = record.slice(equals + 1)
    offset += length
  }
  return path
}

/**
 * Returns the contents of the regular files named in `wanted` (exact archive
 * paths). Throws when the archive is malformed or a wanted file is absent.
 */
export function readTarFiles(archive: Buffer, wanted: readonly string[]): Map<string, Buffer> {
  const want = new Set(wanted)
  const found = new Map<string, Buffer>()
  let offset = 0
  let nameOverride: string | undefined

  while (offset + BLOCK <= archive.length) {
    const header = archive.subarray(offset, offset + BLOCK)
    if (header.every((byte) => byte === 0)) break
    if (!checksumMatches(header)) throw new TarError('tar: header checksum mismatch')

    const size = octal(header, 124, 12, 'size')
    const type = text(header, 156, 1)
    const dataStart = offset + BLOCK
    const dataEnd = dataStart + size
    if (dataEnd > archive.length) throw new TarError('tar: archive is truncated')
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK

    if (type === 'x') {
      nameOverride = paxPath(archive.subarray(dataStart, dataEnd)) ?? nameOverride
      continue
    }
    if (type === 'L') {
      nameOverride = text(archive, dataStart, size)
      continue
    }
    if (type === 'g') continue

    const prefix = text(header, 345, 155)
    const name =
      nameOverride ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100))
    nameOverride = undefined

    if ((type === '0' || type === '') && want.has(name)) {
      if (found.has(name)) throw new TarError(`tar: ${name} appears more than once`)
      found.set(name, Buffer.from(archive.subarray(dataStart, dataEnd)))
    }
  }

  for (const name of want) {
    if (!found.has(name)) throw new TarError(`tar: ${name} is not a regular file in the archive`)
  }
  return found
}
