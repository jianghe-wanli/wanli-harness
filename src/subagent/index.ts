import { dirname, join, relative, sep } from 'node:path'
import type { SubagentsConfig } from '../core/config.ts'
import { errorMessage, ToolInputError } from '../core/errors.ts'
import { runTurn, type LoopDeps } from '../core/loop.ts'
import { addUsage, emptyUsage } from '../core/tokens.ts'
import { asObject, defineTool, optionalString, requireString, ToolRegistry } from '../core/tool.ts'
import type {
  Approver,
  PermissionRequest,
  ContextLoader,
  LLMProvider,
  ModelSpend,
  PermissionEngine,
  Session,
  SessionStore,
  Tool,
  ToolContext,
  ToolResult,
  ToolSpec,
} from '../core/types.ts'
import { isPathUnder, realpathExisting } from '../core/paths.ts'
import { BUILT_IN_AGENTS, type AgentDefinition } from './agents.ts'
import {
  createWorktree,
  type Worktree,
  type WorktreeChanges,
  type WorktreeLeases,
} from './worktree.ts'
import {
  EXPLORE_TOOLS,
  stopExplanation,
  subagentInstructions,
  TASK_TOOL_NAME,
  taskDescription,
  type AgentChoice,
} from './prompt.ts'

export { loadAgentDefinitions } from './agents.ts'
export { createWorktreeJanitor } from './leftovers.ts'
export type {
  LeftoverBranch,
  LeftoverFate,
  LeftoverWorktree,
  Leftovers,
  PruneReport,
  WorktreeJanitor,
} from './leftovers.ts'
export type { WorktreeHost, WorktreeLeases } from './worktree.ts'
export type { AgentDefinition, AgentDefinitions, AgentDefinitionsOptions } from './agents.ts'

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
  /**
   * Lets a `general` subagent work in a git worktree of its own when the call
   * asks for it. Without it the `worktree` argument is not offered.
   */
  worktrees?: WorktreeOptions
  /**
   * Subagent types defined by the user and the project, offered beside the built-in ones. Each can
   * only choose among the tools in `deps.tools`; permissions and sandbox are those of every subagent.
   */
  agents?: readonly AgentDefinition[]
  /** A provider like `deps.llm` for another model. Without it a definition that names a model is left out. */
  createLlm?(model: string): LLMProvider
  /** Told about each definition, or part of one, that is left out. */
  onWarning?(warning: string): void
}

/** What a subagent that works in a worktree is built from: everything in it treats `root` as the project. */
export interface WorktreeScope {
  tools: ToolRegistry
  permissions: PermissionEngine
  /**
   * An engine of the worktree runs alone that has the project itself as its project. Each request is also
   * judged there as if it were made in the project, and a person's answers are recorded there too.
   */
  asProject?: PermissionEngine
  createContext(): ContextLoader
}

export interface WorktreeOptions {
  /** The project: the top of a git work tree. */
  projectRoot: string
  /** Where worktrees are created; outside the project and outside `home`. */
  dir: string
  /** Harness state root. */
  home: string
  env?: Record<string, string | undefined>
  /** Environment variables git must not see, such as the model key. */
  hiddenEnv?: readonly string[]
  /** Marks each worktree as in use by this process, so that `WorktreeJanitor` leaves it alone. */
  leases?: WorktreeLeases
  /**
   * Tools, permission engine and context loader whose project root is `root`.
   * `gitDir` is the git directory of the project, which git commands in the
   * worktree have to read.
   */
  scope(root: string, gitDir: string): Promise<WorktreeScope> | WorktreeScope
}

interface TaskArgs {
  description: string
  prompt: string
  agent: string
  worktree: boolean
}

/** One value of the `agent` argument and what a subagent of that type is. */
interface Agent {
  name: string
  /** It can only read: its engine allows nothing else, so it may run beside others. */
  readOnly: boolean
  /** Which of the tools a subagent may have this one gets. */
  keeps(tool: string): boolean
  definition?: AgentDefinition
}

/** Where one subagent runs and what it may use. */
interface Scope {
  tools: ToolRegistry
  permissions: PermissionEngine
  createContext(): ContextLoader
  cwd: string
  /** Set when the subagent works in a worktree instead of the workspace. */
  worktree?: Worktree
}

