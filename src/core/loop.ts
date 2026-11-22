import type { LimitsConfig } from './config.ts'
import { ContextOverflowError, errorMessage } from './errors.ts'
import { addUsage, emptyUsage } from './tokens.ts'
import type { ToolRegistry } from './tool.ts'
import type {
  AgentEvent,
  Approver,
  ChatResponse,
  Compactor,
  ContextLoader,
  LLMProvider,
  PermissionEngine,
  PermissionRequest,
  Session,
  ToolCall,
  ToolContext,
  ToolResult,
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
}

export interface RunOptions {
  signal?: AbortSignal
  onEvent?: (event: AgentEvent) => void
}

const INTERRUPTED = 'Interrupted by the user before this tool call completed.'

/**
 * Runs one user turn: append the input, then alternate model requests and
 * tool calls until the model stops calling tools or a limit is hit.
 *
 * Invariants: every message sent to the model comes from `session.messages()`,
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
  const toolContext: ToolContext = { cwd: session.meta.cwd, sessionId: session.meta.id, signal }

  let usage = emptyUsage()
  let lastUsage: Usage | undefined
  let steps = 0
  let text = ''

  const finish = (reason: TurnEndReason): TurnResult => {
    emit({ type: 'turn_end', reason })
    return { reason, text, steps, usage }
  }

  const compact = async (): Promise<boolean> => {
    const event = await deps.compactor.compact({ session, llm: deps.llm, signal })
    if (event === undefined) return false
    lastUsage = undefined
    emit({ type: 'compaction', event })
    return true
  }

  const requestModel = (): Promise<ChatResponse> =>
    deps.llm.chat({ messages: session.messages(), tools: deps.tools.specs(), signal }, (delta) =>
      emit(
        delta.type === 'text'
          ? { type: 'text_delta', text: delta.text }
          : { type: 'reasoning_delta', text: delta.text },
      ),
    )

  await session.append({ type: 'message', message: { role: 'user', content: input } })

  while (steps < deps.limits.maxSteps) {
    if (signal.aborted) return finish('aborted')

    const messages = session.messages()
    const contextWindow = deps.llm.contextWindow
    if (deps.compactor.shouldCompact({ messages, lastUsage, contextWindow })) await compact()

    let response: ChatResponse
    try {
      steps += 1
      try {
        response = await requestModel()
      } catch (error) {
        if (!(error instanceof ContextOverflowError) || signal.aborted) throw error
        if (!(await compact())) throw error
        response = await requestModel()
      }
    } catch (error) {
      if (signal.aborted) return finish('aborted')
      throw error
    }

    lastUsage = response.usage
    usage = addUsage(usage, response.usage)
    text = response.message.content
    await session.append({ type: 'message', message: response.message })
    await session.append({ type: 'usage', usage: response.usage, model: deps.llm.model })
    emit({ type: 'assistant_message', message: response.message, usage: response.usage })

    const calls = response.message.toolCalls ?? []
    if (calls.length === 0) {
      return finish(response.finishReason === 'length' ? 'length' : 'done')
    }

    for (const call of calls) {
      emit({ type: 'tool_start', call })
      const startedAt = Date.now()
      const result = signal.aborted
        ? { content: INTERRUPTED, isError: true }
        : capResult(await runToolCall(call).catch(toolCrash(call)), deps.limits.maxToolResultChars)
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
      emit({ type: 'tool_end', call, result, durationMs: Date.now() - startedAt })
    }

    if (signal.aborted) return finish('aborted')
    const budget = deps.limits.maxTurnTokens
    if (budget > 0 && usage.inputTokens + usage.outputTokens >= budget) {
      return finish('token_budget')
    }
  }
  return finish('max_steps')

  async function runToolCall(call: ToolCall): Promise<ToolResult> {
    const tool = deps.tools.get(call.name)
    if (tool === undefined) {
      const known = deps.tools
        .specs()
        .map((spec) => spec.name)
        .join(', ')
      return failure(`Unknown tool "${call.name}". Available tools: ${known}.`)
    }

    let args: unknown
    let requests: PermissionRequest[]
    try {
      const decoded: unknown = call.arguments.trim() === '' ? {} : JSON.parse(call.arguments)
      args = tool.parse(decoded)
      requests = tool.permissions(args, toolContext)
    } catch (error) {
      return failure(`Invalid arguments for "${call.name}": ${errorMessage(error)}`)
    }

    for (const request of requests) {
      const denial = await authorize(request)
      if (denial !== undefined) return failure(denial)
    }

    let result: ToolResult
    try {
      result = await tool.execute(args, toolContext)
    } catch (error) {
      if (signal.aborted) return failure(INTERRUPTED)
      return failure(`Tool "${call.name}" failed: ${errorMessage(error)}`)
    }

    const notes: string[] = []
    for (const request of requests) {
      if (request.kind === 'exec') continue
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

  /** Returns a denial message, or `undefined` when the request may proceed. */
  async function authorize(request: PermissionRequest): Promise<string | undefined> {
    const verdict = deps.permissions.evaluate(request)
    if (verdict.decision === 'allow') return undefined

    if (verdict.decision === 'deny') {
      await session.append({ type: 'permission', request, verdict })
      emit({ type: 'permission', request, verdict })
      return `Permission denied: ${verdict.reason}`
    }

    let answer
    try {
      answer = await deps.approver.ask(request, verdict, signal)
    } catch (error) {
      if (signal.aborted) return INTERRUPTED
      throw error
    }
    if (answer.remember !== undefined) {
      await deps.permissions.remember(request, answer.decision, answer.remember)
    }
    await session.append({ type: 'permission', request, verdict, answer })
    emit({ type: 'permission', request, verdict, answer })
    if (answer.decision === 'allow') return undefined
    const feedback = answer.feedback ? ` User feedback: ${answer.feedback}` : ''
    return `Permission denied by the user.${feedback}`
  }
}

/** Keeps the log well-formed when anything around a tool call throws. */
function toolCrash(call: ToolCall): (error: unknown) => ToolResult {
  return (error) => failure(`Tool "${call.name}" failed: ${errorMessage(error)}`)
}

function failure(content: string): ToolResult {
  return { content, isError: true }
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
