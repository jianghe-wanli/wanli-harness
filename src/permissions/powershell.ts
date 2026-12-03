import { sep } from 'node:path'
import { isNetworkPath, pathProblem } from '../core/paths.ts'
import { readOnlyShape, type ReadOnlyShape } from './readonly.ts'
import { SUBCOMMAND_TOOLS } from './remembered.ts'
import type { Separator, ShellRedirect, ShellWord, SimpleCommand } from './shell.ts'

/**
 * A deliberately small, conservative reader of PowerShell command lines, the
 * counterpart of `parseShell`. It models plain pipelines of commands with
 * literal arguments and reports `confident: false` for everything else.
 * Callers must never grant an allow on an unconfident parse.
 */

export interface PowerShellWord extends ShellWord {
  /** Present when any part of the word was written inside quotes. */
  quoted?: true
}

export interface PowerShellCommand extends SimpleCommand {
  shell: 'powershell'
  words: PowerShellWord[]
  /**
   * Lower-case command name with a default alias resolved and a directory and
   * `.exe`-like suffix removed. Absent when the name is not a literal, or when
   * it names a file outside the Windows system directories, which may be any program.
   */
  name?: string
}

export interface ParsedPowerShell {
  commands: PowerShellCommand[]
  confident: boolean
  problems: string[]
}

export function isPowerShellCommand(command: SimpleCommand): command is PowerShellCommand {
  return (command as Partial<PowerShellCommand>).shell === 'powershell'
}

/**
 * Default aliases of Windows PowerShell and PowerShell 7, lower-case. `sc`,
 * `curl` and `wget` are left out: they are aliases in one and programs in the
 * other, so they resolve to nothing known.
 */
export const POWERSHELL_ALIASES: Readonly<Record<string, string>> = {
  '%': 'foreach-object',
  '?': 'where-object',
  ac: 'add-content',
  cat: 'get-content',
  cd: 'set-location',
  chdir: 'set-location',
  clc: 'clear-content',
  clear: 'clear-host',
  cli: 'clear-item',
  clp: 'clear-itemproperty',
  cls: 'clear-host',
  clv: 'clear-variable',
  compare: 'compare-object',
  copy: 'copy-item',
  cp: 'copy-item',
  cpi: 'copy-item',
  cpp: 'copy-itemproperty',
  del: 'remove-item',
  diff: 'compare-object',
  dir: 'get-childitem',
  echo: 'write-output',
  epal: 'export-alias',
  epcsv: 'export-csv',
  erase: 'remove-item',
  fc: 'format-custom',
  fl: 'format-list',
  foreach: 'foreach-object',
  ft: 'format-table',
  fw: 'format-wide',
  gal: 'get-alias',
  gc: 'get-content',
  gci: 'get-childitem',
  gcm: 'get-command',
  gdr: 'get-psdrive',
  gi: 'get-item',
  gl: 'get-location',
  gm: 'get-member',
  gp: 'get-itemproperty',
  gps: 'get-process',
  group: 'group-object',
  gsv: 'get-service',
  gu: 'get-unique',
  gv: 'get-variable',
  h: 'get-history',
  history: 'get-history',
  icm: 'invoke-command',
  iex: 'invoke-expression',
  ihy: 'invoke-history',
  ii: 'invoke-item',
  ipal: 'import-alias',
  ipmo: 'import-module',
  irm: 'invoke-restmethod',
  iwr: 'invoke-webrequest',
  kill: 'stop-process',
  ls: 'get-childitem',
  man: 'get-help',
  md: 'mkdir',
  measure: 'measure-object',
  mi: 'move-item',
  mount: 'new-psdrive',
  move: 'move-item',
  mp: 'move-itemproperty',
  mv: 'move-item',
  nal: 'new-alias',
  ndr: 'new-psdrive',
  ni: 'new-item',
  nv: 'new-variable',
  oh: 'out-host',
  popd: 'pop-location',
  ps: 'get-process',
  pushd: 'push-location',
  pwd: 'get-location',
  r: 'invoke-history',
  rd: 'remove-item',
  rdr: 'remove-psdrive',
  ren: 'rename-item',
  ri: 'remove-item',
  rm: 'remove-item',
  rmdir: 'remove-item',
  rni: 'rename-item',
  rnp: 'rename-itemproperty',
  rp: 'remove-itemproperty',
  rv: 'remove-variable',
  rvpa: 'resolve-path',
  sal: 'set-alias',
  saps: 'start-process',
  sasv: 'start-service',
  select: 'select-object',
  set: 'set-variable',
  si: 'set-item',
  sl: 'set-location',
  sleep: 'start-sleep',
  sls: 'select-string',
  sort: 'sort-object',
  sp: 'set-itemproperty',
  spps: 'stop-process',
  spsv: 'stop-service',
  start: 'start-process',
  sv: 'set-variable',
  tee: 'tee-object',
  type: 'get-content',
  where: 'where-object',
  write: 'write-output',
}

