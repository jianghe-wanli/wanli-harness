import { clipLine, plural, splitLines, toCrlf, usesCrlf } from './text.ts'

/** Differences tolerated at each fuzzy level; every level includes the previous ones. */
const LEVELS = ['line endings', 'quote style', 'trailing whitespace', 'indentation'] as const

export type EditPlan =
  | {
      ok: true
      text: string
      replacements: number
      /** Set when the match needed normalisation the model should know about. */
      fuzzy?: string
    }
  | { ok: false; message: string }

interface Normalized {
  text: string
  /** Offsets in the original text covered by each normalised character. */
  starts: number[]
  ends: number[]
}

const SINGLE_QUOTES = '\u2018\u2019\u201A\u201B'
const DOUBLE_QUOTES = '\u201C\u201D\u201E\u201F'

function straighten(char: string): string {
  if (SINGLE_QUOTES.includes(char)) return "'"
  if (DOUBLE_QUOTES.includes(char)) return '"'
  return char
}

function isBlank(char: string | undefined): boolean {
  return char === ' ' || char === '\t'
}

function normalize(text: string, level: number): Normalized {
  const chars: string[] = []
  const starts: number[] = []
  const ends: number[] = []
  const emit = (char: string, start: number, end: number): void => {
    chars.push(char)
    starts.push(start)
    ends.push(end)
  }
  const isNewlineAt = (i: number): boolean =>
    text[i] === '\n' || (text[i] === '\r' && text[i + 1] === '\n')

  let i = 0
  while (i < text.length) {
    const char = text[i]!
    if (char === '\r' && text[i + 1] === '\n') {
      emit('\n', i, i + 2)
      i += 2
    } else if (level >= 3 && isBlank(char)) {
      let j = i
      while (isBlank(text[j])) j += 1
      const trailing = j === text.length || isNewlineAt(j)
      const leading = i === 0 || text[i - 1] === '\n'
      if (!trailing && !(level >= 4 && leading)) {
        for (let k = i; k < j; k += 1) emit(text[k]!, k, k + 1)
      }
      i = j
    } else {
      emit(level >= 2 ? straighten(char) : char, i, i + 1)
      i += 1
    }
  }
  return { text: chars.join(''), starts, ends }
}

function findAll(haystack: string, needle: string): number[] {
  const found: number[] = []
  for (
    let i = haystack.indexOf(needle);
    i !== -1;
    i = haystack.indexOf(needle, i + needle.length)
  ) {
    found.push(i)
  }
  return found
}

function lineOf(text: string, offset: number): number {
  let line = 1
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) line += 1
  return line
}

function reindent(text: string, from: string, to: string): string {
  if (from === to) return text
  // When one side uses tabs and the other spaces, deeper levels are converted too,
  // so the result does not mix both inside one block.
  const spacesPerTab =
    /^ +$/.test(from) && /^\t+$/.test(to)
      ? from.length / to.length
      : /^\t+$/.test(from) && /^ +$/.test(to)
        ? to.length / from.length
        : 0
  const toTabs = to.startsWith('\t')
  return text
    .split('\n')
    .map((line) => {
      if (line.trim() === '' || !line.startsWith(from)) return line
      const rest = line.slice(from.length)
      if (!Number.isInteger(spacesPerTab) || spacesPerTab === 0) return to + rest
      if (toTabs) {
        const extra = /^ */.exec(rest)![0].length
        if (extra % spacesPerTab !== 0) return to + rest
        return to + '\t'.repeat(extra / spacesPerTab) + rest.slice(extra)
      }
      const extra = /^\t*/.exec(rest)![0].length
      return to + ' '.repeat(extra * spacesPerTab) + rest.slice(extra)
    })
    .join('\n')
}

function bigrams(line: string): Set<string> {
  const set = new Set<string>()
  const text = line.trim().slice(0, 200)
  for (let i = 0; i < text.length - 1; i += 1) set.add(text.slice(i, i + 2))
  return set
}

function similarity(a: Set<string>, b: Set<string>, rawA: string, rawB: string): number {
  if (rawA.trim() === rawB.trim()) return 1
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const gram of a) if (b.has(gram)) shared += 1
  return (2 * shared) / (a.size + b.size)
}

const MAX_SNIPPET_LINES = 20
const SNIPPET_BUDGET = 400_000
const MIN_SIMILARITY = 0.5

