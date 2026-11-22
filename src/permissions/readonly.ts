import type { ShellRedirect, ShellWord, SimpleCommand } from './shell.ts'

/**
 * The built-in list of commands that only read. It is deliberately short:
 * a command earns a place only when no flag or operand can make it write,
 * execute another program or reach the network, or when those flags are
 * listed under `forbidden*`.
 */
export interface ReadOnlyCommand {
  /** Operands may name files, so they must stay inside the project. */
  readsFiles?: boolean
  /** Long options that disqualify the call; abbreviations count. */
  forbiddenLong?: readonly string[]
  /** Short option letters that disqualify the call, also inside clusters like `-la`. */
  forbiddenShort?: string
  /** Exact words that disqualify the call, for tools with single-dash long options. */
  forbiddenWords?: readonly string[]
  maxOperands?: number
  /** When present, any other flag disqualifies the call. */
  onlyFlags?: readonly string[]
  /** Subcommands; when present the first argument must be one of them. */
  sub?: Readonly<Record<string, ReadOnlyCommand>>
}

const files: ReadOnlyCommand = { readsFiles: true }
const gitRead: ReadOnlyCommand = {
  readsFiles: true,
  forbiddenLong: ['--output', '--ext-diff', '--open-files-in-pager'],
  forbiddenShort: 'O',
}
const gitListOnly: ReadOnlyCommand = {
  maxOperands: 0,
  onlyFlags: ['-a', '-r', '-v', '-vv', '-l', '-n', '--all', '--remotes', '--list', '--verbose'],
}
/** Recursive content search would read files that were never checked one by one. */
const grep: ReadOnlyCommand = {
  readsFiles: true,
  forbiddenShort: 'rRdf',
  forbiddenLong: ['--recursive', '--dereference-recursive', '--directories', '--file'],
}

export const READ_ONLY_COMMANDS: Readonly<Record<string, ReadOnlyCommand>> = {
  echo: {},
  printf: {},
  pwd: {},
  true: {},
  false: {},
  whoami: {},
  id: {},
  uname: {},
  nproc: {},
  basename: {},
  dirname: {},
  date: { maxOperands: 1, forbiddenShort: 'sf', forbiddenLong: ['--set', '--file'] },
  hostname: { maxOperands: 0, forbiddenShort: 'F', forbiddenLong: ['--file'] },
  which: {},
  cd: { readsFiles: true, maxOperands: 1 },
  ls: files,
  cat: files,
  head: files,
  tail: files,
  wc: { readsFiles: true, forbiddenLong: ['--files0-from'] },
  stat: files,
  du: { readsFiles: true, forbiddenLong: ['--files0-from'] },
  file: { readsFiles: true, forbiddenShort: 'Cf', forbiddenLong: ['--compile', '--files-from'] },
  tree: { readsFiles: true, forbiddenShort: 'o', forbiddenLong: ['--fromfile'] },
  nl: files,
  tac: files,
  cut: files,
  diff: {
    readsFiles: true,
    forbiddenShort: 'rN',
    forbiddenLong: ['--recursive', '--from-file', '--to-file'],
  },
  cmp: files,
  realpath: files,
  readlink: files,
  md5sum: files,
  sha1sum: files,
  sha256sum: files,
  grep,
  egrep: grep,
  fgrep: grep,
  sort: {
    readsFiles: true,
    forbiddenShort: 'oT',
    forbiddenLong: ['--output', '--compress-program', '--files0-from', '--temporary-directory'],
  },
  uniq: { readsFiles: true, maxOperands: 1 },
  find: {
    readsFiles: true,
    forbiddenWords: [
      '-delete',
      '-exec',
      '-execdir',
      '-ok',
      '-okdir',
      '-fprint',
      '-fprint0',
      '-fprintf',
      '-fls',
    ],
  },
  git: {
    sub: {
      status: gitRead,
      diff: gitRead,
      log: gitRead,
      show: gitRead,
      blame: gitRead,
      shortlog: gitRead,
      describe: gitRead,
      'rev-parse': gitRead,
      'rev-list': gitRead,
      'merge-base': gitRead,
      'ls-files': gitRead,
      'ls-tree': gitRead,
      'cat-file': gitRead,
      'show-ref': gitRead,
      branch: gitListOnly,
      tag: gitListOnly,
      remote: gitListOnly,
      stash: { sub: { list: gitRead } },
    },
  },
}

export interface ReadOnlyShape {
  /** The command and its flags can only read. Says nothing about where its operands point. */
  readOnly: boolean
  readsFiles: boolean
  /** Operand texts that may be paths, including `--flag=value` values. */
  operands: string[]
}

const NOT_READ_ONLY: ReadOnlyShape = { readOnly: false, readsFiles: false, operands: [] }

/** Redirections that cannot write a file: fd duplication and `/dev/null`. */
export function isHarmlessRedirect(redirect: ShellRedirect): boolean {
  if (redirect.target.dynamic) return false
  if (redirect.target.text === '/dev/null') return true
  return /[<>]&$/.test(redirect.op) && /^(\d+|-)$/.test(redirect.target.text)
}

export function readOnlyShape(command: SimpleCommand): ReadOnlyShape {
  if (command.assignments.length > 0) return NOT_READ_ONLY
  if (!command.redirects.every(isHarmlessRedirect)) return NOT_READ_ONLY
  if (command.words.some((word) => word.dynamic || word.glob === true)) return NOT_READ_ONLY
  const [head, ...rest] = command.words
  if (head === undefined) return NOT_READ_ONLY

  let spec = READ_ONLY_COMMANDS[head.text]
  let args = rest
  if (head.text === 'git' && args[0]?.text === '--no-pager') args = args.slice(1)
  while (spec?.sub !== undefined) {
    const name: ShellWord | undefined = args[0]
    spec =
      name === undefined || !Object.hasOwn(spec.sub, name.text) ? undefined : spec.sub[name.text]
    args = args.slice(1)
  }
  if (spec === undefined || !Object.hasOwn(READ_ONLY_COMMANDS, head.text)) return NOT_READ_ONLY

  const operands: string[] = []
  let positional = 0
  let flagsEnded = false
  for (const { text } of args) {
    if (flagsEnded || !text.startsWith('-') || text === '-') {
      operands.push(text)
      positional += 1
      continue
    }
    if (text === '--') {
      flagsEnded = true
      continue
    }
    if (spec.forbiddenWords?.includes(text)) return NOT_READ_ONLY
    if (spec.onlyFlags !== undefined && !spec.onlyFlags.includes(text)) return NOT_READ_ONLY
    const equals = text.indexOf('=')
    const name = equals === -1 ? text : text.slice(0, equals)
    if (text.startsWith('--')) {
      const abbreviates = (long: string): boolean => name.length >= 3 && long.startsWith(name)
      if (spec.forbiddenLong?.some(abbreviates)) return NOT_READ_ONLY
    } else if (spec.forbiddenWords === undefined) {
      const letters = spec.forbiddenShort ?? ''
      if ([...name.slice(1)].some((letter) => letters.includes(letter))) return NOT_READ_ONLY
    }
    if (equals !== -1) operands.push(text.slice(equals + 1))
    // A value may be attached to a short option, as in `-f/etc/passwd`.
    else if (!text.startsWith('--') && text.length > 2) operands.push(text.slice(2))
  }
  if (spec.maxOperands !== undefined && positional > spec.maxOperands) return NOT_READ_ONLY
  return { readOnly: true, readsFiles: spec.readsFiles === true, operands }
}
