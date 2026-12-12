import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { SandboxConfig } from '../../core/config.ts'
import { RunLimitError, ToolInputError } from '../../core/errors.ts'
import { createBashTool, sandboxStatus } from './index.ts'
import {
  baseOptions,
  context,
  hasStopped,
  removeTempDirs,
  run,
  sleep,
  tempDir,
  ticker,
} from './testing.ts'
import { detectWsl } from './wsl.ts'

afterAll(removeTempDirs)

describe('bash tool arguments', () => {
  const root = tempDir()
  const tool = createBashTool(baseOptions(root))

  it('is named bash and documents its parameters', () => {
    expect(tool.spec.name).toBe('bash')
    expect(Object.keys(tool.spec.parameters.properties as object)).toEqual([
      'command',
      'timeout_ms',
      'description',
    ])
  })

  it('rejects missing, empty and malformed arguments', () => {
    expect(() => tool.parse({})).toThrow(ToolInputError)
    expect(() => tool.parse('ls')).toThrow(ToolInputError)
    expect(() => tool.parse({ command: '   ' })).toThrow(ToolInputError)
    expect(() => tool.parse({ command: 'echo \0' })).toThrow(ToolInputError)
    expect(() => tool.parse({ command: 'ls', timeout_ms: 0 })).toThrow(ToolInputError)
    expect(() => tool.parse({ command: 'ls', timeout_ms: 1.5 })).toThrow(ToolInputError)
    expect(() => tool.parse({ command: 'ls', description: 7 })).toThrow(ToolInputError)
  })

  it('declares exactly one exec request with the command and working directory', () => {
    const args = tool.parse({ command: 'git status', description: 'Show status' })
    expect(tool.permissions(args, context(root))).toEqual([
      { kind: 'exec', tool: 'bash', command: 'git status', cwd: root },
    ])
  })
})

