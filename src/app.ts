import { join } from 'node:path'
import { createContextLoader } from './context/index.ts'
import { loadConfig, type Config, type ConfigOverrides, type Paths } from './core/config.ts'
import { runTurn, type RunOptions } from './core/loop.ts'
import { ToolRegistry } from './core/tool.ts'
import type {
  Approver,
  Compactor,
  LLMProvider,
  PermissionEngine,
  Session,
  SessionStore,
  TurnResult,
} from './core/types.ts'
import { createProvider } from './llm/index.ts'
import { createPermissionEngine } from './permissions/index.ts'
import { createCompactor, createSessionStore } from './session/index.ts'
import {
  createBashTool,
  sandboxStatus,
  type BashToolOptions,
  type SandboxStatus,
} from './tools/bash/index.ts'
import { createFsTools } from './tools/fs/index.ts'

export interface AppOptions {
  /** Absolute working directory. */
  cwd: string
  approver: Approver
  env?: Record<string, string | undefined>
  overrides?: ConfigOverrides
  /** Replaces the configured provider; for tests. */
  llm?: LLMProvider
}

export interface App {
  readonly config: Config
  readonly paths: Paths
  /** Non-fatal problems: config at start-up, then skipped skills and unreadable sessions as they are found. */
  readonly warnings: string[]
  readonly llm: LLMProvider
  readonly tools: ToolRegistry
  readonly sessions: SessionStore
  /** Creates a session and logs its system prompt. */
  newSession(): Promise<Session>
  /** Runs one user turn. */
  run(session: Session, input: string, options?: RunOptions): Promise<TurnResult>
  /** Forces a compaction; resolves `false` when there was nothing to compact. */
  compact(session: Session, signal?: AbortSignal): Promise<boolean>
  sandboxStatus(): Promise<SandboxStatus>
}

/** The composition root: the only place modules are wired together. */
export async function createApp(options: AppOptions): Promise<App> {
  const env = options.env ?? process.env
  const { config, paths, warnings } = loadConfig({
    cwd: options.cwd,
    env,
    overrides: options.overrides,
  })

  const llm = options.llm ?? createProvider({ config: config.provider, env })
  const bashOptions: BashToolOptions = {
    bash: config.bash,
    sandbox: config.sandbox,
    projectRoot: paths.projectRoot,
    home: paths.home,
    env,
    hiddenEnv: [config.provider.apiKeyEnv],
  }
  const tools = new ToolRegistry([
    ...createFsTools({ projectRoot: paths.projectRoot }),
    createBashTool(bashOptions),
  ])
  const permissions: PermissionEngine = await createPermissionEngine({
    config: config.permissions,
    projectRoot: paths.projectRoot,
    home: paths.home,
    rememberedRulesFile: join(paths.projectStateDir, 'permissions.yaml'),
  })
  const sessions = createSessionStore({
    sessionsDir: paths.sessionsDir,
    onWarning: (warning) => pushOnce(warnings, warning),
  })
  const compactor: Compactor = createCompactor({ config: config.compaction })
  const context = createContextLoader({ projectRoot: paths.projectRoot, home: paths.home })

  return {
    config,
    paths,
    warnings,
    llm,
    tools,
    sessions,
    async newSession() {
      const session = await sessions.create({ cwd: options.cwd })
      const content = await context.systemPrompt({
        cwd: options.cwd,
        tools: tools.specs(),
        model: llm.model,
      })
      await session.append({ type: 'message', message: { role: 'system', content } })
      for (const warning of context.warnings()) pushOnce(warnings, warning)
      return session
    },
    async compact(session, signal) {
      return (await compactor.compact({ session, llm, signal })) !== undefined
    },
    sandboxStatus: () => sandboxStatus(bashOptions),
    run(session, input, runOptions) {
      return runTurn(
        {
          llm,
          tools,
          permissions,
          approver: options.approver,
          context,
          compactor,
          limits: config.limits,
        },
        session,
        input,
        runOptions,
      )
    },
  }
}

function pushOnce(warnings: string[], warning: string): void {
  if (!warnings.includes(warning)) warnings.push(warning)
}
