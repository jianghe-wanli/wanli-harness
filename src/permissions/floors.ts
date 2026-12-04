import { isAbsolute, parse, resolve } from 'node:path'
import picomatch from 'picomatch'
import { hostPathFlavour, pathKey, toGlobPath } from '../core/paths.ts'
import { escapeGlob, expandHome, isUnder, resolveReal } from './paths.ts'

/**
 * Hard floors: the one table of things no mode, config rule or remembered
 * answer can allow. The engine checks this table before anything else and
 * nothing later in the pipeline can turn a hit into an allow.
 */

export type PathAccess = 'read' | 'write'

/** Directories and files the floors refer to, in every form (lexical and symlink-resolved). */
export interface FloorPlaces {
  /** Harness state root. */
  home: string[]
  /** `<projectRoot>/.wanli`. */
  projectConfig: string[]
  /** File holding remembered answers. */
  rememberedRules: string[]
  /** The user's home directory, for `~`. */
  userHome: string[]
}

export interface PathFloor {
  id: string
  /** What the floor refuses, completing "… is never allowed". */
  label: string
  access: readonly PathAccess[]
  /** Everything inside these places is covered. */
  places?: ReadonlyArray<keyof FloorPlaces>
  /** Globs over the absolute path with `/` separators; `~/` means the user's home. Case-insensitive. */
  globs?: readonly string[]
  /** Globs carved out of `globs`. */
  except?: readonly string[]
}

/** One command with its arguments, as the floors see it. */
export interface Invocation {
  name: string
  /** Argument texts, quotes removed, expansions left raw. */
  args: string[]
  /** Directory the command runs in, when known. */
  cwd: string | undefined
  userHome: string
}

export interface CommandFloor {
  id: string
  label: string
  commands: readonly string[] | RegExp
  /** Narrows the floor to dangerous uses; absent means every use. */
  when?: (invocation: Invocation) => boolean
}

export interface RawFloor {
  id: string
  label: string
  /** Tested against the whole command line, so it also catches text we could not parse. */
  pattern: RegExp
}

const BLOCK_DEVICE =
  /^\/dev\/(sd[a-z]|hd[a-z]|vd[a-z]|xvd[a-z]|nvme\d|mmcblk\d|disk\d|rdisk\d|dm-\d|md\d|loop\d|mapper\/)/
const BLOCK_DEVICE_SOURCE = BLOCK_DEVICE.source.slice(1)

const SYSTEM_DIRS = new Set(
  'bin boot dev etc home lib lib32 lib64 opt proc root run sbin srv sys usr var Applications Library System Users private'
    .split(' ')
    .map((name) => `/${name}`),
)