const SUFFIX = /\.(exe|cmd|bat|ps1|com)$/

/**
 * The name floors and deny rules know a command word by: lower-case, without
 * directory, module qualifier or `.exe`-like suffix. Aliases are not resolved.
 */
export function programName(text: string): string {
  const lower = text.toLowerCase()
  return lower
    .slice(Math.max(lower.lastIndexOf('\\'), lower.lastIndexOf('/')) + 1)
    .replace(SUFFIX, '')
}

/** `programName` with a default alias resolved, whatever directory the word names. */
export function looseCommandName(text: string): string {
  const name = programName(text)
  return Object.hasOwn(POWERSHELL_ALIASES, name) ? (POWERSHELL_ALIASES[name] as string) : name
}

/** A full path earns the name of its file only below these: anything else may be any program. */
const SYSTEM_PROGRAM_DIR = /^c:[\\/](windows|program files|program files \(x86\))[\\/]/

function trustedName(text: string): string | undefined {
  const lower = text.toLowerCase()
  if (!/[\\/]/.test(lower)) {
    return Object.hasOwn(POWERSHELL_ALIASES, lower)
      ? (POWERSHELL_ALIASES[lower] as string)
      : lower.replace(SUFFIX, '')
  }
  if (!SYSTEM_PROGRAM_DIR.test(lower) || /[\\/]\.\.?([\\/]|$)/.test(lower)) return undefined
  return programName(lower)
}

const KEYWORDS = new Set(
  'begin break catch class continue data define do dynamicparam else elseif end enum exit filter finally for from function if in inlinescript parallel param process return sequence switch throw trap try until using var while workflow'.split(
    ' ',
  ),
)

/** Commands that run text, a script block or another program we cannot see into. */
const RUNS_CODE: Readonly<Record<string, string>> = {
  'invoke-expression': 'Invoke-Expression',
  'invoke-command': 'Invoke-Command',
  'invoke-history': 'Invoke-History',
  'invoke-item': 'Invoke-Item',
  'invoke-wmimethod': 'Invoke-WmiMethod',
  'invoke-cimmethod': 'Invoke-CimMethod',
  'start-process': 'Start-Process',
  'start-job': 'Start-Job',
  'start-threadjob': 'Start-ThreadJob',
  'foreach-object': 'ForEach-Object',
  'where-object': 'Where-Object',
  'measure-command': 'Measure-Command',
  'add-type': 'Add-Type',
  'new-object': 'New-Object',
  'import-module': 'Import-Module',
  'set-alias': 'alias definition',
  'new-alias': 'alias definition',
  'import-alias': 'alias definition',
  'set-variable': 'variable assignment',
  'new-variable': 'variable assignment',
  'new-psdrive': 'drive definition',
  powershell: 'nested PowerShell',
  pwsh: 'nested PowerShell',
  powershell_ise: 'nested PowerShell',
  cmd: 'nested cmd',
  wsl: 'nested shell',
  bash: 'nested shell',
  sh: 'nested shell',
  call: 'nested cmd',
  forfiles: 'nested cmd',
  sudo: 'elevation',
  gsudo: 'elevation',
  runas: 'elevation',
  psexec: 'remote execution',
  psexec64: 'remote execution',
  wmic: 'WMI call',
  schtasks: 'scheduled task',
  conhost: 'nested shell',
  wscript: 'script host',
  cscript: 'script host',
  mshta: 'script host',
  rundll32: 'rundll32',
  regsvr32: 'regsvr32',
}

/**
 * Programs a bare name is taken to mean. Any other bare name that is not a
 * default alias or shaped like a cmdlet may be an alias we do not know.
 */
