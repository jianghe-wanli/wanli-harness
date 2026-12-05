import type { LimitsConfig } from './config.ts'
import { ContextOverflowError, errorMessage, RequestAbortedError, stoppedBy } from './errors.ts'
import { diffTools, projectTools } from './projection.ts'
import { addUsage, emptyUsage, estimateTokens } from './tokens.ts'
import type { ToolRegistry } from './tool.ts'
import type {
  AgentEvent,
  Approver,
  ChatResponse,
  Checkpointer,
  Compactor,
  ContextLoader,
  LLMProvider,
  PermissionEngine,
  PermissionRequest,
  Session,
  ToolCall,
  ToolContext,
  ToolResult,
  ToolSpec,
  TurnEndReason,
  TurnResult,
  Usage,
} from './types.ts'

export interface LoopDeps {
  llm: LLMProvider
  tools: ToolRegistry
  permissions: PermissionEngine
  approver: Approver
  context: ContextLoader
  compactor: Compactor
  limits: LimitsConfig
  /** When given, the workspace files are recorded before the turn and before each batch of tool calls. */
  checkpointer?: Checkpointer
}

export interface RunOptions {
  signal?: AbortSignal
  onEvent?: (event: AgentEvent) => void
}

const interrupted = (signal: AbortSignal): string =>
  `${stoppedBy(signal)} before this tool call completed.`
const LOST =
  'No result: the session stopped before this tool call finished. It may or may not have taken effect; check before repeating it.'
const CUT_OFF =
  'Not run: the response hit the output limit, so the arguments of this tool call may be incomplete. Call the tool again with a shorter payload, for example by writing a large file in several steps.'

/**
 * Logged when a turn is stopped while the model has not answered. Without it
 * the request stays open in the history and the model takes it up again on
 * the next turn, although whoever stopped it wanted it dropped.
 */
export const UNANSWERED_NOTE =
  'The turn above was stopped before you replied. Do not go back to it unless the user asks again.'

/** Sent once per turn when the model returns neither text nor a tool call. */
export const EMPTY_REPLY_REMINDER =
  'Your last reply had no text and no tool call. Continue the task: call a tool through the tool-calling interface, or give your final answer as text.'

/**
 * Runs one user turn: append the input, then alternate model requests and
 * tool calls until the model stops calling tools or a limit is hit.
 *
 * Invariants: every message sent to the model comes from `session.messages()`,
 * the tool list sent with it is `projectTools(session.events())`,
 * and every assistant tool call is followed by exactly one tool message, even
 * on denial, failure, or abort.
 */