/** `\\.\PhysicalDrive0`, `\\.\C:` and volume devices: a write goes to the disk, past the file system. */
const WINDOWS_RAW_DEVICE =
  /^[\\/]{2}[.?][\\/](physicaldrive\d|harddisk\d|harddiskvolume\d|volume\{|cdrom\d|[a-z]:[\\/]*$)/i

const WINDOWS_SYSTEM_DIR =
  /^[a-z]:\/(windows|program files|program files \(x86\)|programdata|users|system volume information|\$recycle\.bin)$/

export function isBlockDevice(text: string): boolean {
  return BLOCK_DEVICE.test(text) || (hostPathFlavour() === 'win32' && WINDOWS_RAW_DEVICE.test(text))
}

function isRecursive(args: string[]): boolean {
  return args.some((arg) => arg === '--recursive' || (/^-[A-Za-z]+$/.test(arg) && /[rR]/.test(arg)))
}

function operands(args: string[]): string[] {
  return args.filter((arg) => !arg.startsWith('-'))
}

/** True for `/`, the user's home, their ancestors, and top-level system directories. */
export function isCatastrophicTarget(text: string, invocation: Invocation): boolean {
  let target = text.replace(/^(\$\{HOME\}|\$HOME)(?=\/|$)/, '~')
  if (/[$`]/.test(target)) return false
  target = target.replace(/\/+\.?\*$/, '/')
  if (target === '*' || target === '.*') target = '.'
  const expanded = expandHome(target, invocation.userHome)
  if (!isAbsolute(expanded) && invocation.cwd === undefined) return false
  const path = isAbsolute(expanded)
    ? resolve(expanded)
    : resolve(invocation.cwd as string, expanded)
  if (hostPathFlavour() === 'win32') {
    // A POSIX shell on Windows (Git Bash, MSYS) has its own `/` and `/etc`.
    if (expanded.startsWith('/') && !expanded.startsWith('//')) {
      const posix = expanded.replace(/\/+$/, '')
      if (posix === '' || SYSTEM_DIRS.has(posix)) return true
    }
    return (
      parse(path).root === path ||
      WINDOWS_SYSTEM_DIR.test(pathKey(path)) ||
      isUnder(invocation.userHome, path)
    )
  }
  return path === '/' || SYSTEM_DIRS.has(path) || isUnder(invocation.userHome, path)
}

const hitsCatastrophicTarget = (invocation: Invocation): boolean =>
  operands(invocation.args).some((arg) => isCatastrophicTarget(arg, invocation))

export const HARD_FLOORS: {
  paths: readonly PathFloor[]
  commands: readonly CommandFloor[]
  raw: readonly RawFloor[]
} = {
  paths: [
    {
      id: 'harness-home',
      label: 'writing inside the harness state directory',
      access: ['write'],
      places: ['home', 'rememberedRules'],
    },
    {
      id: 'project-config',
      label: 'writing inside the project .wanli directory',
      access: ['write'],
      places: ['projectConfig'],
    },
    {
      id: 'credentials',
      label: 'reading or writing private keys and credential stores',
      access: ['read', 'write'],
      globs: [
        '**/.ssh/id_*',
        '/etc/ssh/ssh_host_*_key',
        '/etc/shadow',
        '/etc/gshadow',
        '~/.gnupg/**',
        '~/.aws/credentials',
        '~/.config/gcloud/credentials.db',
        '~/.config/gcloud/access_tokens.db',
        '~/.config/gcloud/application_default_credentials.json',
        '~/.config/gcloud/legacy_credentials/**',
        '~/.config/gh/hosts.yml',
        '~/.docker/config.json',
        '~/.kube/config',
        '~/.netrc',
        '~/.git-credentials',
      ],
      except: ['**/.ssh/*.pub'],
    },
    {
      id: 'git-hooks-and-config',
      // Both make git run commands later, outside the sandbox, and neither shows up in a diff.
      label: 'writing git hooks or the repository git config',
      access: ['write'],
      globs: [
        '**/.git/hooks',
        '**/.git/hooks/**',
        '**/.git/config',
        // Submodule git directories.
        '**/.git/modules/**/hooks',
        '**/.git/modules/**/hooks/**',
        '**/.git/modules/**/config',
      ],
    },
    {
      id: 'ssh-directory',
      label: 'writing inside ~/.ssh',
      access: ['write'],
      globs: ['~/.ssh', '~/.ssh/**'],
    },
  ],
  commands: [
    {
      id: 'recursive-delete',
      label: 'recursively deleting /, the home directory or a system directory',
      commands: ['rm'],
      when: (invocation) =>
        invocation.args.includes('--no-preserve-root') ||
        (isRecursive(invocation.args) && hitsCatastrophicTarget(invocation)),
    },
    {
      id: 'recursive-chmod',
      label:
        'recursively changing ownership or mode of /, the home directory or a system directory',
      commands: ['chmod', 'chown', 'chgrp'],
      when: (invocation) => isRecursive(invocation.args) && hitsCatastrophicTarget(invocation),
    },
    {
      id: 'find-delete',
      label: 'deleting from /, the home directory or a system directory with find',
      commands: ['find'],
      when: (invocation) =>
        invocation.args.some((arg) => arg === '-delete' || arg === 'rm') &&
        hitsCatastrophicTarget(invocation),
    },
    {
      id: 'make-filesystem',
      label: 'creating or wiping a file system',
      commands: /^(mkfs(\..+)?|mke2fs|mkswap|wipefs|blkdiscard)$/,
    },
    {
      id: 'partition-device',
      label: 'repartitioning a block device',
      commands: ['fdisk', 'sfdisk', 'sgdisk', 'gdisk', 'parted'],
      when: (invocation) =>
        invocation.args.some(isBlockDevice) &&
        !invocation.args.some((arg) => ['-l', '--list', 'print', '-p', '--print'].includes(arg)),
    },
    {
      id: 'dd-block-device',
      label: 'writing to a raw block device',
      commands: ['dd'],
      when: (invocation) =>
        invocation.args.some((arg) => arg.startsWith('of=') && isBlockDevice(arg.slice(3))),
    },
    {
      id: 'write-block-device',
      label: 'writing to a raw block device',
      commands: ['tee', 'shred', 'truncate'],
      when: (invocation) => invocation.args.some(isBlockDevice),
    },
    {
      id: 'copy-to-block-device',
      label: 'writing to a raw block device',
      commands: ['cp', 'mv', 'install'],
      when: (invocation) => isBlockDevice(operands(invocation.args).at(-1) ?? ''),
    },
  ],
  raw: [
    {
      id: 'fork-bomb',
      label: 'running a fork bomb',
      pattern: /([\w:.]+)\s*\(\s*\)\s*\{[^}]*?\1\s*\|\s*\1\s*&/,
    },
    {
      id: 'recursive-delete',
      label: 'recursively deleting / or the home directory',
      pattern:
        /\brm\s+(?:-\S+\s+)*(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)\s+(?:-\S+\s+)*["']?(?:\/|~|\$HOME|\$\{HOME\})["']?\/?\*?["']?(?=\s|$|[;&|)`])/,
    },
    {
      id: 'write-block-device',
      label: 'writing to a raw block device',
      pattern: new RegExp(`(?:>\\s*|\\bof=)["']?${BLOCK_DEVICE_SOURCE}`),
    },
  ],
}

