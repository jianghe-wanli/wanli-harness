import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { GIT_NULL } from './git.ts'
import { createCheckpointer, type CheckpointerOptions } from './index.ts'

/** Test helpers: a project and a shadow directory in a temp directory of their own. */
export interface Workspace {
  /** Temp directory holding everything of this test. */
  base: string
  root: string
  storeDir: string
  warnings: string[]
  checkpointer(options?: Partial<CheckpointerOptions>): ReturnType<typeof createCheckpointer>
  write(path: string, content: string | Buffer, mode?: number): void
  read(path: string): string
  exists(path: string): boolean
  remove(path: string): void
  /** Runs real git inside the project (or `cwd`), without the user's configuration. */
  projectGit(args: string[], cwd?: string): string
  /** Paths recorded in checkpoint `id`, with their git modes. */
  recorded(id: string): Map<string, string>
  cleanup(): void
}

const CLEAN_ENV = {
  PATH: process.env.PATH ?? '',
  GIT_CONFIG_GLOBAL: GIT_NULL,
  GIT_CONFIG_SYSTEM: GIT_NULL,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@localhost',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@localhost',
}

export function createWorkspace(): Workspace {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-checkpoint-')))
  const root = join(base, 'project')
  const storeDir = join(base, 'home', 'checkpoints')
  mkdirSync(root)
  const warnings: string[] = []
  const workspace: Workspace = {
    base,
    root,
    storeDir,
    warnings,
    checkpointer(options = {}) {
      return createCheckpointer({
        projectRoot: root,
        storeDir,
        onWarning: (warning) => warnings.push(warning),
        // Housekeeping would outlive the temp directory.
        gcLooseObjects: Number.MAX_SAFE_INTEGER,
        ...options,
      })
    },
    write(path, content, mode) {
      const file = join(root, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, content)
      if (mode !== undefined) chmodSync(file, mode)
    },
    read: (path) => readFileSync(join(root, path), 'utf8'),
    exists: (path) => lstatSync(join(root, path), { throwIfNoEntry: false }) !== undefined,
    remove: (path) => rmSync(join(root, path), { recursive: true, force: true }),
    projectGit: (args, cwd = root) =>
      execFileSync('git', args, { cwd, env: CLEAN_ENV, encoding: 'utf8' }),
    recorded(id) {
      const out = execFileSync('git', ['ls-tree', '-r', '-z', id], {
        env: { ...CLEAN_ENV, GIT_DIR: workspace.storeDir },
        encoding: 'utf8',
      })
      const entries = new Map<string, string>()
      for (const line of out.split('\0')) {
        if (line === '') continue
        const tab = line.indexOf('\t')
        entries.set(line.slice(tab + 1), line.slice(0, 6))
      }
      return entries
    },
    cleanup() {
      // Directories a test made unreadable would otherwise stay behind.
      try {
        execFileSync('chmod', ['-R', 'u+rwX', base])
      } catch {
        // Best effort.
      }
      // On Windows a background `git gc` may still hold the shadow directory.
      for (let attempt = 0; ; attempt++) {
        try {
          rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
          return
        } catch (error) {
          if (process.platform !== 'win32' || attempt === 20) throw error
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250)
        }
      }
    },
  }
  return workspace
}

/**
 * Every entry below `dir` with its type, mode, modification time and content
 * hash, one per line: equal fingerprints mean nothing below it was touched,
 * and a difference names the entry.
 */
export function fingerprint(dir: string): string {
  const lines: string[] = []
  const digest = (data: string | Buffer): string =>
    createHash('sha256').update(data).digest('hex').slice(0, 16)
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name)
      const info = lstatSync(path)
      let content = ''
      if (info.isSymbolicLink()) content = digest(readlinkSync(path))
      else if (info.isFile()) content = digest(readFileSync(path))
      lines.push(`${relative(dir, path)} ${info.mode.toString(8)} ${info.mtimeMs} ${content}`)
      if (info.isDirectory()) walk(path)
    }
  }
  walk(dir)
  return lines.join('\n')
}

/** Writes an executable shell script and returns its path. */
export function script(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}
