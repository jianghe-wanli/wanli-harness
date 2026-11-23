import { expect, test } from 'vitest'
import { parseDiff } from './diff.ts'

test('numbers lines, counts changes and marks the changed range of a paired line', () => {
  const diff = parseDiff(
    [
      '--- a/x.js',
      '+++ b/x.js',
      '@@ -4,3 +4,3 @@',
      ' keep',
      '-  return amount - percent',
      '+  return amount * (1 - percent / 100)',
      ' end',
    ].join('\n'),
  )
  expect(diff.added).toBe(1)
  expect(diff.removed).toBe(1)
  expect(diff.lines.map((l) => l.kind)).toEqual(['hunk', 'ctx', 'del', 'add', 'ctx'])
  const [, keep, del, add, end] = diff.lines
  expect(keep).toMatchObject({ oldNo: 4, newNo: 4 })
  expect(del).toMatchObject({ oldNo: 5, text: '  return amount - percent' })
  expect(add).toMatchObject({ newNo: 5 })
  expect(end).toMatchObject({ oldNo: 6, newNo: 6 })
  if (del?.kind !== 'del' || add?.kind !== 'add') throw new Error('unexpected kinds')
  expect(del.text.slice(...(del.mark ?? [0, 0]))).toBe('- percent')
  expect(add.text.slice(...(add.mark ?? [0, 0]))).toBe('* (1 - percent / 100)')
})

test('text that is not a diff yields nothing to show', () => {
  expect(parseDiff('')).toEqual({ lines: [], added: 0, removed: 0 })
  expect(parseDiff('hello\nworld').added).toBe(0)
})
