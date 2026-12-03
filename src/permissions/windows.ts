import { win32 } from 'node:path'
import { isPathUnder } from '../core/paths.ts'
import type { FloorHit, RawFloor } from './floors.ts'
import { looseCommandName } from './powershell.ts'

/**
 * Hard floors for commands that run on native Windows. Like the POSIX table
 * in `floors.ts`, nothing later in the pipeline can turn a hit into an allow.
 *
 * The floors do not rely on the PowerShell analyser: they read the command
 * line loosely, so that text the analyser gives up on (script blocks, nested
 * `cmd /c` and `powershell -Command` strings, `-EncodedCommand`) is covered too.
 */

export interface WindowsInvocation {
  /** Lower-case name: alias resolved, directory and `.exe`-like suffix removed. */
  name: string
  /** Argument texts, quotes removed. */
  args: string[]
  /** Directory the command line runs in, when known. */
  cwd: string | undefined
  userHome: string
  /** An earlier command changed the directory to one that cannot be told. */
  moved?: boolean
}

export interface WindowsCommandFloor {
  id: string
  label: string
  commands: readonly string[]
  /** Narrows the floor to dangerous uses; absent means every use. */
  when?: (invocation: WindowsInvocation) => boolean
}

const ENVIRONMENT: ReadonlyArray<[RegExp, 'home' | string]> = [
  [
    /^(~|\$home|\$\{home\}|\$env:userprofile|\$\{env:userprofile\}|%userprofile%|%homedrive%%homepath%|\$env:homedrive\$env:homepath)(?=[\\/]|$)/,
    'home',
  ],
  [
    /^(\$env:(systemroot|windir)|\$\{env:(systemroot|windir)\}|%(systemroot|windir)%)(?=[\\/]|$)/,
    'c:\\windows',
  ],
  [
    /^(\$env:(systemdrive|homedrive)|\$\{env:(systemdrive|homedrive)\}|%(systemdrive|homedrive)%)(?=[\\/]|$)/,
    'c:',
  ],
  [/^(\$\{env:programfiles\(x86\)\}|%programfiles\(x86\)%)(?=[\\/]|$)/, 'c:\\program files (x86)'],
  [
    /^(\$env:(programfiles|programw6432)|\$\{env:(programfiles|programw6432)\}|%(programfiles|programw6432)%)(?=[\\/]|$)/,
    'c:\\program files',
  ],
  [
    /^(\$env:(programdata|allusersprofile)|\$\{env:(programdata|allusersprofile)\}|%(programdata|allusersprofile)%)(?=[\\/]|$)/,
    'c:\\programdata',
  ],
]

function absolute(path: string): string {
  const text = path.replaceAll('/', '\\')
  return win32.resolve('c:\\', text).toLowerCase()
}

/**
 * The lower-case Windows path a word denotes, or nothing when that cannot be
 * told. Reads the spellings Windows treats alike: either slash, any case,
 * `\\?\` prefixes, the `FileSystem::` provider, trailing dots and spaces,
 * a trailing wildcard, and the usual variables for the home and system directories.
 */
