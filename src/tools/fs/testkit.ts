import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { PermissionRequest, Tool, ToolContext, ToolResult } from '../../core/types.ts'
import { createFsTools, type FsToolsOptions } from './index.ts'

/** Test support: a throwaway project directory with the fs tools bound to it. */
export interface Sandbox {
  /** Real path of the temp directory holding `project`, `home` and `outside`. */
  base: string
  project: string
  home: string
  outside: string
  tools: Tool[]
  ctx(sessionId?: string, cwd?: string): ToolContext
  /** Writes a file under the project, creating parent directories. */
  file(relPath: string, content: string | Uint8Array): string
  /** Runs parse → permissions → execute, as the loop does. */
  run(name: string, args: unknown, sessionId?: string): Promise<ToolResult>
  requests(name: string, args: unknown): PermissionRequest[]
  cleanup(): void
}

export function createSandbox(options: Partial<FsToolsOptions> = {}): Sandbox {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-fs-')))
  const project = join(base, 'project')
  const home = join(base, 'home')
  const outside = join(base, 'outside')
  for (const dir of [project, home, outside]) mkdirSync(dir)
  const tools = createFsTools({ projectRoot: project, homeDir: home, ...options })

  const tool = (name: string): Tool => {
    const found = tools.find((candidate) => candidate.spec.name === name)
    if (found === undefined) throw new Error(`No tool named ${name}`)
    return found
  }
  const ctx = (sessionId = 'session-1', cwd = project): ToolContext => ({
    cwd,
    sessionId,
    signal: new AbortController().signal,
  })

  return {
    base,
    project,
    home,
    outside,
    tools,
    ctx,
    file(relPath, content) {
      const path = join(project, relPath)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
      return path
    },
    async run(name, args, sessionId) {
      const parsed = tool(name).parse(args)
      tool(name).permissions(parsed, ctx(sessionId))
      return tool(name).execute(parsed, ctx(sessionId))
    },
    requests(name, args) {
      return tool(name).permissions(tool(name).parse(args), ctx())
    },
    cleanup() {
      rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    },
  }
}
