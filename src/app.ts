import { basename, join } from 'node:path'
import { createCheckpointer } from './checkpoint/index.ts'
import {
  createContextLoader,
  expandSkillCommand,
  listSkillCommands,
  type Skill,
  type SkillExpansion,
} from './context/index.ts'
import { HarnessError } from './core/errors.ts'
import {
  loadConfig,
  PROVIDER_API_DEFAULTS,
  resolvePaths,
  type Config,
  type ConfigOverrides,
  type Paths,
} from './core/config.ts'
import { isPathUnder, realpathExisting, samePath } from './core/paths.ts'
import { answerUnansweredCalls, runTurn, type RunOptions } from './core/loop.ts'
import { ToolRegistry } from './core/tool.ts'
import { undoSpans, undoTarget } from './core/undo.ts'
import type {
  Approver,
  BackgroundCommandStatus,
  Checkpointer,
  Compactor,
  LLMProvider,
  LspServerStatus,
  McpServerStatus,
  PermissionEngine,
  Questioner,
  Session,
  SessionStore,
  Tool,
  TurnResult,
} from './core/types.ts'
import { createHooks } from './hooks/index.ts'
import { createProvider } from './llm/index.ts'
import { createLsp } from './lsp/index.ts'
import { connectMcp } from './mcp/index.ts'
import { createMemoryStore, createMemoryTool, type MemoryStore } from './memory/index.ts'
import { createPermissionEngine } from './permissions/index.ts'
import { acquireLock, createCompactor, createSessionStore, probeLock } from './session/index.ts'
import {
  createTaskTool,
  createWorktreeJanitor,
  loadAgentDefinitions,
  type WorktreeHost,
  type WorktreeJanitor,
} from './subagent/index.ts'
import { createWebTools } from './tools/web/index.ts'
import {
  createBashTool,
  createBashTools,
  createServerLauncher,
  sandboxStatus,
  type BackgroundControl,
  type BashToolOptions,
  type SandboxStatus,
} from './tools/bash/index.ts'
import { askUserDenied, createAskUserTool } from './tools/ask/index.ts'
import { createFsTools } from './tools/fs/index.ts'
import { createTodoTool, keepTodosAcrossCompaction, todoDenied } from './tools/todo/index.ts'

// The interface layers may import only this file, so what they need of memory is handed on here.
export { createMemoryStore, MemoryError } from './memory/index.ts'
export type { MemoryScope, MemoryStore } from './memory/index.ts'
export {
  NATIVE_SANDBOX_NOTICE,
  acknowledgeNativeSandbox,
  readNativeSandboxAck,
  revokeNativeSandboxAck,
} from './tools/bash/index.ts'

export { ASK_USER_TOOL_NAME, createAskUserTool } from './tools/ask/index.ts'
export type {
  LeftoverBranch,
  LeftoverFate,
  LeftoverWorktree,
  Leftovers,
  PruneReport,
  WorktreeJanitor,
} from './subagent/index.ts'

// The session's todo list, for the interface layers to show.
export {
  createTodoTool,
  currentTodos,
  todosOfCall,
  TODO_NOTE_HEAD,
  TODO_TOOL_NAME,
} from './tools/todo/index.ts'
export type { TodoItem, TodoState, TodoStatus } from './tools/todo/index.ts'

export { splitSkillCommand } from './context/index.ts'
export type { Skill, SkillExpansion } from './context/index.ts'

export interface AppOptions {
  /** Absolute working directory. */
  cwd: string
  approver: Approver
  /** Puts the model's `ask_user` questions to the user. Absent: the tool tells the model nobody can be asked. */
  questioner?: Questioner
  /** With no `questioner`: the kind of run, named in that error (e.g. `headless mode (-p)`). */
  noQuestionerReason?: string
  env?: Record<string, string | undefined>
  overrides?: ConfigOverrides
  /** Replaces the configured provider; for tests. */
  llm?: LLMProvider
  /** Reported to MCP servers as the client version. */
  version?: string
}