const KNOWN_PROGRAMS: ReadonlySet<string> = new Set([
  ...SUBCOMMAND_TOOLS,
  'node',
  'python',
  'python3',
  'py',
  'tsc',
  'java',
  'javac',
  'rustc',
  'ruby',
  'cmake',
  'msbuild',
  'nuget',
  'whoami',
  'hostname',
])

const UNUSUAL_PUNCTUATION = /[\u2013-\u2015\u2018-\u201f]|[^\S \t\r\n]/
const LITERAL_VARIABLES = new Set(['$null', '$true', '$false'])

interface WordBuilder {
  text: string
  dynamic: boolean
  quoted: boolean
  glob: boolean
}

export function parsePowerShell(input: string): ParsedPowerShell {
  const s = input
  const commands: PowerShellCommand[] = []
  const problems: string[] = []
  if (UNUSUAL_PUNCTUATION.test(s)) problems.push('unusual Unicode dash, quote or space')
  if (s.includes('--%')) problems.push('stop-parsing token')

  let words: PowerShellWord[] = []
  let redirects: ShellRedirect[] = []
  let word: WordBuilder | undefined
  let redirectOp: string | undefined
  let start = 0
  let before: Separator = ''
  let i = 0

  const open = (): WordBuilder =>
    (word ??= { text: '', dynamic: false, quoted: false, glob: false })

  function endWord(): void {
    if (word === undefined) return
    const done: PowerShellWord = { text: word.text, dynamic: word.dynamic }
    if (word.glob) done.glob = true
    if (word.quoted) done.quoted = true
    word = undefined
    if (redirectOp === undefined) {
      words.push(done)
      return
    }
    if (done.text.toLowerCase() !== '$null') {
      problems.push('redirection to a file')
      const path = done.dynamic ? undefined : plainPath(done.text)
      redirects.push({
        op: redirectOp,
        target: { text: path ?? done.text, dynamic: path === undefined },
      })
    }
    redirectOp = undefined
  }

  function endCommand(after: Separator, at: number): void {
    endWord()
    if (redirectOp !== undefined) {
      problems.push('redirection without a target')
      redirectOp = undefined
    }
    if (words.length > 0 || redirects.length > 0) {
      const command: PowerShellCommand = {
        shell: 'powershell',
        words,
        assignments: [],
        redirects,
        source: s.slice(start, at).trim(),
        depth: 0,
        before,
        after,
      }
      const name = nameOf(command, problems)
      if (name !== undefined) command.name = name
      commands.push(command)
    }
    words = []
    redirects = []
    before = after
  }

  while (i < s.length) {
    const c = s[i] as string
    const next = s[i + 1]
    if (word === undefined && words.length === 0 && redirects.length === 0 && /\s/.test(c)) {
      i += 1
      start = i
    } else if (c === '\n') {
      endCommand(';', i)
      i += 1
      start = i
    } else if (/\s/.test(c)) {
      endWord()
      i += 1
    } else if (c === "'" || c === '"') {
      const builder = open()
      builder.quoted = true
      let j = i + 1
      let text = ''
      let closed = false
      while (j < s.length) {
        if (s[j] === c) {
          if (s[j + 1] !== c) {
            closed = true
            break
          }
          j += 1
        }
        text += s[j]
        j += 1
      }
      if (!closed) problems.push('unterminated quote')
      if (c === '"' && text.includes('$')) {
        problems.push('variable or subexpression in a string')
        builder.dynamic = true
      }
      builder.text += text
      i = j + 1
    } else if (c === '`') {
      problems.push('backtick escape')
      open().dynamic = true
      i += 2
    } else if (c === '$') {
      const name = /^\$[\w:?]*/.exec(s.slice(i))?.[0] ?? '$'
      const builder = open()
      if (LITERAL_VARIABLES.has(name.toLowerCase()) && builder.text === '' && !builder.quoted) {
        builder.text += name
      } else {
        const where = words.length === 0 && redirectOp === undefined ? ' in command position' : ''
        problems.push(next === '(' ? 'subexpression' : `variable expansion${where}`)
        builder.text += name
        builder.dynamic = true
      }
      i += name.length
    } else if (c === '@' && word === undefined) {
      problems.push(
        next === "'" || next === '"' ? 'here-string' : 'splatting, array or hash literal',
      )
      open().dynamic = true
      i += 1
    } else if (c === ';') {
      endCommand(';', i)
      i += 1
      start = i
    } else if (c === '|') {
      endCommand(next === '|' ? '||' : '|', i)
      i += next === '|' ? 2 : 1
      start = i
    } else if (c === '&') {
      if (next === '&') {
        endCommand('&&', i)
        i += 2
      } else {
        problems.push('call operator or background job')
        endCommand('&', i)
        i += 1
      }
      start = i
    } else if (c === '(' || c === ')') {
      problems.push('parenthesised expression')
      endCommand(';', i)
      i += 1
      start = i
    } else if (c === '{' || c === '}') {
      problems.push('script block')
      endCommand(';', i)
      i += 1
      start = i
    } else if (c === '>') {
      let op = '>'
      if (word !== undefined && !word.quoted && /^[\d*]$/.test(word.text)) {
        op = word.text + op
        word = undefined
      } else {
        endWord()
      }
      i += 1
      if (s[i] === '>') {
        op += '>'
        i += 1
      }
      if (redirectOp !== undefined) problems.push('redirection without a target')
      const merge = /^&\d/.exec(s.slice(i))
      if (merge !== null) {
        i += 2
        redirectOp = undefined
      } else {
        redirectOp = op
      }
    } else if (c === '<') {
      problems.push('input redirection')
      endWord()
      i += 1
    } else if (c === '#' && word === undefined) {
      problems.push('comment')
      const end = s.indexOf('\n', i)
      i = end === -1 ? s.length : end
    } else {
      const builder = open()
      if (c === '[' && builder.text === '' && !builder.quoted)
        problems.push('type or index expression')
      if (c === ',') problems.push('comma-separated argument list')
      if (c === '*' || c === '?' || c === '[') builder.glob = true
      builder.text += c
      i += 1
    }
  }
  endCommand('', s.length)
  const names = commands.flatMap((command) => [
    ...command.words.map((word) => word.text),
    ...command.redirects.map((redirect) => redirect.target.text),
  ])
  if (names.some(namesNetworkPath)) problems.push('network (UNC) path')
  // The engine resolves a redirect target it takes for static; a network one must not be resolved.
  for (const { redirects } of commands) {
    for (const { target } of redirects) if (namesNetworkPath(target.text)) target.dynamic = true
  }
  return { commands, confident: problems.length === 0, problems }
}

