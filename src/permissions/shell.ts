/**
 * A deliberately small, conservative shell reader. It splits a command line
 * into simple commands and reports `confident: false` for anything it does
 * not fully model. Callers must never grant an allow on an unconfident parse.
 */

export interface ShellWord {
  /** Text after quote removal; expansions (`$VAR`, `$(...)`) are kept raw. */
  text: string
  /** True when the shell would expand this word to something we cannot know. */
  dynamic: boolean
  /** Present when the word has an unquoted `*`, `?` or `[` the shell may expand to file names. */
  glob?: true
}

export interface ShellRedirect {
  /** Operator including any file descriptor, e.g. `>`, `2>`, `>>`, `<`, `&>`. */
  op: string
  target: ShellWord
}

export type Separator = '' | '&&' | '||' | ';' | '|' | '&'

export interface SimpleCommand {
  words: ShellWord[]
  /** Leading `NAME=value` assignments. */
  assignments: string[]
  redirects: ShellRedirect[]
  /** The command as written, trimmed. */
  source: string
  /** 0 at top level; greater inside subshells, substitutions and `sh -c` strings. */
  depth: number
  /** Operator joining this command to the previous one at the same level. */
  before: Separator
  after: Separator
}

export interface ParsedCommand {
  commands: SimpleCommand[]
  confident: boolean
  problems: string[]
}

const MAX_DEPTH = 8

const CONTROL_WORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'function',
  'select',
  'coproc',
  '[[',
])

/** Words that only group or decorate the command that follows. */
const TRANSPARENT_WORDS = new Set(['{', '}', '!', 'time'])

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish'])

/** Commands that run their arguments as another command. */
export const WRAPPERS = new Set([
  'sudo',
  'doas',
  'env',
  'command',
  'builtin',
  'exec',
  'nohup',
  'nice',
  'ionice',
  'timeout',
  'stdbuf',
  'setsid',
  'xargs',
  'busybox',
  'watch',
  'chroot',
  'unshare',
  'nsenter',
  'su',
  'runuser',
  'flock',
  'parallel',
])

export function commandName(command: SimpleCommand): string | undefined {
  const head = command.words[0]
  if (head === undefined || head.dynamic) return undefined
  return baseName(head.text)
}

export function baseName(text: string): string {
  const slash = text.lastIndexOf('/')
  return slash === -1 ? text : text.slice(slash + 1)
}

export function parseShell(input: string): ParsedCommand {
  const commands: SimpleCommand[] = []
  const problems: string[] = []
  parseInto(input, 0, commands, problems)
  expandCommandStrings(commands, problems)
  return { commands, confident: problems.length === 0, problems }
}

/** Parses the script text handed to `sh -c` and `eval`, so its commands are judged too. */
function expandCommandStrings(commands: SimpleCommand[], problems: string[]): void {
  for (let index = 0; index < commands.length; index += 1) {
    const command = commands[index] as SimpleCommand
    const words = command.words
    for (let at = 0; at < words.length; at += 1) {
      const word = words[at] as ShellWord
      if (word.dynamic) continue
      const name = baseName(word.text)
      if (SHELLS.has(name)) {
        const flag = words.findIndex(
          (candidate, position) => position > at && /^-[A-Za-z]*c[A-Za-z]*$/.test(candidate.text),
        )
        const script = flag === -1 ? undefined : words[flag + 1]
        if (script === undefined) continue
        if (script.dynamic) problems.push(`script passed to ${name} -c is not static`)
        else parseInto(script.text, command.depth + 1, commands, problems)
        break
      }
      const leads = at === 0 || WRAPPERS.has(baseName((words[0] as ShellWord).text))
      if (name === 'eval' && leads) {
        const rest = words.slice(at + 1)
        if (rest.some((candidate) => candidate.dynamic)) {
          problems.push('eval of a non-static string')
        } else {
          const script = rest.map((candidate) => candidate.text).join(' ')
          parseInto(script, command.depth + 1, commands, problems)
        }
        break
      }
    }
  }
}

interface WordBuilder {
  text: string
  dynamic: boolean
  glob?: true
  /** Length of `text` when the first quoted or escaped character was added. */
  quotedAt: number
}