export async function runTurn(
  deps: LoopDeps,
  session: Session,
  input: string,
  options: RunOptions = {},
): Promise<TurnResult> {
  const signal = options.signal ?? new AbortController().signal
  const emit = options.onEvent ?? (() => {})
  const toolContext: ToolContext = {
    cwd: session.meta.cwd,
    sessionId: session.meta.id,
    signal,
    decide: (request) => deps.permissions.evaluate(request).decision,
  }
  const maxChars = deps.limits.maxToolResultChars

  let usage = emptyUsage()
  let lastUsage: Usage | undefined
  let steps = 0
  let text = ''
  let remindedOfEmptyReply = false
  /** How long the tool call being handled ran; the wait for approval is not part of it. */
  let executionMs = 0

  const finish = (reason: TurnEndReason): TurnResult => {
    emit({ type: 'turn_end', reason })
    return { reason, text, steps, usage }
  }

  const stopUnanswered = async (): Promise<TurnResult> => {
    await session.append({ type: 'message', message: { role: 'user', content: UNANSWERED_NOTE } })
    return finish('aborted')
  }

  const budgetSpent = (): boolean => {
    const budget = deps.limits.maxTurnTokens
    return budget > 0 && usage.inputTokens + usage.outputTokens >= budget
  }

  const compact = async (): Promise<boolean> => {
    const event = await deps.compactor.compact({ session, llm: deps.llm, signal })
    if (event === undefined) return false
    lastUsage = undefined
    emit({ type: 'compaction', event })
    return true
  }

  /** The tool list for the next request, recorded first when it differs from what the log says. */
  const toolSpecs = async (): Promise<ToolSpec[]> => {
    const recorded = projectTools(session.events())
    const change = diffTools(recorded, deps.tools.specs())
    if (change === undefined) return recorded
    await session.append({ type: 'tools', ...change })
    return projectTools(session.events())
  }

  let abortedRequest: RequestAbortedError | undefined
  const requestModel = async (): Promise<ChatResponse> => {
    const tools = await toolSpecs()
    try {
      return await deps.llm.chat({ messages: session.messages(), tools, signal }, (delta) =>
        emit(
          delta.type === 'text'
            ? { type: 'text_delta', text: delta.text }
            : { type: 'reasoning_delta', text: delta.text },
        ),
      )
    } catch (error) {
      if (error instanceof RequestAbortedError) abortedRequest = error
      throw error
    }
  }

  const checkpoint = async (kind: 'turnStart' | 'before' | 'after'): Promise<void> => {
    if (deps.checkpointer === undefined) return
    // Checkpoints are a convenience: a turn must not fail because one could not be taken.
    const id = await deps.checkpointer.save().catch(() => undefined)
    if (id === undefined) return
    await session.append({
      type: 'checkpoint',
      id,
      ...(kind === 'turnStart' ? { turnStart: true } : {}),
      beforeTools: kind === 'before',
    })
  }
  /**
   * Tool calls are running since the last checkpoint. Undo takes back what
   * changed while they were, so the time a model or a person takes to answer,
   * in which somebody else may change files, is kept out of it.
   */
  let toolsRunning = false
  const toolsStart = async (): Promise<void> => {
    if (toolsRunning) return
    await checkpoint('before')
    toolsRunning = true
  }
  const toolsPause = async (): Promise<void> => {
    if (!toolsRunning) return
    await checkpoint('after')
    toolsRunning = false
  }

  await answerUnansweredCalls(session)
  await checkpoint('turnStart')
  await session.append({ type: 'message', message: { role: 'user', content: input } })
  lastUsage = usageFromLog(session, deps.llm.model)

  while (steps < deps.limits.maxSteps) {
    if (signal.aborted) return stopUnanswered()

    const messages = session.messages()
    const contextWindow = deps.llm.contextWindow
    let response: ChatResponse
    try {
      if (deps.compactor.shouldCompact({ messages, lastUsage, contextWindow })) await compact()
      steps += 1
      try {
        response = await requestModel()
      } catch (error) {
        if (!(error instanceof ContextOverflowError) || signal.aborted) throw error
        if (!(await compact())) throw error
        response = await requestModel()
      }
    } catch (error) {
      if (!signal.aborted) throw error
      // The provider bills what an interrupted request had used; nothing else would record it.
      if (abortedRequest?.usage !== undefined) {
        usage = addUsage(usage, abortedRequest.usage)
        await session.append({
          type: 'usage',
          usage: abortedRequest.usage,
          model: deps.llm.model,
          aborted: true,
          ...(abortedRequest.estimated ? { estimated: true as const } : {}),
        })
      }
      return stopUnanswered()
    }

    lastUsage = response.usage
    usage = addUsage(usage, response.usage)
    text = response.message.content
    await session.append({ type: 'message', message: response.message })
    await session.append({ type: 'usage', usage: response.usage, model: deps.llm.model })
    emit({ type: 'assistant_message', message: response.message, usage: response.usage })

    const calls = response.message.toolCalls ?? []
    if (calls.length === 0) {
      if (response.finishReason === 'length') return finish('length')
      if (text.trim() !== '') return finish('done')
      // Neither an answer nor a tool call: some models put the call in their reasoning instead.
      text = ''
      if (remindedOfEmptyReply) return finish('empty')
      if (budgetSpent()) return finish('token_budget')
      remindedOfEmptyReply = true
      await session.append({
        type: 'message',
        message: { role: 'user', content: EMPTY_REPLY_REMINDER },
      })
      continue
    }

    // The output limit may have cut the arguments short; running them could do something unintended.
    const cutOff = response.finishReason === 'length'
    for (const call of calls) {
      emit({ type: 'tool_start', call })
      executionMs = 0
      const result = signal.aborted
        ? failure(interrupted(signal))
        : cutOff
          ? failure(CUT_OFF)
          : withHookFeedback(
              await runToolCall(call).catch((error) => capResult(toolCrash(call)(error), maxChars)),
            )
      for (const run of result.hooks ?? []) {
        await session.append({ type: 'hook', run, toolCallId: call.id })
      }
      await session.append({
        type: 'message',
        message: {
          role: 'tool',
          toolCallId: call.id,
          name: call.name,
          content: result.content,
          ...(result.isError ? { isError: true } : {}),
        },
      })
      for (const spend of result.spent ?? []) {
        usage = addUsage(usage, spend.usage)
        await session.append({ ...spend, type: 'usage', source: 'subagent' })
      }
      emit({ type: 'tool_end', call, result, durationMs: executionMs })
    }
    await toolsPause()

    if (signal.aborted) return finish('aborted')
    if (budgetSpent()) return finish('token_budget')
  }
  return finish('max_steps')

  async function runToolCall(call: ToolCall): Promise<ToolResult> {
    const fail = (content: string): ToolResult => capResult(failure(content), maxChars)
    const tool = deps.tools.get(call.name)
    if (tool === undefined) {
      const known = deps.tools
        .specs()
        .map((spec) => spec.name)
        .join(', ')
      return fail(`Unknown tool "${call.name}". Available tools: ${known}.`)
    }

    let args: unknown
    let requests: PermissionRequest[]
    let refusal: string | undefined
    try {
      const decoded: unknown = call.arguments.trim() === '' ? {} : JSON.parse(call.arguments)
      args = tool.parse(decoded)
      requests = tool.permissions(args, toolContext)
      refusal = tool.refusal?.(args, toolContext)
    } catch (error) {
      return fail(`Invalid arguments for "${call.name}": ${errorMessage(error)}`)
    }
    if (refusal !== undefined) return fail(refusal)

    const approved: PermissionRequest[] = []
    for (const request of requests) {
      const outcome = await authorize(request)
      if (typeof outcome !== 'string') return fail(outcome.denial)
      if (outcome === 'person') approved.push(request)
    }

    await toolsStart()
    let result: ToolResult
    const startedAt = Date.now()
    try {
      result = capResult(
        await tool.execute(args, {
          ...toolContext,
          decide: (request) => deps.permissions.evaluate(request, approved).decision,
          granted: requests,
          emit: (event) => emit({ type: 'subagent', call, event }),
        }),
        maxChars,
      )
    } catch (error) {
      if (signal.aborted) return fail(interrupted(signal))
      return fail(`Tool "${call.name}" failed: ${errorMessage(error)}`)
    } finally {
      executionMs = Date.now() - startedAt
    }

    const notes: string[] = []
    for (const request of requests) {
      if (!('path' in request)) continue
      try {
        const note = await deps.context.onPathAccess(request.path)
        if (note !== undefined && note !== '') notes.push(note)
      } catch {
        // Context files are advisory; a broken one must not fail the tool call.
      }
    }
    if (notes.length === 0) return result
    return { ...result, content: [result.content, ...notes].join('\n\n') }
  }

  /** Tells who let the request through, the mode and rules or a person, or why it may not proceed. */
  async function authorize(
    request: PermissionRequest,
  ): Promise<'policy' | 'person' | { denial: string }> {
    const verdict = deps.permissions.evaluate(request)
    if (verdict.decision === 'allow') return verdict.answered === true ? 'person' : 'policy'

    if (verdict.decision === 'deny') {
      await session.append({ type: 'permission', request, verdict })
      emit({ type: 'permission', request, verdict })
      return { denial: `Permission denied: ${verdict.reason}` }
    }

    await toolsPause()
    let answer
    try {
      answer = await deps.approver.ask(request, verdict, signal)
    } catch (error) {
      if (signal.aborted) return { denial: interrupted(signal) }
      throw error
    }
    if (answer.remember !== undefined) {
      await deps.permissions.remember(request, answer.decision, answer.remember)
    }
    await session.append({ type: 'permission', request, verdict, answer })
    emit({ type: 'permission', request, verdict, answer })
    if (answer.decision === 'allow') return 'person'
    const feedback = answer.feedback ? ` User feedback: ${answer.feedback}` : ''
    return { denial: `Permission denied by the user.${feedback}` }
  }
}

