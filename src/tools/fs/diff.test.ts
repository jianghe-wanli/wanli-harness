import { describe, expect, it } from 'vitest'
import { diffStats, invisibleChange, truncateDiff, unifiedDiff } from './diff.ts'

const labels = { oldLabel: 'a/f', newLabel: 'b/f' }
const lines = (count: number): string[] => Array.from({ length: count }, (_, i) => `line ${i + 1}`)

describe('unifiedDiff', () => {
  it('is empty for identical texts', () => {
    expect(unifiedDiff('a\nb\n', 'a\nb\n', labels)).toBe('')
  })

  it('splits distant changes into hunks with correct line ranges', () => {
    const before = lines(30)
    const after = [...before]
    after[2] = 'changed 3'
    after.splice(24, 1)
    const diff = unifiedDiff(before.join('\n'), after.join('\n'), { ...labels, context: 1 })
    expect(diff).toBe(
      [
        '--- a/f',
        '+++ b/f',
        '@@ -2,3 +2,3 @@',
        ' line 2',
        '-line 3',
        '+changed 3',
        ' line 4',
        '@@ -24,3 +24,2 @@',
        ' line 24',
        '-line 25',
        ' line 26',
      ].join('\n'),
    )
  })

  it('handles pure insertions and deletions', () => {
    expect(unifiedDiff('a\n', 'a\nb\n', { ...labels, context: 0 })).toContain('@@ -1,0 +2,1 @@\n+b')
    expect(unifiedDiff('a\nb\n', 'a\n', { ...labels, context: 0 })).toContain('@@ -2,1 +1,0 @@\n-b')
  })

  it('still produces a valid diff when the texts are too large to align', () => {
    const before = lines(3000).join('\n')
    const after = lines(3000)
      .map((line) => `${line}!`)
      .join('\n')
    expect(diffStats(before, after)).toEqual({ added: 3000, removed: 3000 })
  })
})

describe('invisibleChange', () => {
  it('names what differs between texts with equal lines', () => {
    expect(unifiedDiff('a\nb', 'a\nb\n', labels)).toBe('')
    expect(invisibleChange('a\nb', 'a\nb\n')).toBe('a final newline is added')
    expect(invisibleChange('a\nb\n', 'a\nb')).toBe('the final newline is removed')
    expect(invisibleChange('a\r\nb\r\n', 'a\nb\n')).toBe('line endings change from CRLF to LF')
    expect(invisibleChange('a\nb\n', 'a\nb\n')).toBeUndefined()
  })
})

describe('truncateDiff', () => {
  it('keeps the first lines and reports how many were dropped', () => {
    expect(truncateDiff('a\nb\nc\nd', 2)).toBe('a\nb\n[... 2 more diff lines ...]')
  })
})