function parseInto(s: string, depth: number, out: SimpleCommand[], problems: string[]): void {
  if (depth > MAX_DEPTH) {
    problems.push('nesting too deep')
    return
  }

  let words: ShellWord[] = []
  let assignments: string[] = []
  let redirects: ShellRedirect[] = []
  let start = -1
  let word: WordBuilder | undefined
  let pending: string | undefined
  let before: Separator = ''
  let commentAt = -1
  let i = 0

  const open = (): WordBuilder => {
    if (start < 0) start = i
    word ??= { text: '', dynamic: false, quotedAt: Infinity }
    return word
  }
  const quote = (builder: WordBuilder): void => {
    if (builder.quotedAt === Infinity) builder.quotedAt = builder.text.length
  }

  const endWord = (): void => {
    if (word === undefined) return
    const done = word
    word = undefined
    if (pending !== undefined) {
      redirects.push({
        op: pending,
        target: { text: done.text, dynamic: done.dynamic || done.glob === true },
      })
      pending = undefined
      return
    }
    if (words.length === 0) {
      const assignment = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.exec(done.text)
      if (assignment !== null && assignment[0].length <= done.quotedAt) {
        assignments.push(done.text)
        return
      }
      if (done.quotedAt === Infinity) {
        const control = CONTROL_WORDS.has(done.text)
        if (control) problems.push(`shell keyword "${done.text}"`)
        if (control || TRANSPARENT_WORDS.has(done.text)) {
          if (assignments.length === 0 && redirects.length === 0) start = -1
          return
        }
      }
    }
    words.push(
      done.glob === true
        ? { text: done.text, dynamic: done.dynamic, glob: true }
        : { text: done.text, dynamic: done.dynamic },
    )
  }

  const endCommand = (after: Separator, at: number): void => {
    endWord()
    if (pending !== undefined) {
      problems.push('redirection without a target')
      pending = undefined
    }
    if (words.length > 0 || assignments.length > 0 || redirects.length > 0) {
      const source = s.slice(start, commentAt >= 0 ? commentAt : at).trim()
      out.push({ words, assignments, redirects, source, depth, before, after })
    }
    words = []
    assignments = []
    redirects = []
    start = -1
    commentAt = -1
    before = after
  }

  const nested = (from: number, to: number): void => {
    parseInto(s.slice(from, to), depth + 1, out, problems)
  }

  /** Handles `$...` at `at`; returns the index after it. */
  const dollar = (at: number, builder: WordBuilder, inDoubleQuotes: boolean): number => {
    const next = s[at + 1]
    if (next === '(') {
      const close = closingParen(s, at + 1)
      if (close === -1) {
        problems.push('unbalanced "$("')
        builder.dynamic = true
        return s.length
      }
      if (s[at + 2] === '(') problems.push('arithmetic expansion')
      else nested(at + 2, close)
      builder.text += s.slice(at, close + 1)
      builder.dynamic = true
      return close + 1
    }
    if (next === '{') {
      const close = closingBrace(s, at + 1)
      builder.dynamic = true
      if (close === -1) {
        problems.push('unbalanced "${"')
        return s.length
      }
      const body = s.slice(at, close + 1)
      if (body.includes('$(') || body.includes('`')) {
        problems.push('command substitution inside "${...}"')
      }
      builder.text += body
      return close + 1
    }
    if (!inDoubleQuotes && (next === "'" || next === '"')) {
      problems.push('$-quoted string')
      builder.text += '$'
      return at + 1
    }
    if (next !== undefined && /[A-Za-z_]/.test(next)) {
      let end = at + 2
      while (end < s.length && /[A-Za-z0-9_]/.test(s[end] as string)) end += 1
      builder.text += s.slice(at, end)
      builder.dynamic = true
      return end
    }
    if (next !== undefined && /[0-9@*#?$!-]/.test(next)) {
      builder.text += s.slice(at, at + 2)
      builder.dynamic = true
      return at + 2
    }
    builder.text += '$'
    return at + 1
  }

  /** Handles a backtick substitution starting at `at`; returns the index after it. */
  const backtick = (at: number, builder: WordBuilder): number => {
    let close = at + 1
    while (close < s.length && s[close] !== '`') close += s[close] === '\\' ? 2 : 1
    builder.dynamic = true
    if (close >= s.length) {
      problems.push('unbalanced backtick')
      return s.length
    }
    const inner = s.slice(at + 1, close).replace(/\\([`\\$])/g, '$1')
    parseInto(inner, depth + 1, out, problems)
    builder.text += s.slice(at, close + 1)
    return close + 1
  }

  const startRedirect = (op: string, length: number): void => {
    if (start < 0) start = i
    if (pending !== undefined) problems.push('redirection without a target')
    pending = op
    i += length
  }

  while (i < s.length) {
    const c = s[i] as string
    const next = s[i + 1]

    if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
      i += 1
    } else if (c === '\n') {
      endCommand(';', i)
      i += 1
    } else if (c === '\\') {
      if (next === undefined) {
        problems.push('trailing backslash')
        i += 1
      } else if (next === '\n') {
        i += 2
      } else {
        const builder = open()
        quote(builder)
        builder.text += next
        i += 2
      }
    } else if (c === "'") {
      const builder = open()
      quote(builder)
      const close = s.indexOf("'", i + 1)
      if (close === -1) {
        problems.push('unbalanced single quote')
        builder.text += s.slice(i + 1)
        i = s.length
      } else {
        builder.text += s.slice(i + 1, close)
        i = close + 1
      }
    } else if (c === '"') {
      const builder = open()
      quote(builder)
      let j = i + 1
      let closed = false
      while (j < s.length) {
        const d = s[j] as string
        if (d === '"') {
          closed = true
          j += 1
          break
        }
        if (d === '\\') {
          const escaped = s[j + 1]
          if (escaped === undefined) {
            j += 1
          } else if (escaped === '\n') {
            j += 2
          } else {
            builder.text += '$`"\\'.includes(escaped) ? escaped : `\\${escaped}`
            j += 2
          }
        } else if (d === '$') {
          j = dollar(j, builder, true)
        } else if (d === '`') {
          j = backtick(j, builder)
        } else {
          builder.text += d
          j += 1
        }
      }
      if (!closed) problems.push('unbalanced double quote')
      i = j
    } else if (c === '$') {
      i = dollar(i, open(), false)
    } else if (c === '`') {
      i = backtick(i, open())
    } else if (c === '#' && word === undefined) {
      if (start >= 0) commentAt = i
      while (i < s.length && s[i] !== '\n') i += 1
    } else if (c === ';') {
      if (next === ';') problems.push('";;"')
      endCommand(';', i)
      i += 1
    } else if (c === '&') {
      if (next === '&') {
        endCommand('&&', i)
        i += 2
      } else if (next === '>') {
        endWord()
        startRedirect(s[i + 2] === '>' ? '&>>' : '&>', s[i + 2] === '>' ? 3 : 2)
      } else {
        endCommand('&', i)
        i += 1
      }
    } else if (c === '|') {
      if (next === '|') {
        endCommand('||', i)
        i += 2
      } else {
        endCommand('|', i)
        i += next === '&' ? 2 : 1
      }
    } else if (c === '(') {
      if (word !== undefined || words.length > 0 || assignments.length > 0) {
        problems.push('function definition, array or pattern group')
        open().dynamic = true
        i += 1
      } else {
        const close = closingParen(s, i)
        if (close === -1) {
          problems.push('unbalanced "("')
          i = s.length
        } else {
          if (next === '(') problems.push('arithmetic command')
          else nested(i + 1, close)
          i = close + 1
        }
      }
    } else if (c === ')') {
      problems.push('unbalanced ")"')
      endCommand(';', i)
      i += 1
    } else if (c === '<' || c === '>') {
      let fd = ''
      if (word !== undefined && word.quotedAt === Infinity && /^\d+$/.test(word.text)) {
        fd = word.text
        word = undefined
      } else {
        endWord()
      }
      if (next === '(') {
        problems.push('process substitution')
        const close = closingParen(s, i + 1)
        const builder = open()
        builder.dynamic = true
        if (close === -1) {
          i = s.length
        } else {
          nested(i + 2, close)
          builder.text += s.slice(i, close + 1)
          i = close + 1
        }
      } else if (c === '>') {
        const op = next === '>' ? '>>' : next === '|' ? '>|' : next === '&' ? '>&' : '>'
        startRedirect(fd + op, op.length)
      } else if (next === '<') {
        if (s[i + 2] === '<') {
          startRedirect(`${fd}<<<`, 3)
        } else {
          problems.push('here-document')
          startRedirect(`${fd}<<`, s[i + 2] === '-' ? 3 : 2)
        }
      } else {
        const op = next === '&' ? '<&' : next === '>' ? '<>' : '<'
        startRedirect(fd + op, op.length)
      }
    } else {
      const builder = open()
      if (c === '{' || c === '}') builder.dynamic ||= builder.text !== '' || !isBoundary(next)
      if (c === '*' || c === '?' || c === '[') builder.glob = true
      builder.text += c
      i += 1
    }
  }
  endCommand('', s.length)
}

function isBoundary(c: string | undefined): boolean {
  return c === undefined || /[\s;&|()<>]/.test(c)
}

/** Index of the `)` matching the `(` at `open`, or -1. */
function closingParen(s: string, open: number): number {
  let level = 0
  for (let i = open; i < s.length; i += 1) {
    const c = s[i]
    if (c === '\\') {
      i += 1
    } else if (c === "'") {
      const close = s.indexOf("'", i + 1)
      if (close === -1) return -1
      i = close
    } else if (c === '"') {
      i += 1
      while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1
      if (i >= s.length) return -1
    } else if (c === '(') {
      level += 1
    } else if (c === ')') {
      level -= 1
      if (level === 0) return i
    }
  }
  return -1
}

/** Index of the `}` matching the `{` at `open`, or -1. */
function closingBrace(s: string, open: number): number {
  let level = 0
  for (let i = open; i < s.length; i += 1) {
    const c = s[i]
    if (c === '\\') i += 1
    else if (c === '{') level += 1
    else if (c === '}') {
      level -= 1
      if (level === 0) return i
    }
  }
  return -1
}
