import { splitLines } from './text.ts'

type Op = { kind: ' ' | '-' | '+'; line: string }

const MAX_LCS_CELLS = 4_000_000

export interface DiffOptions {
  oldLabel: string
  newLabel: string
  context?: number
}

export interface DiffStats {
  added: number
  removed: number
}

function diffOps(a: string[], b: string[]): Op[] {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }

  const ops: Op[] = []
  for (let i = 0; i < start; i += 1) ops.push({ kind: ' ', line: a[i]! })
  for (const op of middleOps(a.slice(start, endA), b.slice(start, endB))) ops.push(op)
  for (let i = endA; i < a.length; i += 1) ops.push({ kind: ' ', line: a[i]! })
  return ops
}

function middleOps(a: string[], b: string[]): Op[] {
  const n = a.length
  const m = b.length
  const replaceAll = (): Op[] =>
    a.map((line): Op => ({ kind: '-', line })).concat(b.map((line): Op => ({ kind: '+', line })))
  if (n === 0 || m === 0 || n * m > MAX_LCS_CELLS) return replaceAll()

  const width = m + 1
  const table = new Uint32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!)
    }
  }

  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: ' ', line: a[i]! })
      i += 1
      j += 1
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
      ops.push({ kind: '-', line: a[i]! })
      i += 1
    } else {
      ops.push({ kind: '+', line: b[j]! })
      j += 1
    }
  }
  for (; i < n; i += 1) ops.push({ kind: '-', line: a[i]! })
  for (; j < m; j += 1) ops.push({ kind: '+', line: b[j]! })
  return ops
}

/**
 * Line-based unified diff. Returns an empty string when the lines are equal;
 * `invisibleChange` names what can still differ then.
 */
export function unifiedDiff(oldText: string, newText: string, options: DiffOptions): string {
  const context = options.context ?? 3
  const ops = diffOps(splitLines(oldText), splitLines(newText))
  const changed = ops.flatMap((op, index) => (op.kind === ' ' ? [] : [index]))
  if (changed.length === 0) return ''

  const oldLineAt: number[] = []
  const newLineAt: number[] = []
  let oldLine = 1
  let newLine = 1
  for (const op of ops) {
    oldLineAt.push(oldLine)
    newLineAt.push(newLine)
    if (op.kind !== '+') oldLine += 1
    if (op.kind !== '-') newLine += 1
  }

  const out = [`--- ${options.oldLabel}`, `+++ ${options.newLabel}`]
  let index = 0
  while (index < changed.length) {
    const from = Math.max(0, changed[index]! - context)
    let last = changed[index]!
    while (index + 1 < changed.length && changed[index + 1]! - last <= context * 2) {
      index += 1
      last = changed[index]!
    }
    index += 1
    const to = Math.min(ops.length, last + context + 1)
    const hunk = ops.slice(from, to)
    const oldCount = hunk.filter((op) => op.kind !== '+').length
    const newCount = hunk.filter((op) => op.kind !== '-').length
    const oldStart = oldCount === 0 ? oldLineAt[from]! - 1 : oldLineAt[from]!
    const newStart = newCount === 0 ? newLineAt[from]! - 1 : newLineAt[from]!
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (const op of hunk) out.push(op.kind + op.line)
  }
  return out.join('\n')
}

export function diffStats(oldText: string, newText: string): DiffStats {
  const ops = diffOps(splitLines(oldText), splitLines(newText))
  return {
    added: ops.filter((op) => op.kind === '+').length,
    removed: ops.filter((op) => op.kind === '-').length,
  }
}

export function truncateDiff(diff: string, maxLines: number, maxLineChars = 300): string {
  const lines = diff.split('\n')
  const kept = lines
    .slice(0, maxLines)
    .map((line) => (line.length > maxLineChars ? `${line.slice(0, maxLineChars)}…` : line))
  if (lines.length > maxLines) kept.push(`[... ${lines.length - maxLines} more diff lines ...]`)
  return kept.join('\n')
}

/** What differs between two texts whose lines are equal, or `undefined` when nothing does. */
export function invisibleChange(oldText: string, newText: string): string | undefined {
  if (oldText === newText) return undefined
  const changes: string[] = []
  const lineEnding = (text: string): string => (text.includes('\r\n') ? 'CRLF' : 'LF')
  if (lineEnding(oldText) !== lineEnding(newText)) {
    changes.push(`line endings change from ${lineEnding(oldText)} to ${lineEnding(newText)}`)
  }
  if (oldText.endsWith('\n') !== newText.endsWith('\n')) {
    changes.push(
      newText.endsWith('\n') ? 'a final newline is added' : 'the final newline is removed',
    )
  }
  return changes.length > 0 ? changes.join('; ') : 'whitespace at line ends changes'
}