/** Resolves the command name and records why the command cannot be judged by its name. */
function nameOf(command: PowerShellCommand, problems: string[]): string | undefined {
  const head = command.words[0]
  if (head === undefined) {
    problems.push('redirection without a command')
    return undefined
  }
  if (head.dynamic) return undefined
  if (head.quoted === true) {
    problems.push('quoted command name')
    return undefined
  }
  if (head.text === '.') {
    problems.push('dot-sourcing')
    return undefined
  }
  if (/^[-+!\d]/.test(head.text) || head.text.includes('=')) {
    problems.push('expression')
    return undefined
  }
  const name = trustedName(head.text)
  const loose = looseCommandName(head.text)
  if (
    !/[\\/]/.test(head.text) &&
    !SUFFIX.test(head.text.toLowerCase()) &&
    !Object.hasOwn(POWERSHELL_ALIASES, loose) &&
    !Object.hasOwn(POWERSHELL_ALIASES, head.text.toLowerCase()) &&
    !/^[a-z]+-[a-z]+$/.test(loose) &&
    !KNOWN_PROGRAMS.has(loose) &&
    !Object.hasOwn(RUNS_CODE, loose) &&
    !KEYWORDS.has(loose)
  ) {
    problems.push('command or alias that is not known')
  }
  if (KEYWORDS.has(loose)) problems.push(`"${loose}" statement`)
  if (Object.hasOwn(RUNS_CODE, loose)) {
    const encoded =
      (loose === 'powershell' || loose === 'pwsh') &&
      command.words.slice(1).some((word) => /^-(ec?|en[a-z]*)$/i.test(word.text))
    problems.push(
      encoded ? 'encoded command' : `${RUNS_CODE[loose]} runs code that is not analysed`,
    )
  }
  return name
}

