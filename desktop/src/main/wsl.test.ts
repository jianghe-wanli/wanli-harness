import { describe, expect, it } from 'vitest'
import { buildWslenv, decodeWslOutput, isDistroName, parseDistroList, toWslPath } from './wsl.ts'

const utf16 = (text: string, bom = false): Buffer =>
  Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(text, 'utf16le')])

const LIST =
  '  NAME            STATE           VERSION\r\n* Ubuntu-22.04    Running         2\r\n  Debian          Stopped         1\r\n  docker-desktop  Stopped         2\r\n'

describe('decodeWslOutput', () => {
  it('decodes UTF-16LE without a byte order mark, as wsl.exe -l prints it', () => {
    expect(decodeWslOutput(utf16(LIST))).toBe(LIST)
  })

  it('decodes UTF-16LE with a byte order mark', () => {
    expect(decodeWslOutput(utf16('Ubuntu\r\n', true))).toBe('Ubuntu\r\n')
  })

  it('decodes a localized UTF-16LE header mixed with Latin names', () => {
    const text = '  名称      状态      版本\r\n* Ubuntu    Running   2\r\n'
    expect(decodeWslOutput(utf16(text))).toBe(text)
  })

  it('keeps UTF-8 output of a program inside the distribution', () => {
    expect(decodeWslOutput(Buffer.from('home=/home/江河\n', 'utf8'))).toBe('home=/home/江河\n')
    expect(decodeWslOutput(Buffer.from('\ufeffabc', 'utf8'))).toBe('abc')
  })

  it('returns an empty string for no output', () => {
    expect(decodeWslOutput(Buffer.alloc(0))).toBe('')
  })
})

describe('parseDistroList', () => {
  it('reads name, default mark, state and version', () => {
    expect(parseDistroList(LIST)).toEqual([
      { name: 'Ubuntu-22.04', isDefault: true, state: 'Running', version: 2 },
      { name: 'Debian', isDefault: false, state: 'Stopped', version: 1 },
      { name: 'docker-desktop', isDefault: false, state: 'Stopped', version: 2 },
    ])
  })

  it('skips a localized header and tolerates stray NULs', () => {
    const text = '  名称      状态      版本\r\n* Ubuntu\u0000    Running   2\r\n\r\n'
    expect(parseDistroList(text)).toEqual([
      { name: 'Ubuntu', isDefault: true, state: 'Running', version: 2 },
    ])
  })

  it('returns nothing for the "no distributions" message', () => {
    expect(
      parseDistroList(
        'Windows Subsystem for Linux has no installed distributions.\r\nUse wsl.exe --list --online\r\n',
      ),
    ).toEqual([])
  })

  it('leaves the version undefined when the column is not 1 or 2', () => {
    expect(parseDistroList('NAME STATE VERSION\n  Ubuntu Running x\n')[0]?.version).toBeUndefined()
  })
})

describe('isDistroName', () => {
  it('refuses names that could be read as options or contain separators', () => {
    expect(isDistroName('Ubuntu-22.04')).toBe(true)
    expect(isDistroName('-d')).toBe(false)
    expect(isDistroName('a b')).toBe(false)
    expect(isDistroName('')).toBe(false)
    expect(isDistroName(3)).toBe(false)
  })
})

describe('toWslPath', () => {
  it('maps drive paths to the automount', () => {
    expect(toWslPath('C:\\Users\\me\\proj', 'Ubuntu')).toBe('/mnt/c/Users/me/proj')
    expect(toWslPath('d:/work/a b/项目', 'Ubuntu')).toBe('/mnt/d/work/a b/项目')
    expect(toWslPath('C:\\', 'Ubuntu')).toBe('/mnt/c')
    expect(toWslPath('C:', 'Ubuntu')).toBe('/mnt/c')
    expect(toWslPath('\\\\?\\C:\\very\\long', 'Ubuntu')).toBe('/mnt/c/very/long')
  })

  it('maps paths inside the chosen distribution', () => {
    expect(toWslPath('\\\\wsl.localhost\\Ubuntu\\home\\me\\proj', 'Ubuntu')).toBe('/home/me/proj')
    expect(toWslPath('\\\\wsl$\\ubuntu\\home\\me', 'Ubuntu')).toBe('/home/me')
    expect(toWslPath('\\\\wsl.localhost\\Ubuntu', 'Ubuntu')).toBe('/')
    expect(toWslPath('\\\\?\\UNC\\wsl.localhost\\Ubuntu\\srv', 'Ubuntu')).toBe('/srv')
  })

  it('refuses a folder of another distribution', () => {
    expect(() => toWslPath('\\\\wsl$\\Debian\\home\\me', 'Ubuntu')).toThrow(/Debian/)
  })

  it('refuses network shares, relative paths, ".." and control characters', () => {
    expect(() => toWslPath('\\\\server\\share\\x', 'Ubuntu')).toThrow(/网络共享/)
    expect(() => toWslPath('proj\\x', 'Ubuntu')).toThrow(/网络共享/)
    expect(() => toWslPath('C:\\a\\..\\b', 'Ubuntu')).toThrow(/\.\./)
    expect(() => toWslPath('C:\\a\nb', 'Ubuntu')).toThrow(/不能使用的字符/)
  })
})

describe('buildWslenv', () => {
  it('adds the names untranslated', () => {
    expect(buildWslenv(undefined, ['A', 'B'])).toBe('A/u:B/u')
  })

  it('keeps what the user shares and replaces its own entries', () => {
    expect(buildWslenv('GOPATH/l:A/p:', ['A'])).toBe('GOPATH/l:A/u')
  })
})