/** Kept free in a tool result for what is said about the worktree after the report. */
const WORKTREE_NOTE_CHARS = 2_500

const MAX_ERROR_CHARS = 1_000
/** Room kept for the lines around a clipped report. */
const CLIP_NOTE_CHARS = 120

/** The `task` tool: runs a subtask in a session of its own. See docs/architecture.md#subagent. */
export function createTaskTool(options: TaskToolOptions): Tool {
  // The task tool is left out by name as well, so a subagent cannot start another whatever the caller passed.
  const exploreTools = pickTools(options.deps.tools, (name) => EXPLORE_TOOLS.includes(name))
  const exploreNames = exploreTools.specs().map((spec) => spec.name)
  const agents = new Map<string, Agent>()
  agents.set('general', { name: 'general', readOnly: false, keeps: () => true })
  if (exploreNames.length > 0) {
    agents.set('explore', {
      name: 'explore',
      readOnly: true,
      keeps: (tool) => EXPLORE_TOOLS.includes(tool),
    })
  }
  for (const definition of options.agents ?? []) {
    const left = (why: string): void =>
      options.onWarning?.(`Subagent definition ${definition.path}: skipped, ${why}`)
    if (BUILT_IN_AGENTS.includes(definition.name) || agents.has(definition.name)) {
      left(`the name "${definition.name}" is already used`)
      continue
    }
    if (definition.model !== undefined && options.createLlm === undefined) {
      left('it names a model, and no other model can be used here')
      continue
    }
    const { tools } = definition
    // MCP tools come and go with their servers, so one that is not there now may be later.
    const unknown = (tools ?? []).filter(
      (tool) =>
        !tool.startsWith('mcp__') &&
        (tool === TASK_TOOL_NAME || options.deps.tools.get(tool) === undefined),
    )
    if (unknown.length > 0) {
      options.onWarning?.(
        `Subagent definition ${definition.path}: a subagent cannot have ${unknown.map((tool) => `"${tool}"`).join(', ')}; left out of its tools`,
      )
    }
    agents.set(definition.name, {
      name: definition.name,
      readOnly: tools !== undefined && tools.every((tool) => EXPLORE_TOOLS.includes(tool)),
      keeps: tools === undefined ? () => true : (tool) => tools.includes(tool),
      definition,
    })
  }
  const agentNames = [...agents.keys()]
  const choices: AgentChoice[] = [...agents.values()].map((agent) => ({
    name: agent.name,
    readOnly: agent.readOnly,
    ...(agent.definition !== undefined
      ? {
          description: agent.definition.description,
          ...(agent.definition.tools !== undefined
            ? {
                tools: agent.definition.tools.filter(
                  (tool) => tool !== TASK_TOOL_NAME && options.deps.tools.get(tool) !== undefined,
                ),
              }
            : {}),
        }
      : {}),
  }))
  const agentOf = (name: string): Agent =>
    agents.get(name) ?? { name, readOnly: true, keeps: () => false }
  const keeps = (agent: Agent) => (tool: string) => tool !== TASK_TOOL_NAME && agent.keeps(tool)
  const llms = new Map<string, LLMProvider>()
  const llmFor = (agent: Agent): LLMProvider => {
    const model = agent.definition?.model
    if (model === undefined || model === options.deps.llm.model) return options.deps.llm
    if (options.createLlm === undefined) throw new Error(`No provider for the model ${model}.`)
    const made = llms.get(model) ?? options.createLlm(model)
    llms.set(model, made)
    return made
  }
  const slots = createSlots(options.config.maxConcurrent)
  const approvals = createQueue()
  // The harness's own git commands for worktrees: one subagent's at a time, they take locks in the repository.
  const git = createQueue()
  // The worktree runs in progress: an answer a person gives one of them that names no file is told to the others.
  const running = new Set<WorktreeRun>()
  const readOnly = readOnlyEngine(options.deps.permissions)

  return defineTool<TaskArgs>({
    spec: {
      name: TASK_TOOL_NAME,
      description: taskDescription({
        agents: choices,
        exploreTools: exploreNames,
        maxConcurrent: slots.size,
        worktrees: options.worktrees !== undefined,
      }),
      parameters: {
        type: 'object',
        properties: {
          description: {
            type: 'string',
            description: 'What the subtask is, in 3 to 5 words. Shown to the user.',
          },
          prompt: {
            type: 'string',
            description:
              'The complete task for the subagent, with all the context it needs and what to report back.',
          },
          agent: {
            type: 'string',
            enum: agentNames,
            description: 'Which agent runs the task. Defaults to `general`.',
          },
          ...(options.worktrees !== undefined
            ? {
                worktree: {
                  type: 'boolean',
                  description:
                    'Not for an agent that can only read. `true` runs the subagent in a git worktree of its own; its changes come back as a branch that you apply yourself. Defaults to `false`.',
                },
              }
            : {}),
        },
        required: ['description', 'prompt'],
        additionalProperties: false,
      },
    },

    parse(raw) {
      const args = asObject(raw)
      const description = requireString(args, 'description').trim()
      if (description === '') throw new ToolInputError('"description" must not be empty.')
      const prompt = requireString(args, 'prompt')
      if (prompt.trim() === '') {
        throw new ToolInputError('"prompt" must not be empty: write the complete task in it.')
      }
      const agent = optionalString(args, 'agent') ?? 'general'
      if (!agents.has(agent)) {
        throw new ToolInputError(
          `"agent" must be one of: ${agentNames.join(', ')}. Got ${JSON.stringify(agent.slice(0, 40))}.`,
        )
      }
      const worktree = args.worktree ?? false
      if (typeof worktree !== 'boolean') throw new ToolInputError('"worktree" must be a boolean.')
      if (worktree && options.worktrees === undefined) {
        throw new ToolInputError('"worktree" is not available here. Leave it out.')
      }
      if (worktree && agentOf(agent).readOnly) {
        throw new ToolInputError(
          `"worktree" does not apply to the \`${agent}\` agent: it can only read and changes nothing. Leave it out.`,
        )
      }
      return { description, prompt, agent, worktree }
    },

    // The task itself touches nothing; every tool call of the subagent is authorised on its own.
    permissions: () => [],

    // Only a subagent that changes nothing in the workspace: one that cannot write, or one that writes
    // in a worktree of its own. A subagent that writes in the workspace needs it to itself.
    concurrent: (args) => (agentOf(args.agent).readOnly || args.worktree) && slots.size > 1,

    async execute(args, ctx) {
      let release: () => void
      try {
        release = await slots.take(ctx.signal)
      } catch {
        return {
          content: `The subagent was not started: ${stopExplanation('aborted', options.config, ctx.signal)}`,
          isError: true,
        }
      }
      try {
        if (args.worktree) return await startInWorktree(args, ctx)
        const agent = agentOf(args.agent)
        const scope: Scope = {
          tools:
            agent.name === 'explore'
              ? exploreTools
              : new FollowingTools(options.deps.tools, keeps(agent)),
          permissions: agent.readOnly ? readOnly : options.deps.permissions,
          createContext: options.createContext,
          cwd: ctx.cwd,
        }
        return await start(args, ctx, scope, options.maxToolResultChars)
      } finally {
        release()
      }
    },
  })

  /**
   * Nothing runs unless the worktree and everything scoped to it exist: a
   * subagent that was to be kept out of the workspace is never run in it.
   */
  async function startInWorktree(args: TaskArgs, ctx: ToolContext): Promise<ToolResult> {
    const host = options.worktrees
    const refused = (why: string): ToolResult => ({
      content: `The subagent was not started: no git worktree could be set up for it (${clip(why, MAX_ERROR_CHARS)}). Nothing was done. Call \`task\` without \`worktree\` only if the subagent may work directly in the workspace.`,
      isError: true,
    })
    if (host === undefined) return refused('worktrees are not available')
    const stoppedFirst = (): ToolResult => ({
      content: `The subagent was not started: ${stopExplanation('aborted', options.config, ctx.signal)}`,
      isError: true,
    })
    if (ctx.signal.aborted) return stoppedFirst()
    if (!isPathUnder(ctx.cwd, host.projectRoot)) {
      return refused(
        `the session works in ${ctx.cwd}, outside the project ${host.projectRoot} the worktree would be made from`,
      )
    }
    let made: Worktree | undefined
    try {
      // It may have waited for the git commands of other subagents, and been stopped meanwhile.
      made = await git.run(async () => (ctx.signal.aborted ? undefined : createWorktree(host)))
    } catch (error) {
      return refused(errorMessage(error))
    }
    if (made === undefined) return stoppedFirst()
    const worktree = made
    let result: ToolResult
    let here: WorktreeRun | undefined
    try {
      const scoped = await host.scope(worktree.root, worktree.gitDir)
      here = { permissions: scoped.permissions, root: worktree.root }
      running.add(here)
      const others = (): WorktreeRun[] => [...running].filter((run) => run !== here)
      const scope: Scope = {
        tools: pickTools(scoped.tools, keeps(agentOf(args.agent))),
        permissions: asInProject(
          scoped.permissions,
          scoped.asProject,
          options.deps.permissions,
          worktree.root,
          host.projectRoot,
          others,
        ),
        createContext: () => scoped.createContext(),
        cwd: worktree.cwdFor(ctx.cwd),
        worktree,
      }
      const limit = Math.max(0, options.maxToolResultChars - WORKTREE_NOTE_CHARS)
      result = await start(args, ctx, scope, limit)
    } catch (error) {
      result = refused(errorMessage(error))
    } finally {
      if (here !== undefined) running.delete(here)
    }
    let changes: WorktreeChanges
    try {
      changes = await git.run(() => worktree.finish(args.description))
    } catch (error) {
      result.content += `\n\n[The changes the subagent made in its worktree ${worktree.root} could not be recorded: ${clip(errorMessage(error), MAX_ERROR_CHARS)}. Nothing was changed in the workspace. Tell the user.]`
      result.isError = true
      return result
    }
    result.content += `\n\n${worktreeNote(changes, host.projectRoot)}`
    return result
  }

  async function start(
    args: TaskArgs,
    ctx: ToolContext,
    scope: Scope,
    limit: number,
  ): Promise<ToolResult> {
    let session: Session
    try {
      session = await options.sessions.create({
        cwd: scope.cwd,
        parentId: ctx.sessionId,
        kind: 'subagent',
      })
    } catch (error) {
      return {
        content: `The subagent could not be started: ${clip(errorMessage(error), MAX_ERROR_CHARS)}\nNothing was done. Do the task yourself.`,
        isError: true,
      }
    }

    let result: ToolResult
    try {
      result = await run(session, scope, args, ctx, limit)
    } catch (error) {
      const interrupted = ctx.signal.aborted
      result = stopped(
        session,
        interrupted
          ? stopExplanation('aborted', options.config, ctx.signal)
          : `it failed with an error: ${clip(errorMessage(error), MAX_ERROR_CHARS)}\nIf the error is temporary, run the task again; otherwise do the work yourself.`,
        lastAssistantText(session),
        limit,
      )
    }

    const spent = spentIn(session)
    if (spent.length > 0) result.spent = spent
    try {
      await session.close()
    } catch (error) {
      result.content += `\n\n[The subagent session ${session.meta.id} could not be closed: ${clip(errorMessage(error), MAX_ERROR_CHARS)}]`
    }
    return result
  }

  /**
   * Subagents that run at the same time ask one at a time, and each request
   * says which call it comes from. A request that waited is judged again:
   * what the user asked to remember meanwhile may have settled it.
   */
  function approverFor(ctx: ToolContext, permissions: PermissionEngine): Approver {
    const origin = ctx.toolCallId !== undefined ? { toolCallId: ctx.toolCallId } : undefined
    return {
      ask: (request, verdict, signal) =>
        approvals.run(async (waited) => {
          signal.throwIfAborted()
          if (waited) {
            const now = permissions.evaluate(request)
            if (now.decision === 'allow') return { decision: 'allow' }
            if (now.decision === 'deny') return { decision: 'deny', feedback: now.reason }
          }
          return options.deps.approver.ask(request, verdict, signal, origin)
        }),
    }
  }

  async function run(
    session: Session,
    scope: Scope,
    args: TaskArgs,
    ctx: ToolContext,
    limit: number,
  ): Promise<ToolResult> {
    const context = scope.createContext()
    const { tools, permissions } = scope
    const agent = agentOf(args.agent)
    const llm = llmFor(agent)
    const approver = approverFor(ctx, permissions)
    const limits = {
      maxSteps: options.config.maxSteps,
      maxTurnTokens: options.config.maxTurnTokens,
      maxToolResultChars: options.maxToolResultChars,
    }
    const base = await context.systemPrompt({
      cwd: scope.cwd,
      tools: tools.specs(),
      model: llm.model,
    })
    const instructions = subagentInstructions({
      readOnly: agent.readOnly,
      ...(agent.definition !== undefined && agent.definition.prompt !== ''
        ? { definition: { name: agent.name, prompt: agent.definition.prompt } }
        : {}),
      maxSteps: limits.maxSteps,
      ...(scope.worktree !== undefined && options.worktrees !== undefined
        ? { worktree: { root: scope.worktree.root, projectRoot: options.worktrees.projectRoot } }
        : {}),
    })
    await session.append({
      type: 'message',
      message: { role: 'system', content: `${base}\n\n${instructions}` },
    })

    const turn = await runTurn(
      { ...options.deps, llm, permissions, approver, tools, context, limits },
      session,
      args.prompt,
      {
        signal: ctx.signal,
        ...(ctx.emit !== undefined ? { onEvent: ctx.emit } : {}),
      },
    )
    if (turn.reason === 'done') {
      return { content: clip(turn.text, limit) }
    }
    return stopped(
      session,
      stopExplanation(turn.reason, limits, ctx.signal),
      turn.text.trim() !== '' ? turn.text : lastAssistantText(session),
      limit,
    )
  }
}