/** Files named in the note that tells the model about an undo; the rest are counted. */
const UNDO_NOTE_FILES = 50

export interface UndoResult {
  /** Paths changed by restoring, relative to the project root. */
  files: string[]
}

export interface App {
  readonly config: Config
  readonly paths: Paths
  /** Non-fatal problems: config at start-up, then skipped skills and unreadable sessions as they are found. */
  readonly warnings: string[]
  readonly llm: LLMProvider
  readonly tools: ToolRegistry
  readonly sessions: SessionStore
  /** Long-term memory files, for the user's own `/memory` commands. The model goes through the `memory` tool. */
  readonly memory: MemoryStore
  /** What subagent worktrees left behind in this project, for the user's own `/worktrees` commands. */
  readonly worktrees: WorktreeJanitor
  /** The skills the user can run as `/name`, as they are on disk now, sorted by name. */
  skills(): Promise<Skill[]>
  /**
   * The turn input that runs skill `name` with `args`: pass `input` to `run`, where it is
   * logged as the user message. Throws `skill_not_found` or `skill_unreadable`.
   */
  expandSkill(name: string, args: string): Promise<SkillExpansion>
  /** Creates a session and logs its system prompt. */
  newSession(): Promise<Session>
  /** Runs one user turn. */
  run(session: Session, input: string, options?: RunOptions): Promise<TurnResult>
  /** Forces a compaction; resolves `false` when there was nothing to compact. */
  compact(session: Session, signal?: AbortSignal): Promise<boolean>
  sandboxStatus(): Promise<SandboxStatus>
  /**
   * Takes back the file changes of the latest turn not yet undone, keeping
   * what was changed in the same files since, and tells the model so in the
   * session. Throws, with no file changed, when the two do not merge. Resolves `undefined` when
   * there is no checkpoint to go back to. The conversation is not rewound.
   */
  undo(session: Session): Promise<UndoResult | undefined>
  /** One entry per configured MCP server. */
  mcpStatus(): McpServerStatus[]
  /**
   * Asked for by the user: reconnects the MCP servers that are not connected
   * (only `server`, when given) and reads the tool list of the connected ones
   * again. Resolves with the status afterwards; a server that still fails is
   * reported there, not thrown.
   */
  reconnectMcp(server?: string): Promise<McpServerStatus[]>
  /** One entry per configured language server. */
  lspStatus(): LspServerStatus[]
  /**
   * Asked for by the user: stops the language servers (only `server`, when given) and starts
   * again those that were running or had failed. Resolves with the status afterwards; a server
   * that still fails is reported there, not thrown.
   */
  restartLsp(server?: string): Promise<LspServerStatus[]>
  /** Calls `listener` whenever the state of a language server changes; returns the unsubscribe function. */
  onLspChange(listener: () => void): () => void
  /** The background commands the model started in this App, running and recently ended, oldest first. */
  background(): BackgroundCommandStatus[]
  /** Asked for by the user: stops background command `id`. Resolves `false` when there is none or it has ended. */
  stopBackground(id: string): Promise<boolean>
  /** Calls `listener` whenever a background command starts or ends; returns the unsubscribe function. */
  onBackgroundChange(listener: () => void): () => void
  /** Stops background commands, MCP servers and language servers. Call once before the process exits; sessions are closed by whoever opened them. */
  close(): Promise<void>
}

/** Every built-in key variable, not only the active one: a key left set for another provider stays out of commands too. */
function hiddenEnvOf(config: Config): string[] {
  return [
    ...new Set([
      config.provider.apiKeyEnv,
      ...Object.values(PROVIDER_API_DEFAULTS).map((defaults) => defaults.apiKeyEnv),
    ]),
  ]
}

/** Where the project's subagent worktrees are made, and how the harness runs git for them. */
function worktreeHost(
  paths: Paths,
  env: Record<string, string | undefined>,
  hiddenEnv: readonly string[],
): WorktreeHost {
  return {
    projectRoot: paths.projectRoot,
    // Beside the harness home, not in it: the home is hidden from commands and closed to writes.
    dir: join(`${paths.home}-worktrees`, basename(paths.projectStateDir)),
    home: paths.home,
    env,
    hiddenEnv,
    // A worktree is marked as in use the way a session is: a lock file naming the process.
    leases: {
      take: (path) => acquireLock(path, 'This subagent worktree'),
      probe: (path) => probeLock(path),
    },
  }
}

