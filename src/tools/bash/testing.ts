import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Tool, ToolContext, ToolResult } from '../../core/types.ts'
import type { BashToolOptions } from './index.ts'

/** Test helpers shared by the bash tool tests. Not part of the module's API. */

const created: string[] = []

export function tempDir(prefix = 'wanli-bash-test-', parent = tmpdir()): string {
  const dir = mkdtempSync(join(parent, prefix))
  created.push(dir)
  return dir
}

export function removeTempDirs(): void {
  for (const dir of created.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

export function baseOptions(
  projectRoot: string,
  extra: Partial<BashToolOptions> = {},
): BashToolOptions {
  return {
    bash: { defaultTimeoutMs: 15_000, maxTimeoutMs: 20_000, maxOutputChars: 30_000 },
    sandbox: {
      mode: 'off',
      network: false,
      writableRoots: [],
      readableRoots: [],
      allowedDomains: [],
    },
    projectRoot,
    env: { PATH: process.env.PATH, HOME: join(projectRoot, 'no-such-home') },
    home: tempDir('wanli-home-'),
    spillDir: tempDir('wanli-spill-'),
    killGraceMs: 300,
    ...extra,
  }
}

export function context(cwd: string, signal = new AbortController().signal): ToolContext {
  return { cwd, sessionId: 'test-session', signal }
}

export function run(
  tool: Tool,
  cwd: string,
  args: { command: string; timeout_ms?: number; description?: string },
  signal?: AbortSignal,
): Promise<ToolResult> {
  return tool.execute(tool.parse(args), context(cwd, signal))
}

export const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

function size(file: string): number {
  try {
    return readFileSync(file).length
  } catch {
    return 0
  }
}

/** A shell snippet that keeps appending to `file` from a grandchild process. */
export function ticker(file: string): string {
  return `(while true; do echo tick >> '${file}'; sleep 0.05; done) & `
}

/** True when nothing appends to `file` any more. */
export async function hasStopped(file: string): Promise<boolean> {
  const before = size(file)
  await sleep(500)
  return before > 0 && size(file) === before
}