/** What the calling model is told about the worktree after the report: where the changes are and how to take them. */
function worktreeNote(changes: WorktreeChanges, projectRoot: string): string {
  const lines =
    changes.branch === undefined
      ? [
          'The subagent worked in a git worktree of its own and left no file changes there. Nothing was changed in the workspace.',
        ]
      : [
          `The subagent worked in a git worktree of its own. Nothing was changed in the workspace: its file changes are on the branch \`${changes.branch}\`.`,
          ...(changes.stat !== undefined && changes.stat !== '' ? [changes.stat] : []),
          `Run git for them in ${projectRoot}: in a directory below it \`git apply\` leaves out the files outside that directory. Review them with \`git show ${changes.branch}\`. To apply them to the workspace run \`git show --format= --binary ${changes.branch} | git apply\`, or take single files with \`git checkout ${changes.branch} -- <path>\`. Delete the branch with \`git branch -D ${changes.branch}\` when it is no longer needed.`,
        ]
  return `[${[...lines, ...changes.problems].join('\n')}]`
}

/** A worktree run in progress: the engine that has the worktree at `root` as its project. */
interface WorktreeRun {
  permissions: PermissionEngine
  root: string
}

const STRICTNESS = { allow: 0, ask: 1, deny: 2 } as const

/**
 * The engine of a worktree run. A file of the worktree is a copy of a file of
 * the project, so the rules that hold for the project's file hold for the copy:
 * each request is also judged as if it were made in the project, and the
 * stricter verdict counts. `asProject` does that and takes the answers of a
 * person as well, so that it asks once; it belongs to the worktree runs, so
 * those answers allow nothing in the workspace. Of the main agent's engine,
 * which cannot be given them, only a denial is taken over.
 */