/**
 * The janitor of `App.worktrees` on its own, for `wanli worktrees`: it needs
 * no model key and starts no MCP server.
 */
export function openWorktreeJanitor(options: {
  cwd: string
  env?: Record<string, string | undefined>
}): WorktreeJanitor {
  const env = options.env ?? process.env
  const { config, paths } = loadConfig({ cwd: options.cwd, env })
  return createWorktreeJanitor(worktreeHost(paths, env, hiddenEnvOf(config)))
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
  const hiddenEnv = hiddenEnvOf(config)
  const worktrees = worktreeHost(paths, env, hiddenEnv)
  // One for all worktree runs: it rewrites its file of remembered answers as a whole.
  let worktreeAsProject: Promise<PermissionEngine> | undefined
  const bashOptions: BashToolOptions = {
    bash: config.bash,
    sandbox: config.sandbox,
    projectRoot: paths.projectRoot,
    home: paths.home,
    env,
    hiddenEnv,
  }
  let background: BackgroundControl | undefined
  let closeLsp: (() => Promise<void>) | undefined
  const mcp = await connectMcp({
    config: config.mcp,
    env,
    hiddenEnv,
    cwd: paths.projectRoot,
    client: { name: 'wanli-harness', version: options.version ?? '0.0.0' },
    // Stdio servers run in the sandbox commands run in; one that cannot be confined is not started.
    launch: createServerLauncher({
      sandbox: config.sandbox,
      projectRoot: paths.projectRoot,
      home: paths.home,
      env,
      hiddenEnv,
    }),
  })
  try {
    let mcpWarnings: string[] = []
    /** Keeps what `warnings` says about MCP true after a server came back or its tools changed. */
    const refreshMcpWarnings = (): void => {
      for (const warning of mcpWarnings) {
        const at = warnings.indexOf(warning)
        if (at !== -1) warnings.splice(at, 1)
      }
      mcpWarnings = [
        ...mcp
          .status()
          .filter((server) => server.state === 'failed')
          .map(
            (server) =>
              `MCP server "${server.name}" is not available: ${server.error ?? 'unknown'}${server.hint === undefined ? '' : `. Hint: ${server.hint}`}`,
          ),
        ...mcp
          .status()
          .filter((server) => server.sandbox === 'unconfined' && server.state !== 'disabled')
          .map(
            (server) =>
              `MCP server "${server.name}" runs outside the sandbox, with your full access to files and the network (mcp.servers.${server.name}.sandbox.enabled is false).`,
          ),
        ...mcp.notes(),
      ]
      warnings.push(...mcpWarnings)
    }
    refreshMcpWarnings()
    // `config.hooks` only ever holds what the user-level file says: `loadConfig` drops the section of a project file.
    const hooks = createHooks({
      config: config.hooks,
      env,
      hiddenEnv,
      projectRoot: paths.projectRoot,
    })
    // Every result of the main agent can carry the note about its background commands; other sessions have none.
    const wrap = (tool: Tool): Tool => {
      const hooked = hooks.wrapTool(tool)
      return {
        spec: hooked.spec,
        parse: (raw) => hooked.parse(raw),
        permissions: (args, ctx) => hooked.permissions(args, ctx),
        ...(hooked.refusal !== undefined
          ? { refusal: (args, ctx) => hooked.refusal?.(args, ctx) }
          : {}),
        ...(hooked.concurrent !== undefined
          ? { concurrent: (args) => hooked.concurrent?.(args) === true }
          : {}),
        async execute(args, ctx) {
          const result = await hooked.execute(args, ctx)
          const news = background?.news(ctx.sessionId)
          return news === undefined
            ? result
            : { ...result, content: `${result.content}\n\n${news}` }
        },
      }
    }
    const webTools = createWebTools({
      maxResultChars: config.limits.maxToolResultChars,
      ...(options.version !== undefined ? { version: options.version } : {}),
    }).map((tool) => wrap(tool))
    // `config.lsp` only ever holds what the user-level file says. Servers start with the first file they are for,
    // in the sandbox MCP servers run in; one that cannot be confined is not started.
    const lsp = createLsp({
      config: config.lsp,
      env,
      hiddenEnv,
      projectRoot: paths.projectRoot,
      client: { name: 'wanli-harness', version: options.version ?? '0.0.0' },
      launch: createServerLauncher({
        sandbox: config.sandbox,
        projectRoot: paths.projectRoot,
        home: paths.home,
        env,
        hiddenEnv,
      }),
    })
    closeLsp = () => lsp.close()
    let lspWarnings: string[] = []
    const refreshLspWarnings = (): void => {
      for (const warning of lspWarnings) {
        const at = warnings.indexOf(warning)
        if (at !== -1) warnings.splice(at, 1)
      }
      lspWarnings = [
        ...lsp
          .status()
          .filter((server) => server.state === 'failed')
          .map(
            (server) =>
              `Language server "${server.name}" is not available: ${server.error ?? 'unknown'}`,
          ),
        ...lsp
          .status()
          .filter((server) => server.sandbox === 'unconfined' && server.state !== 'disabled')
          .map(
            (server) =>
              `Language server "${server.name}" runs outside the sandbox, with your full access to files and the network (lsp.servers.${server.name}.sandbox.enabled is false).`,
          ),
      ]
      warnings.push(...lspWarnings)
    }
    refreshLspWarnings()
    lsp.onChange(refreshLspWarnings)
    // Diagnostics are for the shared workspace only: a subagent in a git worktree builds its own file tools.
    const sharedTools = [
      ...createFsTools({ projectRoot: paths.projectRoot }).map((tool) =>
        // Servers are asked last, about the file as a PostToolUse hook (a formatter, say) left it.
        // The model reads the result, the note about background commands, then diagnostics, then hooks.
        lsp.wrapTool(wrap(tool)),
      ),
      ...webTools,
    ]
    const bash = createBashTools(bashOptions)
    background = bash.background
    const bashTools = bash.tools.map((tool) => wrap(tool))
    let mcpTools = new Map(mcp.tools.map((tool) => [tool, wrap(tool)]))
    const tools = new ToolRegistry([...sharedTools, ...bashTools, ...mcpTools.values()])
    // Subagents get the base and MCP tools, which leaves out the task tool itself and the memory tool.
    // Their `bash` has no background commands: a subagent's session ends with its call, and nothing would own what it left running.
    const subagentTools = new ToolRegistry([
      ...sharedTools,
      wrap(createBashTool(bashOptions)),
      ...mcpTools.values(),
    ])
    // The loop logs the new list as a `tools` event before the next model request of each session.
    mcp.onToolsChanged(() => {
      const next = new Map(mcp.tools.map((tool) => [tool, mcpTools.get(tool) ?? wrap(tool)]))
      for (const registry of [tools, subagentTools]) {
        for (const tool of mcpTools.values()) registry.unregister(tool.spec.name)
        for (const tool of next.values()) registry.register(tool)
      }
      mcpTools = next
    })
    const memory = createMemoryStore({ home: paths.home, projectStateDir: paths.projectStateDir })
    // Not in `baseTools`: subagents get neither the memory tool nor memory in their prompt.
    const ownsProject = (cwd: string): boolean =>
      samePath(resolvePaths({ cwd, env }).projectStateDir, paths.projectStateDir)
    tools.register(wrap(createMemoryTool(memory, { ownsProject })))
    // Main agent only: nobody answers a subagent.
    if (!askUserDenied(config.permissions.rules)) {
      tools.register(
        wrap(
          createAskUserTool({
            ...(options.questioner !== undefined ? { questioner: options.questioner } : {}),
            ...(options.noQuestionerReason !== undefined
              ? { unavailable: options.noQuestionerReason }
              : {}),
          }),
        ),
      )
    }
    // Main agent only: a subagent's list would be shown to nobody.
    if (!todoDenied(config.permissions.rules)) tools.register(wrap(createTodoTool()))
    const permissions: PermissionEngine = await createPermissionEngine({
      config: config.permissions,
      projectRoot: paths.projectRoot,
      home: paths.home,
      rememberedRulesFile: join(paths.projectStateDir, 'permissions.yaml'),
      memory: { user: memory.dir('user'), project: memory.dir('project') },
      // Only the user's file and the command line can set it: `loadConfig` ignores it in a project file.
      writableRoots: config.sandbox.writableRoots,
    })
    const sessions = createSessionStore({
      sessionsDir: paths.sessionsDir,
      onWarning: (warning) => pushOnce(warnings, warning),
    })
    const subagentCompactor: Compactor = createCompactor({ config: config.compaction })
    const compactor = keepTodosAcrossCompaction(subagentCompactor)
    const newContext = () =>
      createContextLoader({ projectRoot: paths.projectRoot, home: paths.home })
    const context = createContextLoader({
      projectRoot: paths.projectRoot,
      home: paths.home,
      memory: () => memory.snapshot(),
    })
    const checkpointer: Checkpointer | undefined = config.checkpoints.enabled
      ? createCheckpointer({
          projectRoot: paths.projectRoot,
          storeDir: join(paths.projectStateDir, 'checkpoints'),
          onWarning: (warning) => pushOnce(warnings, warning),
        })
      : undefined
    if (config.subagents.enabled) {
      const defined = await loadAgentDefinitions({
        home: paths.home,
        projectRoot: paths.projectRoot,
      })
      for (const warning of defined.warnings) pushOnce(warnings, warning)
      tools.register(
        wrap(
          createTaskTool({
            config: config.subagents,
            agents: defined.agents,
            // Only the model differs: the endpoint and the key stay those of the user's config.
            createLlm: (model) => createProvider({ config: { ...config.provider, model }, env }),
            onWarning: (warning) => pushOnce(warnings, warning),
            deps: {
              llm,
              tools: subagentTools,
              permissions,
              approver: options.approver,
              compactor: subagentCompactor,
            },
            maxToolResultChars: config.limits.maxToolResultChars,
            sessions,
            createContext: newContext,
            worktrees: {
              ...worktrees,
              // The same tools, rules and sandbox as the main agent, with the worktree as the project.
              scope: async (root, gitDir) => {
                // The worktree is the project here, so nothing else guards the repository's hooks and config.
                const writableRoots = config.sandbox.writableRoots.filter(
                  (dir) => !overlaps(dir, gitDir),
                )
                const scopedHooks = hooks.forProject(root)
                return {
                  tools: new ToolRegistry([
                    ...[
                      ...createFsTools({ projectRoot: root }),
                      createBashTool({
                        ...bashOptions,
                        projectRoot: root,
                        sandbox: {
                          ...config.sandbox,
                          readableRoots: [...config.sandbox.readableRoots, gitDir],
                          writableRoots,
                        },
                      }),
                    ].map((tool) => scopedHooks.wrapTool(tool)),
                    ...webTools,
                    ...mcpTools.values(),
                  ]),
                  // Files of their own for remembered answers: an approval given for a worktree
                  // must not allow the same thing in the workspace.
                  permissions: await createPermissionEngine({
                    config: config.permissions,
                    projectRoot: root,
                    home: paths.home,
                    rememberedRulesFile: join(paths.projectStateDir, 'worktree-permissions.yaml'),
                    writableRoots,
                  }),
                  asProject: await (worktreeAsProject ??= createPermissionEngine({
                    config: config.permissions,
                    projectRoot: paths.projectRoot,
                    home: paths.home,
                    rememberedRulesFile: join(
                      paths.projectStateDir,
                      'worktree-project-permissions.yaml',
                    ),
                    writableRoots: [],
                  })),
                  createContext: () => createContextLoader({ projectRoot: root, home: paths.home }),
                }
              },
            },
          }),
        ),
      )
    }

    const backgroundRunning = (sessionId: string): boolean =>
      bash.background
        .status()
        .some((each) => each.sessionId === sessionId && each.state === 'running')
    // Sessions whose log may end in a checkpoint marked `background`, and those with a turn in progress.
    const marked = new Map<string, Session>()
    const inTurn = new Set<string>()
    let closing: Promise<void> = Promise.resolve()
    /**
     * Once the last background command of a session has ended, a checkpoint ends the span undo
     * takes back, so that later changes by the user are not counted as the command's. During a
     * turn the loop's own checkpoints do that; this one would cut a span of running tool calls.
     * `how` says what is known: `ended` is called when the command ends, so the files as they
     * are now are what it left. `found` is called before a session is used again: a log still
     * ending in a marked checkpoint then was left by a harness that could not log the end (it
     * was killed, the session was closed first, or the log is a fork). When the command ended
     * is not known, so the span is ended where it began: undo leaves what came after it alone
     * instead of taking back what the user may have changed since.
     */
    const closeBackgroundSpan = (session: Session, how: 'ended' | 'found'): Promise<void> => {
      closing = closing.then(async () => {
        const id = session.meta.id
        if (checkpointer === undefined || inTurn.has(id) || backgroundRunning(id)) return
        marked.delete(id)
        const last = session.events().findLast((event) => event.type === 'checkpoint')
        if (last?.type !== 'checkpoint' || last.background !== true) return
        // Tool calls were cut short as well: their span reaches up to now, as it does without a background command.
        if (how === 'found' && last.beforeTools === true) return
        // Like the loop's checkpoints, a convenience: e.g. the session may be closed by now.
        try {
          const saved = how === 'ended' ? await checkpointer.save() : last.id
          if (saved !== undefined) {
            await session.append({ type: 'checkpoint', id: saved, beforeTools: false })
          }
        } catch {
          // The span stays open in the log; `found` ends it when the session is used again.
        }
      })
      return closing
    }
    bash.background.onChange(() => {
      for (const session of marked.values()) void closeBackgroundSpan(session, 'ended')
    })

    const turn = async (
      session: Session,
      input: string,
      runOptions: RunOptions | undefined,
      about: { sessionId: string; cwd: string },
    ): Promise<TurnResult> => {
      // Hooks have effects, so the turn must be known to be recordable before the first one runs.
      if (config.hooks.UserPromptSubmit.length > 0) await session.claim()
      const submitted = await hooks.userPromptSubmit({
        ...about,
        prompt: input,
        ...(runOptions?.signal !== undefined ? { signal: runOptions.signal } : {}),
      })
      // Logged before the user message their feedback becomes part of, and also when the prompt is refused.
      for (const run of submitted.runs) await session.append({ type: 'hook', run })
      if (submitted.denied !== undefined) throw new HarnessError('hook_denied', submitted.denied)
      const added = submitted.runs.flatMap((run) => run.feedback ?? [])

      const result = await runTurn(
        {
          llm,
          tools,
          permissions,
          approver: options.approver,
          context,
          compactor,
          limits: config.limits,
          ...(checkpointer !== undefined ? { checkpointer } : {}),
          backgroundRunning,
        },
        session,
        // What happened to background commands since the model last heard of them, e.g. between turns.
        [input, ...added, ...[bash.background.news(session.meta.id) ?? []].flat()].join('\n\n'),
        runOptions,
      )

      // An interrupted turn runs no Stop hooks: the user asked for everything to stop.
      const stopped = await hooks.stop({
        ...about,
        reason: result.reason,
        text: result.text,
        ...(runOptions?.signal !== undefined ? { signal: runOptions.signal } : {}),
      })
      for (const run of stopped) {
        await session.append({ type: 'hook', run })
        if (run.outcome !== 'ok') {
          pushOnce(warnings, `Stop hook "${run.command}" failed: ${run.reason ?? 'unknown'}`)
        }
      }
      return result
    }
    return {
      config,
      paths,
      warnings,
      llm,
      tools,
      sessions,
      memory,
      async skills() {
        const found = await listSkillCommands({ projectRoot: paths.projectRoot, home: paths.home })
        for (const warning of found.warnings) pushOnce(warnings, warning)
        return found.skills
      },
      worktrees: createWorktreeJanitor(worktrees),
      expandSkill: (name, args) =>
        expandSkillCommand({ projectRoot: paths.projectRoot, home: paths.home, name, args }),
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
      mcpStatus: () => mcp.status(),
      async reconnectMcp(server) {
        const status = await mcp.reconnect(server)
        refreshMcpWarnings()
        return status
      },
      background: () => bash.background.status(),
      stopBackground: (id) => bash.background.stop(id),
      lspStatus: () => lsp.status(),
      restartLsp: (server) => lsp.restart(server),
      onLspChange: (listener) => lsp.onChange(listener),
      onBackgroundChange: (listener) => bash.background.onChange(listener),
      async close() {
        try {
          await bash.background.close()
          // The checkpoints that end the spans of what was just stopped, for sessions still open.
          await closing
        } finally {
          try {
            await mcp.close()
          } finally {
            await lsp.close()
          }
        }
      },
      async undo(session) {
        if (checkpointer === undefined) return undefined
        const target = undoTarget(session.events())
        if (target === undefined) return undefined
        // Restoring changes the workspace: refuse before that when another process owns the session.
        await session.claim()
        await closeBackgroundSpan(session, 'found')
        const before = await checkpointer.save()
        const files = await checkpointer.revert(undoSpans(session.events(), target))
        await answerUnansweredCalls(session)
        await session.append({
          type: 'restore',
          checkpointSeq: target.seq,
          files: files.slice(0, UNDO_NOTE_FILES),
          ...(before !== undefined ? { before } : {}),
        })
        if (files.length > 0) {
          const shown = files.slice(0, UNDO_NOTE_FILES)
          const more = files.length - shown.length
          await session.append({
            type: 'message',
            message: {
              role: 'user',
              content: [
                'The user undid the file changes of your last turn: what it changed in the files was taken back. Changes made to the same files since then were kept.',
                `Files changed by the undo: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`,
                'Read a file again before you edit it. Do not redo the changes unless asked.',
              ].join('\n'),
            },
          })
        }
        return { files }
      },
      async run(session, input, runOptions) {
        const about = { sessionId: session.meta.id, cwd: session.meta.cwd }
        // Interrupting the turn, hooks included, stops everything the model has running, not only the call in flight.
        const signal = runOptions?.signal
        let stopping: Promise<void> | undefined
        const stopBackground = (): void => {
          stopping ??= bash.background.abortSession(session.meta.id)
        }
        if (signal?.aborted === true) stopBackground()
        signal?.addEventListener('abort', stopBackground, { once: true })
        try {
          await closeBackgroundSpan(session, 'found')
          inTurn.add(session.meta.id)
          marked.set(session.meta.id, session)
          return await turn(session, input, runOptions, about)
        } finally {
          signal?.removeEventListener('abort', stopBackground)
          await stopping
          inTurn.delete(session.meta.id)
          await closeBackgroundSpan(session, 'ended')
        }
      },
    }
  } catch (error) {
    // The caller gets no App to close, so the servers started above are stopped here.
    await background?.close().catch(() => undefined)
    await mcp.close().catch(() => undefined)
    await closeLsp?.().catch(() => undefined)
    throw error
  }
}

/** Whether one of the two directories is or holds the other, links followed. A path that cannot be read counts as overlapping. */
function overlaps(a: string, b: string): boolean {
  try {
    const [left, right] = [realpathExisting(a), realpathExisting(b)]
    return isPathUnder(left, right) || isPathUnder(right, left)
  } catch {
    return true
  }
}

function pushOnce(warnings: string[], warning: string): void {
  if (!warnings.includes(warning)) warnings.push(warning)
}
