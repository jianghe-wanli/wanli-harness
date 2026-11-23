import { describe, expect, it } from 'vitest'
import { readTarFiles, TarError } from './tar.ts'

interface Entry {
  name: string
  prefix?: string
  type?: string
  data?: string | Buffer
  linkname?: string
}

function header(entry: Entry, size: number): Buffer {
  const block = Buffer.alloc(512)
  block.write(entry.name, 0, 100, 'utf8')
  block.write('0000644\0', 100, 'ascii')
  block.write('0000000\0', 108, 'ascii')
  block.write('0000000\0', 116, 'ascii')
  block.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii')
  block.write('00000000000\0', 136, 'ascii')
  block.write('        ', 148, 'ascii')
  block.write(entry.type ?? '0', 156, 'ascii')
  if (entry.linkname) block.write(entry.linkname, 157, 100, 'utf8')
  block.write('ustar\0' + '00', 257, 'ascii')
  if (entry.prefix) block.write(entry.prefix, 345, 155, 'utf8')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii')
  return block
}

function tar(entries: Entry[]): Buffer {
  const parts: Buffer[] = []
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? '')
    parts.push(header(entry, data.length), data)
    parts.push(Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  parts.push(Buffer.alloc(1024))
  return Buffer.concat(parts)
}

function pax(path: string): string {
  const body = ` path=${path}\n`
  let length = body.length + 1
  while (String(length).length + body.length !== length)
    length = String(length).length + body.length
  return `${length}${body}`
}

describe('readTarFiles', () => {
  it('returns only the files asked for', () => {
    const archive = tar([
      { name: 'node/', type: '5' },
      { name: 'node/bin/node', data: 'binary' },
      { name: 'node/README.md', data: 'readme' },
      { name: 'node/LICENSE', data: 'licence' },
    ])
    const files = readTarFiles(archive, ['node/bin/node', 'node/LICENSE'])
    expect([...files.keys()].sort()).toEqual(['node/LICENSE', 'node/bin/node'])
    expect(files.get('node/bin/node')?.toString()).toBe('binary')
  })

  it('keeps contents that span several blocks intact', () => {
    const data = Buffer.alloc(1300, 7)
    const archive = tar([
      { name: 'a', data },
      { name: 'b', data: 'after' },
    ])
    const files = readTarFiles(archive, ['a', 'b'])
    expect(files.get('a')?.equals(data)).toBe(true)
    expect(files.get('b')?.toString()).toBe('after')
  })

  it('joins the ustar prefix and honours pax and GNU long names', () => {
    const long = 'd/'.repeat(70) + 'file'
    const archive = tar([
      { name: 'bin/node', prefix: 'root', data: '1' },
      { name: 'PaxHeader', type: 'x', data: pax(long) },
      { name: 'short', data: '2' },
      { name: '././@LongLink', type: 'L', data: 'gnu/long/name\0' },
      { name: 'short2', data: '3' },
    ])
    const files = readTarFiles(archive, ['root/bin/node', long, 'gnu/long/name'])
    expect(files.get('root/bin/node')?.toString()).toBe('1')
    expect(files.get(long)?.toString()).toBe('2')
    expect(files.get('gnu/long/name')?.toString()).toBe('3')
  })

  it('refuses a wanted path that is a link rather than a file', () => {
    const archive = tar([{ name: 'node/bin/node', type: '2', linkname: '/bin/sh' }])
    expect(() => readTarFiles(archive, ['node/bin/node'])).toThrow(TarError)
  })

  it('refuses a missing file, a duplicate, a bad checksum and a truncated archive', () => {
    expect(() => readTarFiles(tar([{ name: 'a', data: 'x' }]), ['b'])).toThrow(/b is not a regular/)
    const twice = tar([
      { name: 'a', data: 'x' },
      { name: 'a', data: 'y' },
    ])
    expect(() => readTarFiles(twice, ['a'])).toThrow(/more than once/)
    const corrupt = tar([{ name: 'a', data: 'x' }])
    corrupt[0] = 0x62
    expect(() => readTarFiles(corrupt, ['a'])).toThrow(/checksum/)
    const cut = tar([{ name: 'a', data: Buffer.alloc(2000, 1) }]).subarray(0, 1024)
    expect(() => readTarFiles(cut, ['a'])).toThrow(/truncated/)
  })
})