function asInProject(
  scoped: PermissionEngine,
  asProject: PermissionEngine | undefined,
  main: PermissionEngine,
  root: string,
  projectRoot: string,
  others: () => WorktreeRun[] = () => [],
): PermissionEngine {
  // Tools may name the worktree by its real path: a short Windows name or a link is spelled out there.
  const roots = [...new Set([root, real(root)])]
  // The other worktrees of the project lie beside this one and hold copies of the same files.
  const beside = [...new Set(roots.map((spelling) => dirname(spelling)))]
  const original = (path: string): string | undefined => {
    const under = roots.find((spelling) => isPathUnder(path, spelling))
    if (under !== undefined) return join(projectRoot, relative(under, path))
    for (const dir of beside) {
      if (!isPathUnder(path, dir)) continue
      const [worktree, ...rest] = relative(dir, path).split(sep)
      if (worktree !== undefined && worktree !== '') return join(projectRoot, ...rest)
    }
    return undefined
  }
  const besides = beside.map((dir) => new RegExp(`${escapeRegExp(dir + sep)}[^\\s/\\\\'"]+`, 'g'))
  const named = (command: string): boolean =>
    [...roots, ...beside.map((dir) => dir + sep)].some((spelling) => command.includes(spelling))
  // Put where a worktree is named, a project path with a space or another character the shell reads
  // would make a different command of it, and the rules would be applied to that.
  const rewritable = (command: string): boolean => PLAIN_PATH.test(projectRoot) || !named(command)
  const inProject = (request: PermissionRequest): PermissionRequest | undefined => {
    if (request.kind === 'read' || request.kind === 'write') {
      const path = original(request.path)
      return path === undefined ? undefined : { ...request, path }
    }
    if (request.kind === 'exec') {
      if (!rewritable(request.command)) return undefined
      return {
        ...request,
        command: besides.reduce(
          (command, worktree) => command.replace(worktree, () => projectRoot),
          roots.reduce(
            (command, spelling) => command.split(spelling).join(projectRoot),
            request.command,
          ),
        ),
        cwd: original(request.cwd) ?? request.cwd,
      }
    }
    return undefined
  }
  return {
    evaluate(request, approved) {
      if (request.kind === 'exec' && !rewritable(request.command)) {
        return {
          decision: 'deny',
          reason: `The command names a worktree by its full path, which cannot be checked against the rules of the project here. Name the files by paths relative to the working directory ${request.cwd} instead.`,
        }
      }
      const verdict = scoped.evaluate(request, approved)
      const mirrored = inProject(request)
      if (mirrored === undefined || verdict.decision === 'deny') return verdict
      const denied = main.evaluate(mirrored)
      if (denied.decision === 'deny') return denied
      if (asProject === undefined) return verdict
      const there = asProject.evaluate(
        mirrored,
        approved?.map((given) => inProject(given) ?? given),
      )
      if (STRICTNESS[there.decision] > STRICTNESS[verdict.decision]) return there
      // Allowed by both: a person's answer counts whichever of the two holds it.
      return there.answered === true && verdict.decision === 'allow'
        ? { ...verdict, answered: true }
        : verdict
    },
    async remember(request, decision, scope) {
      const mirrored = inProject(request)
      // All begun before any is awaited: an engine takes an answer in at once and then writes its file,
      // and a request that waited for this answer is judged again before the files are written.
      await Promise.all([
        scoped.remember(request, decision, scope),
        mirrored !== undefined ? asProject?.remember(mirrored, decision, scope) : undefined,
        // A run that started before this answer has an engine that does not know it and would ask again.
        // Only an answer that names no file is passed on: the same path may be another file in
        // another worktree (a link to somewhere else), which the person did not see.
        ...(request.kind === 'mcp' || request.kind === 'fetch'
          ? others().map((other) => other.permissions.remember(request, decision, 'session'))
          : []),
      ])
    },
  }
}

