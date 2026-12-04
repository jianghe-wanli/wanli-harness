const CONTEXT_LINES = 3
const MAX_DIFF_LINES = 200
const MAX_LINE_CHARS = 300

function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

type Op = { tag: ' ' | '-' | '+'; line: string }

/** Line operations turning `before` into `after`. Memory files are small, so the quadratic table is fine. */
function lineOps(before: string[], after: string[]): Op[] {
  const rows = before.length
  const cols = after.length
  const table: Uint32Array[] = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1))
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      const row = table[i] as Uint32Array
      const below = table[i + 1] as Uint32Array
      row[j] =
        before[i] === after[j]
          ? (below[j + 1] as number) + 1
          : Math.max(below[j] as number, row[j + 1] as number)
    }
  }
  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (before[i] === after[j]) {
      ops.push({ tag: ' ', line: before[i] as string })
      i++
      j++
    } else if (
      ((table[i + 1] as Uint32Array)[j] as number) >= ((table[i] as Uint32Array)[j + 1] as number)
    ) {
      ops.push({ tag: '-', line: before[i++] as string })
    } else {
      ops.push({ tag: '+', line: after[j++] as string })
    }
  }
  while (i < rows) ops.push({ tag: '-', line: before[i++] as string })
  while (j < cols) ops.push({ tag: '+', line: after[j++] as string })
  return ops
}

/** A unified diff of a memory file for the approval prompt, cut to a readable size. Empty when nothing changes. */
export function memoryDiff(label: string, before: string, after: string): string {
  const ops = lineOps(splitLines(before), splitLines(after))
  const keep = new Array<boolean>(ops.length).fill(false)
  for (const [index, op] of ops.entries()) {
    if (op.tag === ' ') continue
    const from = Math.max(0, index - CONTEXT_LINES)
    const to = Math.min(ops.length - 1, index + CONTEXT_LINES)
    for (let k = from; k <= to; k++) keep[k] = true
  }
  if (!keep.includes(true)) return ''
  const body: string[] = []
  let oldLine = 1
  let newLine = 1
  let index = 0
  while (index < ops.length) {
    const op = ops[index] as Op
    if (keep[index] !== true) {
      if (op.tag !== '+') oldLine++
      if (op.tag !== '-') newLine++
      index++
      continue
    }
    let end = index
    while (keep[end] === true) end++
    const hunk = ops.slice(index, end)
    const oldCount = hunk.filter((each) => each.tag !== '+').length
    const newCount = hunk.filter((each) => each.tag !== '-').length
    // A side without lines names the line before the hunk, 0 in a file that has none.
    const oldStart = oldCount === 0 ? oldLine - 1 : oldLine
    const newStart = newCount === 0 ? newLine - 1 : newLine
    body.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (const { tag, line } of hunk) {
      body.push(
        `${tag}${line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line}`,
      )
    }
    oldLine += oldCount
    newLine += newCount
    index = end
  }
  const lines = [`--- ${label}`, `+++ ${label}`, ...body]
  if (lines.length <= MAX_DIFF_LINES) return lines.join('\n')
  return [
    ...lines.slice(0, MAX_DIFF_LINES),
    `… ${lines.length - MAX_DIFF_LINES} more diff lines not shown`,
  ].join('\n')
}
