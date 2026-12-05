import { randomUUID } from 'node:crypto'
import type { ProviderConfig } from '../core/config.ts'
import type {
  AssistantMessage,
  ChatDelta,
  ChatRequest,
  ChatResponse,
  FinishReason,
  Message,
  ToolCall,
  Usage,
} from '../core/types.ts'

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function toWireMessage(message: Message): Json {
  switch (message.role) {
    case 'system':
    case 'user':
      return { role: message.role, content: message.content }
    case 'tool':
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content }
    case 'assistant': {
      const wire: Json = { role: 'assistant', content: message.content }
      // DeepSeek rejects tool-calling requests (HTTP 400) unless the reasoning of
      // every earlier assistant turn is passed back; without tools it ignores it.
      const hasCalls = message.toolCalls !== undefined && message.toolCalls.length > 0
      // A turn with neither text nor tool calls keeps its reasoning to itself:
      // some gateways answer HTTP 400 to an assistant message that has nothing else.
      if (message.reasoning && (hasCalls || message.content !== '')) {
        wire.reasoning_content = message.reasoning
      }
      if (message.toolCalls && hasCalls) {
        wire.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            // The loop runs an empty argument string as `{}`; APIs want JSON here.
            arguments: call.arguments.trim() === '' ? '{}' : call.arguments,
          },
        }))
      }
      return wire
    }
  }
}

export function buildRequestBody(config: ProviderConfig, request: ChatRequest): Json {
  const body: Json = {
    model: config.model,
    messages: request.messages.map(toWireMessage),
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: request.maxOutputTokens ?? config.maxOutputTokens,
  }
  if (config.temperature !== undefined) body.temperature = config.temperature
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
  }
  return body
}

function normaliseFinishReason(raw: string | undefined, hasToolCalls: boolean): FinishReason {
  switch (raw) {
    case 'length':
    case 'max_tokens':
      return 'length'
    case 'content_filter':
      return 'content_filter'
    default:
      // Some servers report `stop` alongside tool calls, or `tool_calls` with none.
      return hasToolCalls ? 'tool_calls' : 'stop'
  }
}