/** A path that reads the same wherever it stands in a shell command. */
const PLAIN_PATH = /^[A-Za-z0-9_./+@%,=-]+$/

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function real(path: string): string {
  try {
    return realpathExisting(path)
  } catch {
    return path
  }
}

/** The engine of an `explore` run: whatever its tools ask for, nothing but reading can be allowed. */
function readOnlyEngine(engine: PermissionEngine): PermissionEngine {
  return {
    evaluate(request, approved) {
      if (request.kind !== 'read') {
        return {
          decision: 'deny',
          reason: 'This agent can only read. Report what has to be changed or run instead.',
        }
      }
      return engine.evaluate(request, approved)
    },
    async remember(request, decision, scope) {
      if (request.kind === 'read') await engine.remember(request, decision, scope)
    },
  }
}

/** At most `size` holders at a time; the rest wait in the order they asked. */
function createSlots(configured: number): {
  size: number
  take(signal: AbortSignal): Promise<() => void>
} {
  // A value that is not a usable count means one at a time, never unlimited.
  const size = Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : 1
  let free = size
  const waiting: { start(): void; cancel(): void }[] = []
  const release = (): void => {
    const next = waiting.shift()
    if (next !== undefined) next.start()
    else free += 1
  }
  const once = (): (() => void) => {
    let released = false
    return () => {
      if (released) return
      released = true
      release()
    }
  }
  return {
    size,
    take(signal) {
      if (free > 0) {
        free -= 1
        return Promise.resolve(once())
      }
      if (signal.aborted) return Promise.reject(new Error('aborted'))
      return new Promise((resolve, reject) => {
        const entry = {
          start: (): void => {
            signal.removeEventListener('abort', entry.cancel)
            resolve(once())
          },
          cancel: (): void => {
            const at = waiting.indexOf(entry)
            if (at >= 0) waiting.splice(at, 1)
            reject(new Error('aborted'))
          },
        }
        waiting.push(entry)
        signal.addEventListener('abort', entry.cancel, { once: true })
      })
    },
  }
}