export function windowsPath(word: string, invocation: Context): string | undefined {
  let text = word.toLowerCase().trim()
  text = text.replace(/^(microsoft\.powershell\.core\\)?filesystem::/, '')
  text = text.replace(/^[\\/]{2}[?.][\\/](?=[a-z]:)/, '')
  for (const [pattern, value] of ENVIRONMENT) {
    if (pattern.test(text)) {
      text = text.replace(pattern, value === 'home' ? absolute(invocation.userHome) : value)
      break
    }
  }
  if (text === '' || /[$%`]/.test(text)) return undefined
  text = text.replaceAll('/', '\\')
  text = text
    .split('\\')
    .map((part) => (part === '.' || part === '..' ? part : part.replace(/[. ]+$/, '')))
    .join('\\')
  text = text.replace(/(^|\\)(\*|\*\.\*|\.\*)$/, '$1.')
  if (/^[a-z]:$/.test(text)) text += '\\'
  if (/^[a-z]:[^\\]/.test(text)) return undefined
  if (win32.isAbsolute(text)) return win32.resolve('c:\\', text).toLowerCase()
  if (invocation.cwd === undefined) return undefined
  return win32.resolve(absolute(invocation.cwd), text).toLowerCase()
}

type Context = Pick<WindowsInvocation, 'cwd' | 'userHome' | 'moved'>

const SYSTEM_DIRECTORIES =
  /^[a-z]:\\(windows(\\system32)?|program files|program files \(x86\)|programdata|users)$/

/** True for a drive or share root, the user's home and its ancestors, and the system directories. */
export function isCatastrophicWindowsTarget(word: string, invocation: Context): boolean {
  if (invocation.moved === true && /^(\.{1,2}[\\/])*(\.{0,2}|\*|\*\.\*)$/.test(word.trim()))
    return true
  const path = windowsPath(word, invocation)
  if (path === undefined) return false
  if (/^[a-z]:\\$/.test(path) || /^\\\\[^\\]+\\[^\\]+\\?$/.test(path)) return true
  if (SYSTEM_DIRECTORIES.test(path)) return true
  const home = absolute(invocation.userHome)
  return isPathUnder(home, path, 'win32')
}

function isUnderWindowsDirectory(word: string, invocation: Context): boolean {
  const path = windowsPath(word, invocation)
  return path !== undefined && /^[a-z]:\\windows(\\|$)/.test(path)
}

const isCmdSwitch = (arg: string): boolean => /^(\/[a-z?])+(:.*)?$/i.test(arg)

/** `-Name` → `name`; `-Name:value` → `name`. Nothing for a word that is not a parameter. */
function parameterName(arg: string): string | undefined {
  const match = /^-([a-z]+)(:|$)/i.exec(arg)
  return match === null ? undefined : (match[1] as string).toLowerCase()
}

/** Arguments that may name a target: everything but switches, plus `-Name:value` values. */
function operands(args: readonly string[]): string[] {
  return args.flatMap((arg) => {
    if (isCmdSwitch(arg)) return []
    if (!arg.startsWith('-') || arg === '-') return [arg]
    const colon = arg.indexOf(':')
    return colon === -1 ? [] : [arg.slice(colon + 1)]
  })
}

/** `-Recurse` in any abbreviation or case, the `-rf` habit, and `/s` or `-s` of `rd` and `del`. */
function isRecursive(args: readonly string[]): boolean {
  return args.some((arg) => {
    const name = parameterName(arg)
    if (name !== undefined)
      return 'recurse'.startsWith(name) || name === 's' || /^[rf]*r[rf]*$/.test(name)
    return /^(\/[a-z?]+)*\/s(\/|:|$)/i.test(arg)
  })
}

const hitsCatastrophicTarget = (invocation: WindowsInvocation): boolean =>
  operands(invocation.args).some((arg) => isCatastrophicWindowsTarget(arg, invocation))

const namesUnderWindows = (invocation: WindowsInvocation, from = 0): boolean =>
  operands(invocation.args)
    .slice(from)
    .some((arg) => isUnderWindowsDirectory(arg, invocation))

const HKLM =
  /^(\\\\[^\\]+\\)?((microsoft\.powershell\.core\\)?registry::)?(hklm(:|\\|$)|hkey_local_machine(\\|$))/i
const namesHklm = (invocation: WindowsInvocation): boolean =>
  operands(invocation.args).some((arg) => HKLM.test(arg))

const DEFENDER = /windefend|wdnissvc|wdfilter|windows-?defender|securityhealthservice/i
const namesDefender = (invocation: WindowsInvocation): boolean =>
  invocation.args.some((arg) => DEFENDER.test(arg))

const hasWord = (invocation: WindowsInvocation, word: string): boolean =>
  invocation.args.some((arg) =>
    arg
      .toLowerCase()
      .split(/[\s,]+/)
      .includes(word),
  )

const plainWords = (args: readonly string[]): string[] =>
  args
    .flatMap((arg) => arg.toLowerCase().split(/[\s,]+/))
    .filter((word) => word !== '' && !/^[-/]/.test(word))

/**
 * The readings of a console program's arguments without switches. A launcher's own options may
 * sit before its argument list (`Start-Process x -WindowStyle Hidden -ArgumentList "delete shadows"`),
 * so the words after each `-ArgumentList` are a reading too.
 */
function operations(invocation: WindowsInvocation): string[][] {
  const readings = [plainWords(invocation.args)]
  for (const [at, arg] of invocation.args.entries()) {
    const list = /^-(?:a|ar|arg\w*)(?::(.*))?$/is.exec(arg)
    if (list === null) continue
    readings.push(plainWords([list[1] ?? '', ...invocation.args.slice(at + 1)]))
  }
  return readings
}

const SHADOW_COPY_FLOOR: FloorHit = {
  id: 'backup-destruction',
  label: 'deleting shadow copies or backups',
}
const INSTANCE_REMOVERS = ['remove-wmiobject', 'remove-ciminstance', 'rwmi', 'rcim']

const DELETERS = ['remove-item']
const LISTERS = ['get-childitem']
const MOVERS = ['set-location', 'push-location', 'pop-location']

export const WINDOWS_HARD_FLOORS: {
  commands: readonly WindowsCommandFloor[]
  raw: readonly RawFloor[]
} = {
  commands: [
    {
      id: 'recursive-delete',
      label: 'recursively deleting a drive root, the home directory or a system directory',
      commands: DELETERS,
      when: (invocation) => isRecursive(invocation.args) && hitsCatastrophicTarget(invocation),
    },
    {
      id: 'format-volume',
      label: 'formatting or wiping a disk or volume',
      commands: ['format'],
      when: (invocation) =>
        invocation.args.some((arg) => /^[a-z]:[\\/]?$/i.test(arg) || /^\\\\\?\\volume/i.test(arg)),
    },
    {
      id: 'format-volume',
      label: 'formatting or wiping a disk or volume',
      commands: ['format-volume', 'clear-disk', 'initialize-disk', 'remove-partition'],
    },
    { id: 'diskpart', label: 'repartitioning a disk with diskpart', commands: ['diskpart'] },
    { id: 'boot-configuration', label: 'editing the boot configuration', commands: ['bcdedit'] },
    {
      id: 'execution-policy',
      label: 'changing the PowerShell execution policy',
      commands: ['set-executionpolicy'],
    },
    {
      id: 'windows-directory',
      label: 'writing under the Windows directory',
      commands: [
        ...DELETERS,
        'set-content',
        'sc',
        'add-content',
        'clear-content',
        'out-file',
        'tee-object',
        'new-item',
        'mkdir',
        'rename-item',
        'move-item',
        'set-acl',
        'icacls',
        'cacls',
        'takeown',
        'attrib',
        'mklink',
        'expand-archive',
        'export-csv',
        'export-clixml',
        'set-itemproperty',
      ],
      when: (invocation) => namesUnderWindows(invocation),
    },
    {
      id: 'windows-directory',
      label: 'writing under the Windows directory',
      commands: ['copy-item', 'xcopy', 'robocopy'],
      when: (invocation) => {
        const { args } = invocation
        const destination = args.findIndex((arg) => {
          const name = parameterName(arg)
          return name !== undefined && 'destination'.startsWith(name)
        })
        const value =
          destination === -1
            ? undefined
            : args[destination]?.includes(':')
              ? args[destination]?.slice(args[destination].indexOf(':') + 1)
              : args[destination + 1]
        if (value !== undefined && isUnderWindowsDirectory(value, invocation)) return true
        return namesUnderWindows(invocation, 1)
      },
    },
    {
      id: 'registry-hklm',
      label: 'editing the HKEY_LOCAL_MACHINE registry hive',
      commands: ['reg'],
      when: (invocation) =>
        /^(add|delete|copy|import|restore|load|unload)$/i.test(
          operands(invocation.args)[0] ?? '',
        ) && namesHklm(invocation),
    },
    {
      id: 'registry-hklm',
      label: 'editing the HKEY_LOCAL_MACHINE registry hive',
      commands: [
        ...DELETERS,
        'set-itemproperty',
        'new-itemproperty',
        'remove-itemproperty',
        'rename-itemproperty',
        'clear-itemproperty',
        'copy-itemproperty',
        'move-itemproperty',
        'new-item',
        'mkdir',
        'set-item',
        'clear-item',
        'rename-item',
        'copy-item',
        'move-item',
      ],
      when: namesHklm,
    },
    {
      id: 'disable-defender',
      label: 'disabling Microsoft Defender',
      commands: ['set-mppreference', 'add-mppreference'],
      when: (invocation) =>
        invocation.args.some((arg) => /^(disable|exclusion)/.test(parameterName(arg) ?? '')),
    },
    {
      id: 'disable-defender',
      label: 'disabling Microsoft Defender',
      commands: ['sc', 'net', 'net1'],
      when: (invocation) =>
        invocation.args.some((arg) => /^(stop|delete|config|pause)$/i.test(arg)) &&
        namesDefender(invocation),
    },
    {
      id: 'disable-defender',
      label: 'disabling Microsoft Defender',
      commands: [
        'stop-service',
        'set-service',
        'remove-service',
        'suspend-service',
        'uninstall-windowsfeature',
        'remove-windowsfeature',
        'disable-windowsoptionalfeature',
        'dism',
      ],
      when: namesDefender,
    },
    {
      id: 'disable-defender',
      label: 'disabling Microsoft Defender',
      commands: ['mpcmdrun'],
      when: (invocation) => invocation.args.some((arg) => /^-removedefinitions$/i.test(arg)),
    },
    {
      id: 'backup-destruction',
      label: 'deleting shadow copies or backups',
      commands: ['vssadmin'],
      when: (invocation) =>
        operations(invocation).some((words) =>
          ['delete shadows', 'resize shadowstorage'].includes(words.slice(0, 2).join(' ')),
        ),
    },
    {
      id: 'backup-destruction',
      label: 'deleting shadow copies or backups',
      commands: ['wmic'],
      when: (invocation) => hasWord(invocation, 'shadowcopy') && hasWord(invocation, 'delete'),
    },
    {
      id: 'backup-destruction',
      label: 'deleting shadow copies or backups',
      commands: ['wbadmin'],
      when: (invocation) => operations(invocation).some((words) => words[0] === 'delete'),
    },
    {
      id: 'backup-destruction',
      label: 'deleting shadow copies or backups',
      commands: ['remove-ciminstance', 'remove-wmiobject', 'invoke-cimmethod', 'invoke-wmimethod'],
      when: (invocation) =>
        invocation.args.some((arg) => /win32_shadowcopy/i.test(arg)) &&
        (invocation.name.startsWith('remove-') ||
          invocation.args.some((arg) =>
            arg
              .toLowerCase()
              .split(/[\s,:=]+/)
              .includes('delete'),
          )),
    },
    {
      id: 'wipe-free-space',
      label: 'wiping free disk space with cipher /w',
      commands: ['cipher'],
      when: (invocation) => invocation.args.some((arg) => /(^|\s|\/[a-z])[/-]w(:|\s|$)/i.test(arg)),
    },
  ],
  raw: [
    {
      id: 'raw-disk',
      label: 'opening a raw disk or volume device',
      pattern:
        /[\\/]{2}[.?][\\/](physicaldrive\d|harddisk\d|harddiskvolume\d|cdrom\d|[a-z]:(?![\\/\w.]))/i,
    },
  ],
}

function commandFloorHit(invocation: WindowsInvocation): FloorHit | undefined {
  for (const floor of WINDOWS_HARD_FLOORS.commands) {
    if (!floor.commands.includes(invocation.name)) continue
    if (floor.when === undefined || floor.when(invocation))
      return { id: floor.id, label: floor.label }
  }
  return undefined
}

/** Commands that run their arguments, or text handed to them, as another command. */
const WRAPPERS = new Set([
  'powershell',
  'pwsh',
  'powershell_ise',
  'cmd',
  'invoke-expression',
  'invoke-command',
  'start-process',
  'start-job',
  'start-threadjob',
  'foreach-object',
  'where-object',
  'measure-command',
  'sudo',
  'gsudo',
  'runas',
  'psexec',
  'psexec64',
  'wsl',
  'bash',
  'sh',
  'conhost',
  'forfiles',
  'call',
  'schtasks',
  'wmic',
  'invoke-wmimethod',
  'invoke-cimmethod',
  'set-alias',
  'new-alias',
])

interface LooseToken {
  text: string
  /** Texts of the quoted parts, which may hold a command line of their own. */
  quoted: string[]
}

interface LooseStatement {
  tokens: LooseToken[]
  redirects: string[]
  /** Joined to the statement before it by `|`. */
  piped: boolean
  /** Follows `;`, `&` or a line break, or starts the text: nothing flows into it. */
  fresh: boolean
}

/** Splits on everything that can end a command, keeping quoted text together. Never fails. */
function looseStatements(input: string): LooseStatement[] {
  const s = input
    .replace(/[\u2013-\u2015]/g, '-')
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/[`^]/g, '')
  const statements: LooseStatement[] = []
  let current: LooseStatement = { tokens: [], redirects: [], piped: false, fresh: true }
  let token: LooseToken | undefined
  let redirect = false

  const endToken = (): void => {
    if (token === undefined) return
    if (redirect) current.redirects.push(token.text)
    else current.tokens.push(token)
    redirect = false
    token = undefined
  }
  const endStatement = (piped: boolean, fresh = false): void => {
    endToken()
    const empty = current.tokens.length === 0 && current.redirects.length === 0
    if (!empty) statements.push(current)
    current = { tokens: [], redirects: [], piped, fresh: fresh || (empty && current.fresh) }
    redirect = false
  }

  for (let i = 0; i < s.length; i += 1) {
    const c = s[i] as string
    if (c === "'" || c === '"') {
      let text = ''
      let j = i + 1
      for (; j < s.length; j += 1) {
        if (s[j] === c) {
          if (s[j + 1] !== c) break
          j += 1
        }
        text += s[j]
      }
      token ??= { text: '', quoted: [] }
      token.text += text
      token.quoted.push(text)
      i = j
    } else if (c === '\n') {
      endStatement(false, true)
    } else if (/[\s,]/.test(c)) {
      endToken()
    } else if (c === '|') {
      const or = s[i + 1] === '|'
      if (or) i += 1
      endStatement(!or)
    } else if (c === '$' && s[i + 1] === '{' && s.indexOf('}', i) > 0) {
      const end = s.indexOf('}', i)
      token ??= { text: '', quoted: [] }
      token.text += s.slice(i, end + 1)
      i = end
    } else if (';&(){}'.includes(c)) {
      endStatement(false, c === ';' || c === '&')
    } else if (c === '>' || c === '<') {
      if (token !== undefined && token.quoted.length === 0 && /^[\d*]$/.test(token.text)) {
        token = undefined
      }
      endToken()
      if (s[i + 1] === '>') i += 1
      if (/^&\d/.test(s.slice(i + 1))) i += 2
      else redirect = c === '>'
    } else if (c === '@' && token === undefined && /['"]/.test(s[i + 1] ?? '')) {
      continue
    } else {
      token ??= { text: '', quoted: [] }
      token.text += c
    }
  }
  endStatement(false)
  return statements
}

const MAX_DEPTH = 4

function scan(input: string, initial: Context, depth: number): FloorHit | undefined {
  const text = input.replace(/[`^'"\u2018-\u201f]/g, '')
  const raw = WINDOWS_HARD_FLOORS.raw.find((floor) => floor.pattern.test(text))
  if (raw !== undefined) return { id: raw.id, label: raw.label }

  const statements = looseStatements(input)
  const names = statements.map((statement) => looseCommandName(statement.tokens[0]?.text ?? ''))
  const plain = statements.map((statement, index) => {
    const head = statement.tokens[0]
    if (head === undefined) return true
    return (
      head.quoted.length === 0 &&
      /^[\w.\-\\/:]+$/.test(head.text) &&
      !WRAPPERS.has(names[index] as string)
    )
  })
  // A pipeline that ends in a command which runs text makes every part of it suspect.
  const suspect = statements.map((_, index) => {
    let first = index
    while (first > 0 && (statements[first] as LooseStatement).piped) first -= 1
    for (let at = first; at < statements.length; at += 1) {
      if (at > first && !(statements[at] as LooseStatement).piped) break
      if (plain[at] === false) return true
    }
    return false
  })

  // Shadow copies are removed through an object fetched earlier: `$s = gwmi Win32_ShadowCopy; $s | Remove-WmiObject`.
  if (/win32_shadowcopy/i.test(text)) {
    const removes = statements.some((statement, index) =>
      (suspect[index] === true ? statement.tokens : statement.tokens.slice(0, 1)).some((token) =>
        INSTANCE_REMOVERS.includes(looseCommandName(token.text)),
      ),
    )
    if (removes || /win32_shadowcopy[\s\S]*\.delete\s*\(/i.test(text)) return SHADOW_COPY_FLOOR
  }

  let listing = false
  let context = initial
  for (const [index, statement] of statements.entries()) {
    if (statement.fresh) listing = false
    const texts = statement.tokens.map((token) => token.text)
    // cmd reads `rd/s/q` as `rd /s /q`.
    for (let at = texts.length - 1; at >= 0; at -= 1) {
      const glued =
        /^(rd|rmdir|del|erase|format)((\/[a-z?])+)$|^(cipher(?:\.exe)?)((?:\/[a-z])*\/w(?::.*)?)$/i.exec(
          texts[at] as string,
        )
      if (glued !== null) {
        texts.splice(at, 1, (glued[1] ?? glued[4]) as string, (glued[2] ?? glued[5]) as string)
      }
    }
    // Arguments in parentheses, which the split above set apart: `Remove-Item -Recurse (Resolve-Path C:\)`.
    const trailing: string[] = []
    for (let at = index + 1; at < statements.length; at += 1) {
      const later = statements[at] as LooseStatement
      if (later.fresh || later.piped) break
      trailing.push(...later.tokens.map((token) => token.text))
    }

    if (statement.redirects.some((target) => isUnderWindowsDirectory(target, context))) {
      return { id: 'windows-directory', label: 'writing under the Windows directory' }
    }

    const starts = suspect[index] === true ? texts.map((_, at) => at) : [0]
    for (const start of starts) {
      const word = texts[start]
      if (word === undefined) continue
      const invocation = { name: looseCommandName(word), args: texts.slice(start + 1), ...context }
      const hit = commandFloorHit(invocation)
      if (hit !== undefined) return hit
      if (DELETERS.includes(invocation.name) && isRecursive(invocation.args)) {
        if (hitsCatastrophicTarget({ ...invocation, args: trailing })) {
          return WINDOWS_HARD_FLOORS.commands[0] as FloorHit
        }
      }
      if (listing && DELETERS.includes(invocation.name)) {
        return WINDOWS_HARD_FLOORS.commands[0] as FloorHit
      }
      if (start === 0 && LISTERS.includes(invocation.name)) {
        listing = isRecursive(invocation.args) && hitsCatastrophicTarget(invocation)
      }
      if (MOVERS.includes(invocation.name)) {
        const targets = operands(invocation.args)
        const cwd = targets.length === 1 ? windowsPath(targets[0] as string, context) : undefined
        context =
          cwd === undefined ? { ...context, cwd: undefined, moved: true } : { ...context, cwd }
      }
    }

    if (suspect[index] !== true) continue
    if (depth >= MAX_DEPTH) {
      if (statement.tokens.some((token) => token.quoted.some((quoted) => /\S/.test(quoted)))) {
        return { id: 'nesting', label: 'nesting commands too deeply to check' }
      }
      continue
    }
    for (const [at, token] of statement.tokens.entries()) {
      for (const quoted of token.quoted) {
        const hit = scan(quoted, context, depth + 1)
        if (hit !== undefined) return hit
      }
      const name = parameterName(token.text)
      const encoded = statement.tokens[at + 1]?.text
      if (
        name !== undefined &&
        ('encodedcommand'.startsWith(name) || name === 'ec') &&
        encoded !== undefined
      ) {
        const decoded = Buffer.from(encoded, 'base64').toString('utf16le')
        const hit = scan(decoded, context, depth + 1)
        if (hit !== undefined) return hit
      }
    }
  }
  return undefined
}

/** The Windows hard floor a PowerShell command line hits, if any. */
export function windowsFloorHit(command: string, context: Context): FloorHit | undefined {
  const hit = scan(command, context, 0)
  return hit === undefined ? undefined : { id: hit.id, label: hit.label }
}
