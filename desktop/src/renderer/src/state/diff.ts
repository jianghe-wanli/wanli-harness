/** One rendered line of a unified diff. */
export type DiffLine =
  | { kind: 'hunk'; text: string }
  | { kind: 'note'; text: string }
  | {
      kind: 'ctx' | 'add' | 'del'
      text: string
      oldNo?: number
      newNo?: number
      /** Character range of `text` that differs from its paired line. */
      mark?: [number, number]
    }

export interface ParsedDiff {
  lines: DiffLine[]
  added: number
  removed: number
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

/** Parses the unified diff the fs tools produce. Text it does not understand becomes notes. */
export function parseDiff(text: string): ParsedDiff {
  const lines: DiffLine[] = []
  let added = 0
  let removed = 0
  let oldNo = 0
  let newNo = 0
  let inHunk = false
  const raw = text.split('\n')
  if (raw.at(-1) === '') raw.pop()
  for (const line of raw) {
    const hunk = HUNK.exec(line)
    if (hunk) {
      oldNo = Number(hunk[1])
      newNo = Number(hunk[2])
      inHunk = true
      lines.push({ kind: 'hunk', text: line })
    } else if (!inHunk) {
      if (line.startsWith('--- ') || line.startsWith('+++ ') || line.trim() === '') continue
      lines.push({ kind: 'note', text: line })
    } else if (line.startsWith('+')) {
      lines.push({ kind: 'add', text: line.slice(1), newNo: newNo++ })
      added++
    } else if (line.startsWith('-')) {
      lines.push({ kind: 'del', text: line.slice(1), oldNo: oldNo++ })
      removed++
    } else if (line.startsWith(' ') || line === '') {
      lines.push({ kind: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ })
    } else if (line.startsWith('\\')) {
      lines.push({ kind: 'note', text: line.slice(1).trim() })
    } else {
      lines.push({ kind: 'note', text: line })
    }
  }
  markPairs(lines)
  return { lines, added, removed }
}

/** Marks what changed inside a removed line and the added line that replaces it. */
function markPairs(lines: DiffLine[]): void {
  let i = 0
  while (i < lines.length) {
    let d = i
    while (lines[d]?.kind === 'del') d++
    let a = d
    while (lines[a]?.kind === 'add') a++
    const dels = d - i
    if (dels > 0 && dels === a - d) {
      for (let k = 0; k < dels; k++) {
        const del = lines[i + k]
        const add = lines[d + k]
        if (del?.kind !== 'del' || add?.kind !== 'add') continue
        const range = changedRange(del.text, add.text)
        if (range) {
          del.mark = range.a
          add.mark = range.b
        }
      }
    }
    i = Math.max(a, i + 1)
  }
}

function changedRange(
  a: string,
  b: string,
): { a: [number, number]; b: [number, number] } | undefined {
  let pre = 0
  const max = Math.min(a.length, b.length)
  while (pre < max && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < max - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  // A pair with nothing in common is a rewrite, not an edit: marking all of it says nothing.
  if (pre + suf < 4 || (pre === a.length && pre === b.length)) return undefined
  return { a: [pre, a.length - suf], b: [pre, b.length - suf] }
}
