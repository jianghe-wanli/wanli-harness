import type { SubagentsConfig } from '../core/config.ts'
import { defineTool } from '../core/tool.ts'
import type { LoopDeps } from '../core/loop.ts'
import type { ContextLoader, SessionStore, Tool } from '../core/types.ts'

export interface TaskToolOptions {
  config: SubagentsConfig
  /**
   * What a subagent run is built from. `tools` holds every tool a subagent may
   * be given and never the task tool itself; `limits` and `context` are
   * replaced per run.
   */
  deps: Omit<LoopDeps, 'limits' | 'context' | 'checkpointer'>
  /** Hard cap the loop applies to any tool result of a subagent. */
  maxToolResultChars: number
  sessions: SessionStore
  /** A fresh context loader for each subagent session. */
  createContext(): ContextLoader
}

/** The `task` tool: runs a subtask in a session of its own. See docs/architecture.md#subagent. */
export function createTaskTool(options: TaskToolOptions): Tool {
  void options
  // Stub until the module is implemented.
  return defineTool<Record<string, never>>({
    spec: {
      name: 'task',
      description: 'Not available yet.',
      parameters: { type: 'object', properties: {} },
    },
    parse: () => ({}),
    permissions: () => [],
    execute: async () => ({ content: 'The task tool is not implemented yet.', isError: true }),
  })
}