/**
 * A process killed mid-turn leaves tool calls without results in the log, and
 * providers reject such a history. Closes them before the next turn starts.
 */
export async function answerUnansweredCalls(session: Session): Promise<void> {
  const messages = session.messages()
  const last = messages.findLastIndex((message) => message.role === 'assistant')
  const assistant = messages[last]
  if (assistant?.role !== 'assistant' || assistant.toolCalls === undefined) return
  const answered = new Set(
    messages
      .slice(last + 1)
      .flatMap((message) => (message.role === 'tool' ? [message.toolCallId] : [])),
  )
  for (const call of assistant.toolCalls) {
    if (answered.has(call.id)) continue
    await session.append({
      type: 'message',
      message: { role: 'tool', toolCallId: call.id, name: call.name, content: LOST, isError: true },
    })
  }
}

/**
 * What the provider last measured for this conversation, plus an estimate of
 * the messages logged since. A turn starts without a response of its own, and
 * the character estimate alone runs far below the real count for CJK text.
 * `undefined` when the measurement no longer describes the context: a
 * compaction followed it, or another model made it.
 */
function usageFromLog(session: Session, model: string): Usage | undefined {
  const events = session.events()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined || event.type === 'compaction') return undefined
    // The reply of an aborted request never entered the conversation: it measures nothing.
    if (event.type !== 'usage' || event.source !== undefined || event.aborted === true) continue
    if (event.model !== model) return undefined
    const later = events
      .slice(index + 1)
      .flatMap((each) => (each.type === 'message' ? [each.message] : []))
    return {
      inputTokens: event.usage.inputTokens + estimateTokens(later),
      outputTokens: event.usage.outputTokens,
    }
  }
  return undefined
}

/** Keeps the log well-formed when anything around a tool call throws. */
function toolCrash(call: ToolCall): (error: unknown) => ToolResult {
  return (error) => failure(`Tool "${call.name}" failed: ${errorMessage(error)}`)
}

function failure(content: string): ToolResult {
  return { content, isError: true }
}

/**
 * What hooks say goes after the cap, so it is never cut and the model sees
 * exactly the `feedback` the log records for each run.
 */
function withHookFeedback(result: ToolResult): ToolResult {
  const feedback = (result.hooks ?? []).flatMap((run) =>
    run.feedback !== undefined && run.feedback !== '' ? [run.feedback] : [],
  )
  if (feedback.length === 0) return result
  return { ...result, content: [result.content, ...feedback].join('\n\n') }
}

function capResult(result: ToolResult, maxChars: number): ToolResult {
  if (result.content.length <= maxChars) return result
  const omitted = result.content.length - maxChars
  const head = result.content.slice(0, Math.floor(maxChars * 0.7))
  const tail = result.content.slice(result.content.length - Math.floor(maxChars * 0.3))
  return {
    ...result,
    content: `${head}\n\n[... ${omitted} characters truncated ...]\n\n${tail}`,
  }
}
