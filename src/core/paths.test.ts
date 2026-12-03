import { describe, expect, it } from 'vitest'
import {
  isNetworkPath,
  isPathUnder,
  pathKey,
  pathProblem,
  samePath,
  stripLongPathPrefix,
  toGlobPath,
} from './paths.ts'

describe('pathProblem', () => {
  it('refuses a NUL byte on every platform', () => {
    expect(pathProblem('a\0b', 'posix')).toMatch(/NUL/)
    expect(pathProblem('C:\\a\0b', 'win32')).toMatch(/NUL/)
  })

  it('accepts on POSIX what is only special on Windows', () => {
    for (const path of ['/p/NUL', '/p/a:b', '/p/config.', '/p/trailing ', '//./x', 'C:foo']) {
      expect(pathProblem(path, 'posix'), path).toBeUndefined()
    }
  })

  it('accepts plain Windows paths', () => {
    for (const path of [
      'C:\\Users\\me\\file.txt',
      'c:/Users/me/file.txt',
      'src\\a.ts',
      '.\\a\\..\\b',
      '..\\sibling',
      '~\\notes.md',
      '.git\\config',
      'console.log',
      'nulls.txt',
      'a b\\c.d.e',
    ]) {
      expect(pathProblem(path, 'win32'), path).toBeUndefined()
    }
  })

  it.each([
    ['C:\\p\\.git\\config::$DATA', /alternate data stream/],
    ['.git\\config:evil', /alternate data stream/],
    ['.git:stream\\config', /alternate data stream/],
    ['.git\\config.', /dot or a space/],
    ['.git\\config ', /dot or a space/],
    ['.git.\\config', /dot or a space/],
    ['.git \\config', /dot or a space/],
    ['C:\\p\\a...\\b', /dot or a space/],
    ['\\\\.\\C:\\p\\file', /device namespace/],
    ['\\\\.\\PhysicalDrive0', /device namespace/],
    ['//./pipe/x', /device namespace/],
    ['\\\\?\\Volume{0000}\\file', /device namespace/],
    ['\\\\?\\UNC\\server\\share\\f', /device namespace/],
    ['\\??\\C:\\file', /device namespace/],
    ['NUL', /reserved device name/],
    ['C:\\p\\nul.txt', /reserved device name/],
    ['C:\\p\\CON', /reserved device name/],
    ['C:\\p\\com1.log', /reserved device name/],
    ['C:\\p\\LPT9\\x', /reserved device name/],
    ['C:\\p\\aux .txt', /reserved device name/],
    ['C:\\p\\CONIN$', /reserved device name/],
    ['C:file.txt', /drive-relative/],
    ['C:', /drive-relative/],
    ['c:..\\x', /drive-relative/],
    ['\\Windows\\system32', /no drive letter/],
    ['/etc/passwd', /no drive letter/],
    ['\\\\localhost\\C$\\p\\.git\\config', /network \(UNC\) path/],
    ['\\\\server\\share\\dir\\file', /network \(UNC\) path; copy the file into the project or map/],
    ['//server/share/file', /network \(UNC\) path/],
    ['\\\\server@SSL\\DavWWWRoot\\file', /network \(UNC\) path/],
    ['\\\\?\\UNC\\server\\share\\file', /device namespace/],
  ])('refuses %s on Windows', (path, why) => {
    expect(pathProblem(path, 'win32')).toMatch(why)
  })

  it('judges a long-path spelling by the path it names', () => {
    expect(stripLongPathPrefix('\\\\?\\C:\\p\\file', 'win32')).toBe('C:\\p\\file')
    expect(stripLongPathPrefix('\\\\?\\C:\\p\\file', 'posix')).toBe('\\\\?\\C:\\p\\file')
    expect(pathProblem('\\\\?\\C:\\p\\file', 'win32')).toBeUndefined()
    expect(pathProblem('\\\\?\\C:\\p\\file.', 'win32')).toMatch(/dot or a space/)
  })
})

describe('path keys', () => {
  it('leaves POSIX paths alone: case and backslashes are significant there', () => {
    expect(pathKey('/P/.GIT\\config', 'posix')).toBe('/P/.GIT\\config')
    expect(samePath('/p/a', '/P/a', 'posix')).toBe(false)
    expect(isPathUnder('/p/ab', '/p/a', 'posix')).toBe(false)
    expect(isPathUnder('/p/a/b', '/p/a', 'posix')).toBe(true)
    expect(isPathUnder('/p', '/', 'posix')).toBe(true)
    expect(toGlobPath('/p/a\\b', 'posix')).toBe('/p/a\\b')
  })

  it('folds case, separators and drive letters on Windows', () => {
    expect(pathKey('C:\\Proj\\.GIT\\Config', 'win32')).toBe('c:/proj/.git/config')
    expect(samePath('C:\\Proj\\a.txt', 'c:/proj/A.TXT', 'win32')).toBe(true)
    expect(samePath('C:\\Proj\\', 'c:/proj', 'win32')).toBe(true)
    expect(pathKey('C:\\', 'win32')).toBe('c:/')
    expect(samePath('C:\\a', 'D:\\a', 'win32')).toBe(false)
    expect(toGlobPath('C:\\p\\a', 'win32')).toBe('C:/p/a')
  })

  it('tests containment on whole segments', () => {
    expect(isPathUnder('c:/PROJ/src/a.ts', 'C:\\Proj', 'win32')).toBe(true)
    expect(isPathUnder('C:\\Proj', 'C:\\Proj\\', 'win32')).toBe(true)
    expect(isPathUnder('C:\\Project2\\a', 'C:\\Proj', 'win32')).toBe(false)
    expect(isPathUnder('C:\\Proj', 'C:\\', 'win32')).toBe(true)
    expect(isPathUnder('D:\\Proj', 'C:\\', 'win32')).toBe(false)
  })
})

describe('isNetworkPath', () => {
  it.each([
    '\\\\server\\share\\file',
    '//server/share/file',
    '\\/server/share',
    '\\\\server@SSL\\DavWWWRoot\\file',
    '\\\\?\\UNC\\server\\share\\file',
    '\\\\.\\UNC\\server\\share\\file',
    '\\??\\UNC\\server\\share\\file',
    '\\\\?\\GLOBALROOT\\Device\\Mup\\server\\share',
  ])('knows %s could reach another machine', (path) => {
    expect(isNetworkPath(path, 'win32')).toBe(true)
  })

  it('leaves local paths and POSIX alone', () => {
    for (const path of ['C:\\p\\file', 'c:/p/file', '\\\\?\\C:\\p\\file', 'src\\a.ts', '\\dir']) {
      expect(isNetworkPath(path, 'win32'), path).toBe(false)
    }
    expect(isNetworkPath('//server/share', 'posix')).toBe(false)
  })
})
