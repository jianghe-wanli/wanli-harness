import type { SubagentsConfig } from '../core/config.ts'
import { errorMessage, ToolInputError } from '../core/errors.ts'
import { runTurn, type LoopDeps } from '../core/loop.ts'
import { addUsage, emptyUsage } from '../core/tokens.ts'
import { asObject, defineTool, optionalString, requireString, ToolRegistry } from '../core/tool.ts'
import type {
  ContextLoader,
  ModelSpend,
  Session,
  SessionStore,
  Tool,
  ToolContext,
  ToolResult,
  ToolSpec,
} from '../core/types.ts'
import {
  EXPLORE_TOOLS,
  stopExplanation,
  subagentInstructions,
  TASK_TOOL_NAME,
  taskDescription,
  type AgentKind,
} from './prompt.ts'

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

interface TaskArgs {
  description: string
  prompt: string
  agent: AgentKind
}

const MAX_ERROR_CHARS = 1_000
/** Room kept for the lines around a clipped report. */
const CLIP_NOTE_CHARS = 120

/** The `task` tool: runs a subtask in a session of its own. See docs/architecture.md#subagent. */
export function createTaskTool(options: TaskToolOptions): Tool {
  // The task tool is left out by name as well, so a subagent cannot start another whatever the caller passed.
  const exploreTools = pickTools(options.deps.tools, (name) => EXPLORE_TOOLS.includes(name))
  const exploreNames = exploreTools.specs().map((spec) => spec.name)
  const agents: AgentKind[] = exploreNames.length > 0 ? ['general', 'explore'] : ['general']

  return defineTool<TaskArgs>({
    spec: {
      name: TASK_TOOL_NAME,
      description: taskDescription({ agents, exploreTools: exploreNames }),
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
            enum: agents,
            description: 'Which agent runs the task. Defaults to `general`.',
          },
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
      if (!agents.some((known) => known === agent)) {
        throw new ToolInputError(
          `"agent" must be one of: ${agents.join(', ')}. Got ${JSON.stringify(agent.slice(0, 40))}.`,
        )
      }
      return { description, prompt, agent: agent as AgentKind }
    },

    // The task itself touches nothing; every tool call of the subagent is authorised on its own.
    permissions: () => [],

    async execute(args, ctx) {
      const tools =
        args.agent === 'explore'
          ? exploreTools
          : new FollowingTools(options.deps.tools, (name) => name !== TASK_TOOL_NAME)
      const limit = options.maxToolResultChars

      let session: Session
      try {
        session = await options.sessions.create({
          cwd: ctx.cwd,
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
        result = await run(session, tools, args, ctx)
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
    },
  })

  async function run(
    session: Session,
    tools: ToolRegistry,
    args: TaskArgs,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const context = options.createContext()
    const limits = {
      maxSteps: options.config.maxSteps,
      maxTurnTokens: options.config.maxTurnTokens,
      maxToolResultChars: options.maxToolResultChars,
    }
    const base = await context.systemPrompt({
      cwd: ctx.cwd,
      tools: tools.specs(),
      model: options.deps.llm.model,
    })
    const instructions = subagentInstructions({ agent: args.agent, maxSteps: limits.maxSteps })
    await session.append({
      type: 'message',
      message: { role: 'system', content: `${base}\n\n${instructions}` },
    })

    const turn = await runTurn({ ...options.deps, tools, context, limits }, session, args.prompt, {
      signal: ctx.signal,
      ...(ctx.emit !== undefined ? { onEvent: ctx.emit } : {}),
    })
    if (turn.reason === 'done') {
      return { content: clip(turn.text, options.maxToolResultChars) }
    }
    return stopped(
      session,
      stopExplanation(turn.reason, limits, ctx.signal),
      turn.text.trim() !== '' ? turn.text : lastAssistantText(session),
      options.maxToolResultChars,
    )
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