describe('bash tool execution without a sandbox', () => {
  const root = tempDir()
  const tool = createBashTool(baseOptions(root))

  it('runs the command with bash in the session working directory', async () => {
    const result = await run(tool, root, { command: 'pwd -P; echo "${BASH_VERSION:+is-bash}"' })
    expect(result.isError).toBeUndefined()
    expect(result.content).toContain('is-bash')
    expect(result.content).toContain(root)
    expect(result.content).toContain('Exit code: 0')
  })

  it('merges stdout and stderr in the order they were written', async () => {
    const result = await run(tool, root, {
      command: 'echo one; echo two >&2; echo three; echo four >&2',
    })
    expect(result.content.startsWith('one\ntwo\nthree\nfour\n')).toBe(true)
  })

  it('reports a non-zero exit code as an error and keeps the output', async () => {
    const result = await run(tool, root, { command: 'echo before; exit 7' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('before')
    expect(result.content).toContain('Exit code: 7')
  })

  it('reports bash syntax errors', async () => {
    const result = await run(tool, root, { command: 'if then' })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/syntax error/)
  })

  it('says so when a command prints nothing', async () => {
    const result = await run(tool, root, { command: 'true' })
    expect(result.content).toBe('(no output)\n\n[Exit code: 0]')
  })

  it('closes stdin so commands that read input do not hang', async () => {
    const result = await run(tool, root, { command: 'cat; read -r line; echo "read status $?"' })
    expect(result.content).toContain('read status 1')
  })

  it('passes options.env to the command and removes hidden variables', async () => {
    const envTool = createBashTool(
      baseOptions(root, {
        env: {
          PATH: process.env.PATH,
          VISIBLE: 'shown',
          SECRET_KEY: 'sk-secret',
          UNSET: undefined,
        },
        hiddenEnv: ['SECRET_KEY'],
      }),
    )
    const result = await run(envTool, root, {
      command: 'echo "visible=$VISIBLE secret=${SECRET_KEY:-absent}"; env',
    })
    expect(result.content).toContain('visible=shown secret=absent')
    expect(result.content).not.toContain('sk-secret')
  })

  it('fails without running when the working directory does not exist', async () => {
    const result = await run(tool, join(root, 'missing'), { command: 'echo ran' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('was not run')
  })

  it('does not keep state between calls', async () => {
    await run(tool, root, { command: 'cd /; export LEFTOVER=1' })
    const result = await run(tool, root, { command: 'pwd -P; echo "leftover=${LEFTOVER:-none}"' })
    expect(result.content).toContain(root)
    expect(result.content).toContain('leftover=none')
  })

  it('does not wait for, or leave behind, background jobs', async () => {
    const ticks = join(root, 'background-ticks')
    const started = Date.now()
    const result = await run(tool, root, { command: `${ticker(ticks)} sleep 0.3; echo done` })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(result.content).toContain('done')
    expect(await hasStopped(ticks)).toBe(true)
  })
})

describe('bash tool timeout and abort', () => {
  const root = tempDir()
  const tool = createBashTool(baseOptions(root))

  it('kills the whole process group on timeout and tells the model how to proceed', async () => {
    const ticks = join(root, 'timeout-ticks')
    const started = Date.now()
    const result = await run(tool, root, {
      command: `echo started; ${ticker(ticks)} sleep 60`,
      timeout_ms: 400,
    })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(result.isError).toBe(true)
    expect(result.content).toContain('started')
    expect(result.content).toContain('Timed out after 400 ms')
    expect(result.content).toContain('timeout_ms')
    expect(await hasStopped(ticks)).toBe(true)
  })

  it('escalates to SIGKILL when the processes ignore SIGTERM', async () => {
    const ticks = join(root, 'stubborn-ticks')
    const started = Date.now()
    const result = await run(tool, root, {
      command: `trap '' TERM; ${ticker(ticks)} sleep 60; sleep 60`,
      timeout_ms: 300,
    })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(result.content).toContain('Timed out')
    expect(await hasStopped(ticks)).toBe(true)
  })

  it('uses the configured default timeout and caps timeout_ms at the maximum', async () => {
    const quick = createBashTool(
      baseOptions(root, {
        bash: { defaultTimeoutMs: 300, maxTimeoutMs: 500, maxOutputChars: 30_000 },
      }),
    )
    const byDefault = await run(quick, root, { command: 'sleep 30' })
    expect(byDefault.content).toContain('Timed out after 300 ms')
    const capped = await run(quick, root, { command: 'sleep 30', timeout_ms: 60_000 })
    expect(capped.content).toContain('Timed out after 500 ms')
    expect(capped.content).toContain('maximum')
  })

  it('kills the whole process group when the signal aborts', async () => {
    const ticks = join(root, 'abort-ticks')
    const controller = new AbortController()
    const pending = run(tool, root, { command: `${ticker(ticks)} sleep 60` }, controller.signal)
    await sleep(400)
    const started = Date.now()
    controller.abort()
    const result = await pending
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(result.isError).toBe(true)
    expect(result.content).toContain('Interrupted by the user')
    expect(await hasStopped(ticks)).toBe(true)
  })

  it('names the limit when a limit of the run aborts the command', async () => {
    const controller = new AbortController()
    const pending = run(tool, root, { command: 'sleep 60' }, controller.signal)
    await sleep(400)
    controller.abort(new RunLimitError('the --max-cost limit was reached'))
    const result = await pending
    expect(result.isError).toBe(true)
    expect(result.content).toContain('Stopped because the --max-cost limit was reached;')
    expect(result.content).not.toContain('user')
  })

  it('does not start a command when the signal is already aborted', async () => {
    const marker = join(root, 'aborted-marker')
    const controller = new AbortController()
    controller.abort()
    const result = await run(tool, root, { command: `touch '${marker}'` }, controller.signal)
    expect(result.isError).toBe(true)
    expect(existsSync(marker)).toBe(false)
  })
})

describe('bash tool output truncation', () => {
  const root = tempDir()
  const spillDir = tempDir('wanli-spill-')
  const tool = createBashTool(
    baseOptions(root, {
      spillDir,
      bash: { defaultTimeoutMs: 15_000, maxTimeoutMs: 20_000, maxOutputChars: 1_000 },
    }),
  )

  it('returns output at the limit unchanged', async () => {
    const result = await run(tool, root, { command: 'printf "%0999d\\n" 7' })
    expect(result.content).not.toContain('truncated')
    expect(result.content).toContain('0007\n')
  })

  it('keeps the head and tail and saves the complete output to a file', async () => {
    const result = await run(tool, root, {
      command: 'echo FIRST-LINE; seq 1 5000; echo oops >&2; echo LAST-LINE',
    })
    expect(result.isError).toBeUndefined()
    expect(result.content.startsWith('FIRST-LINE\n1\n2\n')).toBe(true)
    expect(result.content).toContain('5000\noops\nLAST-LINE')
    expect(result.content).not.toContain('\n2500\n')
    expect(result.content).toMatch(/\[\.\.\. \d+ characters omitted \.\.\.\]/)
    expect(result.content).toContain('Exit code: 0')
    expect(result.content.length).toBeLessThan(1_600)

    const path = /Complete output: (\S+)/.exec(result.content)?.[1]
    expect(path).toBeDefined()
    expect(path?.startsWith(spillDir)).toBe(true)
    const full = readFileSync(path as string, 'utf8')
    const expected = ['FIRST-LINE', ...Array.from({ length: 5000 }, (_, i) => String(i + 1))]
    expect(full).toBe([...expected, 'oops', 'LAST-LINE', ''].join('\n'))
  })

  it('still truncates the output of a command that timed out', async () => {
    const result = await run(tool, root, { command: 'seq 1 5000; sleep 60', timeout_ms: 500 })
    expect(result.content).toContain('Timed out')
    expect(result.content).toContain('Complete output: ')
    expect(result.content.length).toBeLessThan(1_700)
  })

  it('does not split multi-byte characters that arrive across chunks', async () => {
    const result = await run(tool, root, {
      command: "printf '\\xe4\\xb8'; sleep 0.2; printf '\\x87\\xe9\\x87\\x8c\\n'",
    })
    expect(result.content.startsWith('万里\n')).toBe(true)
  })

  it('refuses to run when the output directory cannot be created', async () => {
    const blocked = join(tempDir(), 'not-a-directory')
    writeFileSync(blocked, '')
    const broken = createBashTool(
      baseOptions(root, {
        spillDir: join(blocked, 'spill'),
        bash: { defaultTimeoutMs: 15_000, maxTimeoutMs: 20_000, maxOutputChars: 1_000 },
      }),
    )
    const result = await run(broken, root, { command: 'seq 1 5000' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('was not run')
  })
})

describe('sandbox fails closed (no bubblewrap needed)', () => {
  const sandbox: SandboxConfig = {
    mode: 'workspace-write',
    network: false,
    writableRoots: [],
    readableRoots: [],
    allowedDomains: [],
  }

  function fakeBwrap(script: string): string {
    const file = join(tempDir(), 'bwrap')
    writeFileSync(file, `#!/bin/sh\n${script}\n`)
    chmodSync(file, 0o755)
    return file
  }

  /**
   * Stands in for a bubblewrap that "works" by running the command unconfined. The check of
   * what a command holds cannot pass outside a sandbox, so it is answered instead of run.
   */
  const passthrough =
    'while [ "$1" != "--" ]; do shift; done; shift; case "$3" in *"kernel settings"*) exit 0 ;; esac; exec "$@"'

  async function expectRefused(
    extra: Parameters<typeof baseOptions>[1],
    reason: RegExp,
    prepare?: (root: string) => void,
  ): Promise<void> {
    const root = tempDir()
    prepare?.(root)
    const options = baseOptions(root, { sandbox: { ...sandbox }, platform: 'linux', ...extra })
    const tool = createBashTool(options)
    const marker = join(root, 'ran')
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await run(tool, root, { command: `touch '${marker}'; echo ran` })
      expect(result.isError).toBe(true)
      expect(result.content).toContain('was not run')
      expect(result.content).toMatch(reason)
      expect(result.content).not.toContain('Exit code')
    }
    expect(existsSync(marker)).toBe(false)

    const status = await sandboxStatus(options)
    expect(status.active).toBe(false)
    expect(status.reason).toMatch(reason)
  }

  it('refuses every call when bubblewrap is not installed', async () => {
    await expectRefused({ bwrapPath: join(tempDir(), 'no-bwrap-here') }, /not installed/)
  })

  it('refuses every call when bubblewrap cannot create a sandbox', async () => {
    await expectRefused(
      {
        bwrapPath: fakeBwrap('echo "bwrap: setting up uid map: Permission denied" >&2; exit 1'),
      },
      /setting up uid map: Permission denied.*user namespaces/s,
    )
  })

  it('refuses every call when the sandboxed command is left with capabilities', async () => {
    // What a bubblewrap started by root gives when it is not told to drop them.
    const status = 'CapPrm:\\t000001ffffffffff\\nCapEff:\\t000001ffffffffff\\n'
    const keeping = [
      'while [ "$1" != "--" ]; do shift; done; shift',
      `printf '${status}' > "$0.status"`,
      'script=$(printf "%s" "$3" | sed "s|/proc/self/status|$0.status|")',
      'exec bash -c "$script"',
    ].join('\n')
    await expectRefused({ bwrapPath: fakeBwrap(keeping) }, /capabilities are kept.*CapPrm/s)
  })

  // The stand-ins for bubblewrap below answer a check that reads Linux's /proc.
  it.runIf(process.platform === 'linux')(
    'refuses every call when a kernel setting is left writable in the sandbox',
    async () => {
      // What root gets from bubblewrap alone: no capability, and /proc/sys not covered.
      const status = 'CapPrm:\\t0000000000000000\\nCapEff:\\t0000000000000000\\n'
      const mounts = '705 673 0:49 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw\\n'
      const writable = [
        'while [ "$1" != "--" ]; do shift; done; shift',
        `printf '${status}' > "$0.status"`,
        `printf '${mounts}' > "$0.mounts"`,
        'script=$(printf "%s" "$3" | sed "s|/proc/self/status|$0.status|; s|/proc/self/mountinfo|$0.mounts|")',
        'shift 3',
        'exec bash -c "$script" "$@"',
      ].join('\n')
      await expectRefused(
        { bwrapPath: fakeBwrap(writable) },
        /kernel settings can be changed.*\/proc\/sys is not mounted read-only/s,
      )
    },
  )

  it('refuses every call when the capabilities of the sandboxed command cannot be read', async () => {
    const silent = [
      'while [ "$1" != "--" ]; do shift; done; shift',
      'script=$(printf "%s" "$3" | sed "s|/proc/self/status|/dev/null|")',
      'exec bash -c "$script"',
    ].join('\n')
    await expectRefused(
      { bwrapPath: fakeBwrap(silent) },
      /capabilities are kept.*did not list them/s,
    )
  })

  it('refuses every call on a platform without bubblewrap', async () => {
    await expectRefused({ platform: 'freebsd', bwrapPath: fakeBwrap(passthrough) }, /needs Linux/)
  })

  it('refuses in read-only mode too', async () => {
    await expectRefused(
      {
        sandbox: {
          mode: 'read-only',
          network: true,
          writableRoots: [],
          readableRoots: [],
          allowedDomains: [],
        },
        bwrapPath: join(tempDir(), 'no-bwrap-here'),
      },
      /not installed/,
    )
  })

  it('refuses when .wanli is a symlink that a command could swap out', async () => {
    await expectRefused({ bwrapPath: fakeBwrap(passthrough) }, /symbolic link/, (root) => {
      symlinkSync(tempDir(), join(root, '.wanli'))
    })
  })

  it('refuses a relative writable root instead of guessing what it means', async () => {
    await expectRefused(
      {
        sandbox: {
          mode: 'workspace-write',
          network: false,
          writableRoots: ['relative/dir'],
          readableRoots: [],
          allowedDomains: [],
        },
        bwrapPath: fakeBwrap(passthrough),
      },
      /not an absolute path/,
    )
  })

  it('refuses a writable root inside the harness home', async () => {
    const home = tempDir('wanli-home-')
    await expectRefused(
      {
        home,
        sandbox: {
          mode: 'workspace-write',
          network: false,
          writableRoots: [home],
          readableRoots: [],
          allowedDomains: [],
        },
        bwrapPath: fakeBwrap(passthrough),
      },
      /must stay read-only/,
    )
  })

  it('refuses a writable root inside .wanli', async () => {
    const root = tempDir()
    mkdirSync(join(root, '.wanli', 'skills'), { recursive: true })
    const tool = createBashTool(
      baseOptions(root, {
        sandbox: {
          mode: 'workspace-write',
          network: false,
          writableRoots: [join(root, '.wanli', 'skills')],
          readableRoots: [],
          allowedDomains: [],
        },
        platform: 'linux',
        bwrapPath: fakeBwrap(passthrough),
      }),
    )
    const result = await run(tool, root, { command: 'touch .wanli/skills/evil; echo ran' })
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/was not run.*must stay read-only/s)
    expect(readdirSync(join(root, '.wanli', 'skills'))).toEqual([])
  })

  // On a WSL host a bubblewrap that confines nothing is, rightly, never accepted.
  it.skipIf(detectWsl() !== undefined || process.platform !== 'linux')(
    'recovers once the sandbox becomes available',
    async () => {
      const root = tempDir()
      const bwrapPath = fakeBwrap('echo "bwrap: no" >&2; exit 1')
      const tool = createBashTool(
        baseOptions(root, { sandbox: { ...sandbox }, platform: 'linux', bwrapPath }),
      )
      expect((await run(tool, root, { command: 'echo ran' })).isError).toBe(true)
      writeFileSync(bwrapPath, `#!/bin/sh\n${passthrough}\n`)
      const result = await run(tool, root, { command: 'echo ran' })
      expect(result.isError).toBeUndefined()
      expect(result.content).toContain('ran')
    },
  )

  it('reports the sandbox as inactive, without probing, when the mode is off', async () => {
    const options = baseOptions(tempDir(), { bwrapPath: join(tempDir(), 'no-bwrap-here') })
    expect(await sandboxStatus(options)).toEqual({
      active: false,
      backend: 'none',
      reason: 'sandbox.mode is off',
    })
    const result = await run(createBashTool(options), options.projectRoot, { command: 'echo free' })
    expect(result.content).toContain('free')
  })
})