/** Runs one piece of work at a time, in the order given; `waited` tells it that others went first. */
function createQueue(): { run<T>(work: (waited: boolean) => Promise<T>): Promise<T> } {
  let tail: Promise<unknown> = Promise.resolve()
  let pending = 0
  return {
    run(work) {
      const waited = pending > 0
      pending += 1
      const done = tail.then(() => work(waited))
      tail = done
        .catch(() => undefined)
        .finally(() => {
          pending -= 1
        })
      return done
    },
  }
}

function pickTools(source: ToolRegistry, keep: (name: string) => boolean): ToolRegistry {
  const picked = new ToolRegistry()
  for (const spec of source.specs()) {
    const tool = source.get(spec.name)
    if (tool !== undefined && keep(spec.name)) picked.register(tool)
  }
  return picked
}

/** The tools of `source` that `keep` lets through, as they are now: the source may change while a task runs (MCP). */
class FollowingTools extends ToolRegistry {
  readonly #source: ToolRegistry
  readonly #keep: (name: string) => boolean

  constructor(source: ToolRegistry, keep: (name: string) => boolean) {
    super()
    this.#source = source
    this.#keep = keep
  }

  override get(name: string): Tool | undefined {
    return this.#keep(name) ? this.#source.get(name) : undefined
  }

