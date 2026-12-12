/**
 * Starting and stopping a language server process. A copy of what `src/mcp/stdio.ts` does for
 * MCP servers: a module may not import another one.
 */
import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { errorMessage } from '../core/errors.ts'

/** A server somebody else started, confined, and that is spoken to over its stdin and stdout. */
export interface ServerProcess {
  stdin: Writable
  stdout: Readable
  stderr: Readable | null
  /** Resolves, and never rejects, with how the process ended, once it and what it started are gone. */
  exited: Promise<string>
  /** Ends the process and everything it started. Safe to call twice. */
  kill(): void
}

export interface Command {
  file: string
  args: string[]
  env: Record<string, string>
  cwd: string
}

/** How a server is to be started so that it is confined, or why it must not be started. */
export type ServerLaunch =
  | {
      ok: true
      /** The process to start in place of the server's own command. */
      command: Command
      /** Ends what was set up around the process. Called once it is gone. */
      release?(): Promise<void>
    }
  | { ok: true; process: ServerProcess }
  | { ok: false; reason: string }

/** A server process, whoever started it. */
export interface Running {
  stdin: Writable | null
  stdout: Readable | null
  stderr: Readable | null
  signal(signal: 'SIGTERM' | 'SIGKILL'): void
  /** True when the server and everything it started are gone. */
  isGone(): boolean
  /** Ends what was set up around the process; called once it is gone. */
  release(): Promise<void>
}

const POLL_MS = 10
const KILL_WAIT_MS = 5000
const HAS_GROUPS = process.platform !== 'win32'

/** Process groups still running, killed if the harness exits without closing them. */
const liveGroups = new Set<number>()
let exitHookInstalled = false

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on('exit', () => {
    for (const pid of liveGroups) {
      try {
        process.kill(HAS_GROUPS ? -pid : pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  })
}

async function gone(running: Running, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs
  for (;;) {
    if (running.isGone()) return true
    if (Date.now() >= deadline) return false
    await sleep(POLL_MS)
  }
}

/** Ends a server: its stdin is closed, then SIGTERM, then SIGKILL, each after the wait before it ran out. */
export async function stop(
  running: Running,
  graces: { stdinMs: number; termMs: number },
): Promise<void> {
  try {
    running.stdin?.end()
  } catch {
    // Already closed.
  }
  if (!(await gone(running, graces.stdinMs))) {
    running.signal('SIGTERM')
    if (!(await gone(running, graces.termMs))) {
      running.signal('SIGKILL')
      await gone(running, KILL_WAIT_MS)
    }
  }
  running.stdout?.destroy()
  running.stderr?.destroy()
  await running.release().catch(() => undefined)
}

export function adopt(process: ServerProcess, onExit: (reason: string) => void): Running {
  let exited = false
  void process.exited.then(
    (reason) => {
      exited = true
      onExit(reason)
    },
    () => {
      exited = true
      onExit('the server process ended')
    },
  )
  return {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    // A container has no gentler way to end than being killed.
    signal: () => process.kill(),
    isGone: () => exited,
    release: () => Promise.resolve(),
  }
}

/** Starts `command` as the leader of its own process group, so that stopping it takes its children along. */
export function spawnLocal(
  command: Command,
  release: (() => Promise<void>) | undefined,
  onExit: (reason: string) => void,
): Running {
  const child = spawn(command.file, command.args, {
    cwd: command.cwd,
    env: command.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: HAS_GROUPS,
    windowsHide: true,
  })
  const pid = child.pid
  let leaderExited = pid === undefined
  if (pid !== undefined) {
    installExitHook()
    liveGroups.add(pid)
  }
  child.on('error', (error) => {
    if (child.pid === undefined) leaderExited = true
    onExit(`the server could not be started or reached: ${errorMessage(error)}`)
  })
  child.on('exit', (code, signal) => {
    leaderExited = true
    onExit(
      signal !== null
        ? `the server process was killed by ${signal}`
        : `the server process exited with code ${String(code)}`,
    )
  })
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    signal(signal) {
      if (pid === undefined) return
      try {
        if (HAS_GROUPS) process.kill(-pid, signal)
        else child.kill(signal)
      } catch {
        // Nothing left to signal.
      }
    },
    isGone() {
      if (!leaderExited) return false
      if (!HAS_GROUPS || pid === undefined) return true
      try {
        process.kill(-pid, 0)
        return false
      } catch {
        return true
      }
    },
    async release() {
      if (pid !== undefined) liveGroups.delete(pid)
      await release?.()
    },
  }
}
