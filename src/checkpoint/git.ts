import { spawn } from 'node:child_process'

/**
 * The empty file, as git wants it named. Node's `os.devNull` is `\\.\nul` on
 * Windows, which Git for Windows cannot open; it maps `/dev/null` itself.
 */
export const GIT_NULL = '/dev/null'

/** Environment variables of the host that a git child process may see. */
const PASSED_ENV =
  process.platform === 'win32'
    ? ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'PATHEXT']
    : ['PATH', 'TMPDIR']

/**
 * Settings repeated on every command line, so that they hold even when the
 * config file of the shadow directory was lost or edited.
 */
export const SAFE_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ['core.hooksPath', GIT_NULL],
  ['core.fsmonitor', 'false'],
  ['core.untrackedCache', 'false'],
  ['core.autocrlf', 'false'],
  ['core.safecrlf', 'false'],
  ['core.attributesFile', GIT_NULL],
  ['core.excludesFile', GIT_NULL],
  ['core.symlinks', 'true'],
  ['core.fileMode', 'true'],
  ['core.quotePath', 'false'],
  ['core.sparseCheckout', 'false'],
  ['submodule.recurse', 'false'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
  ['advice.addEmbeddedRepo', 'false'],
]

export interface GitResult {
  code: number | null
  /** Bytes as a latin1 string, so that path names survive unchanged. */
  stdout: string
  stderr: string
  timedOut: boolean
  /** Set when the program could not be started. */
  spawnError?: Error
}

export interface GitRunOptions {
  /** Bytes as a latin1 string. */
  input?: string
  /** Replaces the project root as the work tree; `null` runs without one. */
  workTree?: string | null
  /** Replaces the index of the shadow directory. */
  indexFile?: string
  timeoutMs?: number
  /** Start the process on its own and do not wait for it; for housekeeping. */
  detached?: boolean
}

export interface Git {
  run(args: string[], options?: GitRunOptions): Promise<GitResult>
}

/**
 * Runs git against the shadow directory only. The child gets an environment
 * built from nothing: no user or system configuration, no variable that could
 * point git at another repository, and no credential of the host process.
 */
export function createGit(input: {
  program: string
  gitDir: string
  workTree: string
  env: Record<string, string | undefined>
}): Git {
  const base: Record<string, string> = {}
  for (const name of PASSED_ENV) {
    const value = input.env[name]
    if (value !== undefined) base[name] = value
  }
  Object.assign(base, {
    GIT_DIR: input.gitDir,
    GIT_CONFIG_GLOBAL: GIT_NULL,
    GIT_CONFIG_SYSTEM: GIT_NULL,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_AUTHOR_NAME: 'wanli',
    GIT_AUTHOR_EMAIL: 'wanli@localhost',
    GIT_COMMITTER_NAME: 'wanli',
    GIT_COMMITTER_EMAIL: 'wanli@localhost',
    LC_ALL: 'C',
  })
  const configArgs = SAFE_CONFIG.flatMap(([key, value]) => ['-c', `${key}=${value}`])

  return {
    run(args, options = {}) {
      const workTree = options.workTree === undefined ? input.workTree : options.workTree
      const env: Record<string, string> = {
        ...base,
        ...(workTree !== null ? { GIT_WORK_TREE: workTree } : {}),
        ...(options.indexFile !== undefined ? { GIT_INDEX_FILE: options.indexFile } : {}),
      }
      return new Promise((resolve) => {
        const stdout: Buffer[] = []
        const stderr: Buffer[] = []
        let timedOut = false
        let settled = false
        const finish = (code: number | null, spawnError?: Error): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({
            code,
            stdout: Buffer.concat(stdout).toString('latin1'),
            stderr: Buffer.concat(stderr).toString('utf8'),
            timedOut,
            ...(spawnError !== undefined ? { spawnError } : {}),
          })
        }
        const child = spawn(input.program, [...configArgs, ...args], {
          // Windows cannot rename or remove the working directory of a live process:
          // a background git must not sit in the project.
          cwd:
            options.detached === true && process.platform === 'win32'
              ? input.gitDir
              : (workTree ?? input.gitDir),
          env,
          stdio: options.detached === true ? 'ignore' : ['pipe', 'pipe', 'pipe'],
          detached: options.detached === true,
          windowsHide: true,
        })
        const timer =
          options.timeoutMs !== undefined
            ? setTimeout(() => {
                timedOut = true
                child.kill('SIGKILL')
              }, options.timeoutMs)
            : undefined
        child.on('error', (error) => finish(null, error))
        if (options.detached === true) {
          child.unref()
          child.on('spawn', () => finish(0))
          return
        }
        child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
        child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))
        child.on('close', (code) => finish(code))
        // A child that exits early closes its stdin; the exit code reports the failure.
        child.stdin?.on('error', () => undefined)
        child.stdin?.end(options.input !== undefined ? Buffer.from(options.input, 'latin1') : '')
      })
    },
  }
}