/** The file lines most similar to `oldString`, formatted like `read` output. */
export function closestSnippet(text: string, oldString: string): string | undefined {
  const fileLines = splitLines(text)
  const wanted = splitLines(oldString)
  while (wanted.length > 0 && wanted[0]!.trim() === '') wanted.shift()
  while (wanted.length > 0 && wanted.at(-1)!.trim() === '') wanted.pop()
  if (fileLines.length === 0 || wanted.length === 0) return undefined

  const probeSize = Math.max(
    1,
    Math.min(wanted.length, Math.floor(SNIPPET_BUDGET / fileLines.length)),
  )
  const probe = wanted.slice(0, probeSize)
  const probeGrams = probe.map(bigrams)
  const fileGrams = fileLines.map(bigrams)

  let best = -1
  let bestScore = 0
  for (let i = 0; i < fileLines.length; i += 1) {
    let score = 0
    for (let j = 0; j < probe.length && i + j < fileLines.length; j += 1) {
      score += similarity(fileGrams[i + j]!, probeGrams[j]!, fileLines[i + j]!, probe[j]!)
    }
    if (score > bestScore) {
      bestScore = score
      best = i
    }
  }
  if (best === -1 || bestScore / probe.length < MIN_SIMILARITY) return undefined

  const count = Math.min(wanted.length, MAX_SNIPPET_LINES, fileLines.length - best)
  return fileLines
    .slice(best, best + count)
    .map((line, index) => `${best + index + 1}\t${clipLine(line, 300)}`)
    .join('\n')
}

/** Decides what an edit does to `text`, without touching the filesystem. */
export function planEdit(
  text: string,
  shown: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): EditPlan {
  const crlf = usesCrlf(text)
  const replacement = crlf ? toCrlf(newString) : newString
  // In a CRLF file a bare LF in old_string would match half of a line ending.
  const needle = crlf ? toCrlf(oldString) : oldString

  const exact = findAll(text, needle)
  if (exact.length > 1 && !replaceAll) {
    const lines = exact.slice(0, 8).map((offset) => lineOf(text, offset))
    return {
      ok: false,
      message:
        `old_string matches ${exact.length} places in ${shown} ` +
        `(starting at lines ${lines.join(', ')}${exact.length > lines.length ? ', …' : ''}). ` +
        `Add surrounding lines to old_string so it matches one place, ` +
        `or set replace_all to true to change every match.`,
    }
  }
  if (exact.length > 0) {
    return {
      ok: true,
      text: text.split(needle).join(replacement),
      replacements: exact.length,
    }
  }

  for (let level = 1; level <= LEVELS.length; level += 1) {
    const file = normalize(text, level)
    const wanted = normalize(oldString, level).text
    if (wanted === '') continue
    const found = findAll(file.text, wanted)
    const ignored = LEVELS.slice(0, level).join(', ')
    if (found.length > 1) {
      return {
        ok: false,
        message:
          `old_string has no exact match in ${shown}; ignoring differences in ${ignored} ` +
          `it matches ${found.length} places. Read the file and copy more surrounding lines ` +
          `exactly so old_string matches one place.`,
      }
    }
    const at = found[0]
    if (at === undefined) continue

    let start = file.starts[at]!
    const end = file.ends[at + wanted.length - 1]!
    let insert = replacement
    if (level === 4) {
      const lineStart = text.lastIndexOf('\n', start - 1) + 1
      const before = text.slice(lineStart, start)
      if (/^[ \t]*$/.test(before)) {
        insert = reindent(replacement, /^[ \t]*/.exec(oldString)![0], before)
        start = lineStart
      }
    }
    return {
      ok: true,
      text: text.slice(0, start) + insert + text.slice(end),
      replacements: 1,
      ...(level > 1 ? { fuzzy: LEVELS[level - 1] } : {}),
    }
  }

  const snippet = closestSnippet(text, oldString)
  return {
    ok: false,
    message:
      snippet === undefined
        ? `old_string was not found in ${shown} and nothing similar was found. ` +
          `Read the file again and copy the text to replace exactly.`
        : `old_string was not found in ${shown}. The closest text is ` +
          `(${plural(snippet.split('\n').length, 'line')}, shown with line-number prefixes):\n` +
          `${snippet}\n` +
          `Copy the text to replace exactly from the file, without the line-number prefixes.`,
  }
}