function parseUsage(raw: unknown): Usage | undefined {
  if (!isObject(raw)) return undefined
  const inputTokens = asCount(raw.prompt_tokens)
  const outputTokens = asCount(raw.completion_tokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const details = isObject(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
  const cached = asCount(details.cached_tokens) ?? asCount(raw.prompt_cache_hit_tokens)
  return {
    inputTokens,
    outputTokens,
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
  }
}

interface PartialToolCall {
  id: string
  name: string
  arguments: string
}

/** Error object a server sent inside the event stream instead of a chunk. */
export interface StreamErrorPayload {
  message: string
  code: string
}

/** Folds streamed chat-completion chunks into one `ChatResponse`. */
export class ResponseAssembler {
  #content = ''
  #reasoning = ''
  #calls = new Map<number, PartialToolCall>()
  #lastIndex = -1
  #finishReason: string | undefined
  #usage: Usage | undefined

  /** True once the server reported why generation ended. */
  get finished(): boolean {
    return this.#finishReason !== undefined
  }

  /** True when no choice carried any content, tool call or finish reason. */
  get empty(): boolean {
    return (
      this.#finishReason === undefined &&
      this.#content === '' &&
      this.#reasoning === '' &&
      this.#calls.size === 0
    )
  }

  get rawFinishReason(): string | undefined {
    return this.#finishReason
  }

  /** Applies one decoded chunk and returns the deltas it carries. */
  push(chunk: unknown): { deltas: ChatDelta[]; error?: StreamErrorPayload } {
    const deltas: ChatDelta[] = []
    if (!isObject(chunk)) return { deltas }
    if (chunk.error !== undefined && chunk.error !== null) {
      const error = isObject(chunk.error) ? chunk.error : { message: chunk.error }
      return {
        deltas,
        error: {
          message: asString(error.message) || 'The provider reported an error mid-stream.',
          code: asString(error.code) || asString(error.type),
        },
      }
    }
    const usage = parseUsage(chunk.usage)
    if (usage !== undefined) this.#usage = usage

    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
    if (!isObject(choice)) return { deltas }
    const finish = asString(choice.finish_reason)
    if (finish !== '') this.#finishReason = finish

    const delta = isObject(choice.delta) ? choice.delta : undefined
    if (delta === undefined) return { deltas }

    const reasoning = asString(delta.reasoning_content) || asString(delta.reasoning)
    if (reasoning !== '') {
      this.#reasoning += reasoning
      deltas.push({ type: 'reasoning', text: reasoning })
    }
    const text = asString(delta.content)
    if (text !== '') {
      this.#content += text
      deltas.push({ type: 'text', text })
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const fragment of delta.tool_calls) this.#toolCallFragment(fragment)
    }
    return { deltas }
  }

  #toolCallFragment(fragment: unknown): void {
    if (!isObject(fragment)) return
    const id = asString(fragment.id)
    const fn = isObject(fragment.function) ? fragment.function : {}
    let index = asCount(fragment.index)
    if (index === undefined) {
      // Servers that omit `index` send either whole calls or continuations of the last one.
      const last = this.#calls.get(this.#lastIndex)
      const startsNew = last === undefined || (id !== '' && last.id !== '' && last.id !== id)
      index = startsNew ? this.#lastIndex + 1 : this.#lastIndex
    }
    let call = this.#calls.get(index)
    if (call === undefined) {
      call = { id: '', name: '', arguments: '' }
      this.#calls.set(index, call)
    }
    this.#lastIndex = Math.max(this.#lastIndex, index)
    if (id !== '' && call.id === '') call.id = id
    call.name += asString(fn.name)
    call.arguments += asString(fn.arguments)
  }

  /** What the request has used so far: the provider's figure when one arrived, else an estimate. */
  usageSoFar(request: ChatRequest): { usage: Usage; estimated: boolean } {
    if (this.#usage !== undefined) return { usage: this.#usage, estimated: false }
    return { usage: estimateUsage(request, this.finish(request).message), estimated: true }
  }

  finish(request: ChatRequest): ChatResponse {
    const toolCalls: ToolCall[] = [...this.#calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, call]) => ({
        id: call.id !== '' ? call.id : `call_${randomUUID().replaceAll('-', '')}`,
        name: call.name,
        arguments: call.arguments,
      }))
    const message: AssistantMessage = {
      role: 'assistant',
      content: this.#content,
      ...(this.#reasoning !== '' ? { reasoning: this.#reasoning } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    }
    return {
      message,
      usage: this.#usage ?? estimateUsage(request, message),
      finishReason: normaliseFinishReason(this.#finishReason, toolCalls.length > 0),
    }
  }
}

const CHARS_PER_TOKEN = 4
const MESSAGE_OVERHEAD_TOKENS = 4
/** Han, kana, hangul, CJK punctuation and full-width forms: about one token each, not a quarter. */
const CJK =
  /[\u1100-\u11FF\u2E80-\u9FFF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFE10-\uFE1F\uFE30-\uFE4F\uFF00-\uFFEF\u{1AFF0}-\u{1B16F}\u{20000}-\u{3FFFF}]/gu

/** Rough token count of `texts` taken together: one per CJK character, one per four other characters. */
function estimateTextTokens(...texts: string[]): number {
  let cjk = 0
  let other = 0
  for (const text of texts) {
    let units = 0
    for (const [char] of text.matchAll(CJK)) {
      cjk += 1
      units += char.length
    }
    other += text.length - units
  }
  return cjk + Math.ceil(other / CHARS_PER_TOKEN)
}

function estimateMessageTokens(message: Message): number {
  const calls = message.role === 'assistant' ? (message.toolCalls ?? []) : []
  return (
    estimateTextTokens(message.content, ...calls.flatMap((call) => [call.name, call.arguments])) +
    MESSAGE_OVERHEAD_TOKENS
  )
}

function estimateUsage(request: ChatRequest, message: AssistantMessage): Usage {
  const tools = request.tools && request.tools.length > 0 ? JSON.stringify(request.tools) : ''
  let inputTokens = estimateTextTokens(tools)
  for (const each of request.messages) inputTokens += estimateMessageTokens(each)
  return {
    inputTokens,
    outputTokens: estimateMessageTokens(message) + estimateTextTokens(message.reasoning ?? ''),
  }
}