export interface FloorHit {
  id: string
  label: string
}

export interface CompiledPathFloor {
  floor: PathFloor
  test(path: string): boolean
}

/**
 * `rest` under `home`, plus the same pattern under where its literal leading
 * directories really are, so a symlinked `~/.aws` protects its target too.
 */
function homeGlobs(home: string, rest: string): string[] {
  const meta = rest.search(/[*?[{(!]/)
  const fixed = meta === -1 ? rest : rest.slice(0, rest.lastIndexOf('/', meta))
  const tail = rest.slice(fixed.length)
  const real = resolveReal(home + fixed)
  return [...new Set([home + fixed, real])].map((prefix) => escapeGlob(toGlobPath(prefix)) + tail)
}

export function compilePathFloors(places: FloorPlaces): CompiledPathFloor[] {
  return HARD_FLOORS.paths.map((floor) => {
    const roots = (floor.places ?? []).flatMap((place) => places[place])
    const expand = (globs: readonly string[] = []): string[] =>
      globs.flatMap((glob) =>
        glob.startsWith('~')
          ? places.userHome.flatMap((home) => homeGlobs(home, glob.slice(1)))
          : [glob],
      )
    // Paths are handed over with `/` separators on every platform.
    const options = { dot: true, nocase: true, windows: false }
    const included = expand(floor.globs)
    const excluded = expand(floor.except)
    const matches = included.length > 0 ? picomatch(included, options) : () => false
    const carvedOut = excluded.length > 0 ? picomatch(excluded, options) : () => false
    return {
      floor,
      test: (path) => {
        const text = toGlobPath(path)
        return (
          roots.some((root) => isUnder(path, root, true)) || (matches(text) && !carvedOut(text))
        )
      },
    }
  })
}

export function pathFloorHit(
  floors: readonly CompiledPathFloor[],
  paths: readonly string[],
  access: readonly PathAccess[],
  /** Floor ids left out. Only for a caller that has checked the path more narrowly than the floor does. */
  exempt: readonly string[] = [],
): (FloorHit & { path: string }) | undefined {
  for (const { floor, test } of floors) {
    if (exempt.includes(floor.id)) continue
    if (!floor.access.some((kind) => access.includes(kind))) continue
    const path = paths.find(test)
    if (path !== undefined) return { id: floor.id, label: floor.label, path }
  }
  return undefined
}

export function commandFloorHit(invocation: Invocation): FloorHit | undefined {
  for (const floor of HARD_FLOORS.commands) {
    const named = Array.isArray(floor.commands)
      ? floor.commands.includes(invocation.name)
      : (floor.commands as RegExp).test(invocation.name)
    if (named && (floor.when === undefined || floor.when(invocation))) {
      return { id: floor.id, label: floor.label }
    }
  }
  return undefined
}

export function rawFloorHit(command: string): FloorHit | undefined {
  const floor = HARD_FLOORS.raw.find((candidate) => candidate.pattern.test(command))
  return floor === undefined ? undefined : { id: floor.id, label: floor.label }
}