  override specs(): ToolSpec[] {
    return this.#source.specs().filter((spec) => this.#keep(spec.name))
  }
}

/** Room below which a partial text is left out rather than cut to a few characters. */
const MIN_PARTIAL_CHARS = 2 * CLIP_NOTE_CHARS

// The session id comes first so that no cap, here or in the loop, can cut it off.
function stopped(session: Session, why: string, partial: string, limit: number): ToolResult {
  const head = `The subagent (session ${session.meta.id}) did not finish: ${why}`
  if (partial.trim() === '') {
    return { content: `${head}\nIt had not written any text.`, isError: true }
  }
  const intro = '\n\nIts last message, which is not a finished report:\n'
  const room = limit - head.length - intro.length
  if (partial.length > room && room < MIN_PARTIAL_CHARS) {
    return { content: `${head}\nWhat it had written is too long to include.`, isError: true }
  }
  return { content: `${head}${intro}${clip(partial, room)}`, isError: true }
}

/** Text of the latest assistant message that has any, read from the log so compaction cannot hide it. */
function lastAssistantText(session: Session): string {
  const events = session.events()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'message' || event.message.role !== 'assistant') continue
    if (event.message.content.trim() !== '') return event.message.content
  }
  return ''
}

/** Every model request logged in the session, compaction included, summed per model. */
function spentIn(session: Session): ModelSpend[] {
  const byModel = new Map<string, ModelSpend>()
  for (const event of session.events()) {
    if (event.type !== 'usage') continue
    const spend = byModel.get(event.model)
    if (spend === undefined) {
      byModel.set(event.model, { model: event.model, usage: addUsage(emptyUsage(), event.usage) })
    } else {
      spend.usage = addUsage(spend.usage, event.usage)
    }
  }
  return [...byModel.values()]
}

/** Keeps the start and the end of a text longer than `max` and says how much is missing. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= CLIP_NOTE_CHARS) return text.slice(0, Math.max(0, max))
  const room = max - CLIP_NOTE_CHARS
  const head = text.slice(0, Math.floor(room * 0.7))
  const tail = text.slice(text.length - Math.floor(room * 0.3))
  const omitted = text.length - head.length - tail.length
  return `${head}\n\n[... ${omitted} characters left out because the text is too long ...]\n\n${tail}`
}