/** True when an argument, bare or as a `-Name:value`, names a path on another machine. */
export function namesNetworkPath(text: string): boolean {
  const value = text
    .replace(/^-[A-Za-z]+:/, '')
    .replace(/^(microsoft\.powershell\.core\\)?filesystem::/i, '')
  return isNetworkPath(value, 'win32')
}

/**
 * A literal path in the form the host's path functions read, or nothing when
 * the text may name something else than the file it spells: wildcards,
 * variables, `~`, drives of providers, alternate data streams, UNC and device
 * paths, 8.3 short names, and the trailing dots and spaces Windows drops.
 */
export function plainPath(text: string): string | undefined {
  if (text === '' || /[$`%~*?[\]<>|"]/.test(text)) return undefined
  if (isNetworkPath(text, 'win32')) return undefined
  // A rooted path without a drive is judged by its segments: on a POSIX host it is an absolute path.
  if (pathProblem(text.replace(/^[\\/](?![\\/])/, ''), 'win32') !== undefined) return undefined
  if (/^[A-Za-z]:/.test(text) && sep === '/') return undefined
  return sep === '/' ? text.replaceAll('\\', '/') : text
}

/** Path-like text as the engine's path functions read it; unlike `plainPath` it refuses nothing but a network path, which must not be resolved. */
export function hostPathText(text: string): string {
  if (text.split(/[\s'"]+/).some(namesNetworkPath)) return ''
  const value = text.replace(/^-[A-Za-z]+:/, '').replace(/^~\\/, '~/')
  return sep === '/' ? value.replaceAll('\\', '/') : value
}

export interface PowerShellReadOnly {
  /** Operands may name files, so they must stay inside the project. */
  readsFiles?: boolean
  /** Parameters that disqualify the call; any abbreviation of them counts. */
  forbidden?: readonly string[]
  /** Parameters whose value is not a path. */
  valued?: readonly string[]
  /** The first positional argument is this parameter's value, not a path, unless the parameter is given by name. */
  firstPositional?: string
  maxOperands?: number
}

const text: PowerShellReadOnly = {}
const formats: PowerShellReadOnly = { valued: ['property', 'groupby', 'view', 'expand'] }

/**
 * Cmdlets that only read, by lower-case name. As for the POSIX list, a
 * cmdlet earns a place only when no parameter can make it write, run code
 * or reach the network, or when those parameters are listed as `forbidden`.
 */
export const POWERSHELL_READ_ONLY: Readonly<Record<string, PowerShellReadOnly>> = {
  'get-childitem': {
    readsFiles: true,
    forbidden: ['stream'],
    valued: ['filter', 'include', 'exclude', 'depth', 'attributes'],
  },
  'get-content': {
    readsFiles: true,
    forbidden: ['stream', 'wait', 'filter', 'include', 'exclude'],
    valued: ['totalcount', 'tail', 'first', 'head', 'last', 'readcount', 'encoding', 'delimiter'],
  },
  'select-string': {
    readsFiles: true,
    forbidden: ['include', 'exclude', 'inputobject'],
    valued: ['pattern', 'context', 'encoding', 'culture'],
    firstPositional: 'pattern',
  },
  'get-item': { readsFiles: true, forbidden: ['stream', 'filter', 'include', 'exclude'] },
  'test-path': {
    readsFiles: true,
    forbidden: ['filter', 'include', 'exclude'],
    valued: ['pathtype'],
  },
  'resolve-path': { readsFiles: true },
  'get-filehash': { readsFiles: true, forbidden: ['inputstream'], valued: ['algorithm'] },
  'set-location': { readsFiles: true, maxOperands: 1, forbidden: ['stackname'] },
  'get-location': { maxOperands: 0 },
  'get-date': text,
  'get-host': { maxOperands: 0 },
  'get-culture': { maxOperands: 0 },
  'get-command': text,
  'get-alias': text,
  'get-member': text,
  'get-process': { forbidden: ['computername', 'includeusername'] },
  'get-service': { forbidden: ['computername'] },
  'get-psdrive': text,
  'get-unique': text,
  'write-output': text,
  'write-host': text,
  'select-object': text,
  'sort-object': text,
  'group-object': text,
  'measure-object': text,
  'compare-object': text,
  'format-table': formats,
  'format-list': formats,
  'format-wide': formats,
  'out-string': text,
  'out-host': text,
  'out-null': text,
  'convertto-json': text,
  'convertfrom-json': text,
  'split-path': text,
  whoami: text,
  hostname: { maxOperands: 0 },
}

const PATH_PARAMETERS = ['path', 'literalpath', 'pspath', 'lp', 'fullname', 'filepath']
const NOT_READ_ONLY: ReadOnlyShape = { readOnly: false, readsFiles: false, operands: [] }

function abbreviates(names: readonly string[] | undefined, name: string): boolean {
  return names?.some((full) => full.startsWith(name)) === true
}

/**
 * Whether the command and its parameters can only read. File operands come
 * back in the host's path form; a call whose operands are not plain literal
 * paths is not read-only, since we cannot tell what it would read.
 */
export function powerShellReadOnlyShape(command: PowerShellCommand): ReadOnlyShape {
  if (command.redirects.length > 0 || command.name === undefined) return NOT_READ_ONLY
  if (command.words.some((word) => word.dynamic)) return NOT_READ_ONLY
  const [head, ...args] = command.words as [PowerShellWord, ...PowerShellWord[]]

  if (command.name === 'git') {
    // The program is the same one the POSIX list describes; only the spelling of paths differs.
    if (args.some((word) => word.glob === true)) return NOT_READ_ONLY
    const shape = readOnlyShape({ ...command, words: [{ ...head, text: 'git' }, ...args] })
    if (!shape.readOnly) return NOT_READ_ONLY
    const operands = shape.operands.map(gitOperand)
    if (operands.includes(undefined)) return NOT_READ_ONLY
    return { ...shape, operands: operands as string[] }
  }

  if (!Object.hasOwn(POWERSHELL_READ_ONLY, command.name)) return NOT_READ_ONLY
  const spec = POWERSHELL_READ_ONLY[command.name] as PowerShellReadOnly
  const positional: PowerShellWord[] = []
  const named: PowerShellWord[] = []
  let firstGiven = spec.firstPositional === undefined
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] as PowerShellWord
    if (word.quoted === true || !word.text.startsWith('-') || word.text === '-') {
      positional.push(word)
      continue
    }
    const colon = word.text.indexOf(':')
    const name = (colon === -1 ? word.text : word.text.slice(0, colon)).slice(1).toLowerCase()
    if (!/^[a-z]+$/.test(name)) return NOT_READ_ONLY
    if (abbreviates(spec.forbidden, name)) return NOT_READ_ONLY
    const namesPath = abbreviates(PATH_PARAMETERS, name)
    const valued = !namesPath && abbreviates(spec.valued, name)
    if (valued && spec.firstPositional?.startsWith(name) === true) firstGiven = true
    if (colon !== -1) {
      if (!valued) named.push({ text: word.text.slice(colon + 1), dynamic: false })
    } else if (valued) {
      index += 1
    }
  }
  if (!firstGiven) positional.shift()
  if (spec.maxOperands !== undefined && positional.length > spec.maxOperands) return NOT_READ_ONLY
  if (spec.readsFiles !== true) return { readOnly: true, readsFiles: false, operands: [] }

  const operands: string[] = []
  for (const word of [...positional, ...named]) {
    const path = plainPath(word.text)
    if (path === undefined) return NOT_READ_ONLY
    operands.push(path)
  }
  return { readOnly: true, readsFiles: true, operands }
}

/** Revisions such as `HEAD~2` are fine for git; anything shaped like a Windows-only path form is not. */
function gitOperand(text: string): string | undefined {
  if (/^[\w./@^~{}=:+-]*$/.test(text) && !/^[A-Za-z]:/.test(text) && !text.startsWith('~')) {
    return text
  }
  return plainPath(text)
}

/** The command as deny and ask rules may also see it: the program named without directory or suffix. */
export function ruleTexts(command: PowerShellCommand): string[] {
  const [head, ...rest] = command.words
  if (head === undefined || head.dynamic) return []
  const args = rest.map((word) => word.text)
  const base = head.text.slice(
    Math.max(head.text.lastIndexOf('\\'), head.text.lastIndexOf('/')) + 1,
  )
  const name = base.replace(/\.(exe|cmd|bat|ps1|com)$/i, '')
  return [[name, ...args].join(' '), [name.toLowerCase(), ...args].join(' ')]
}
