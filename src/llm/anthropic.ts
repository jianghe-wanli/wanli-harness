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
import { argumentsObject, readProviderData, thinkingLevel } from './mapping.ts'
import {
  endpointUrl,
  type Dialect,
  type StreamAssembler,
  type StreamErrorPayload,
} from './transport.ts'
import { asCount, asString, estimateUsage, isObject, type Json } from './wire.ts'

const API_VERSION = '2023-06-01'
/** The API rejects a smaller manual thinking budget. */
const MIN_THINKING_BUDGET = 1_024
const CACHEABLE = new Set(['text', 'tool_use', 'tool_result'])

const PROVIDER_ID = 'anthropic'

interface WireMessage {
  role: 'user' | 'assistant'
  content: Json[]
}

/** Ids from another provider's history may hold characters this API refuses. */
function wireId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_') || 'call'
}

function toolUse(call: ToolCall): Json {
  return {
    type: 'tool_use',
    id: wireId(call.id),
    name: call.name,
    input: argumentsObject(call.arguments),
  }
}

/** One logged block, rebuilt field by field so nothing else from the log reaches the request. */
function storedBlock(raw: unknown): Json | undefined {
  if (!isObject(raw)) return undefined
  switch (raw.type) {
    case 'thinking':
      return typeof raw.thinking === 'string' && typeof raw.signature === 'string'
        ? { type: 'thinking', thinking: raw.thinking, signature: raw.signature }
        : undefined
    case 'redacted_thinking':
      return typeof raw.data === 'string'
        ? { type: 'redacted_thinking', data: raw.data }
        : undefined
    case 'text':
      return typeof raw.text === 'string' ? { type: 'text', text: raw.text } : undefined
    case 'tool_use':
      return typeof raw.id === 'string' ? { type: 'tool_use', id: raw.id } : undefined
    default:
      return undefined
  }
}

/**
 * The turn as the model produced it, thinking blocks included, when the message
 * carries them and they still match its text and tool calls; otherwise undefined.
 */
function replayed(message: AssistantMessage, calls: ToolCall[]): Json[] | undefined {
  const stored = readProviderData(message, PROVIDER_ID)
  if (!Array.isArray(stored) || calls.length === 0) return undefined
  const blocks: Json[] = []
  for (const raw of stored) {
    const block = storedBlock(raw)
    if (block === undefined) return undefined
    blocks.push(block)
  }
  const text = blocks.filter((block) => block.type === 'text').map((block) => block.text)
  const ids = blocks.filter((block) => block.type === 'tool_use').map((block) => block.id)
  const same =
    text.join('') === message.content &&
    ids.length === calls.length &&
    calls.every((call, index) => call.id === ids[index])
  if (!same) return undefined
  const byId = new Map(calls.map((call) => [call.id, call]))
  return blocks.map((block) =>
    block.type === 'tool_use' ? toolUse(byId.get(asString(block.id)) as ToolCall) : block,
  )
}

function toWire(messages: Message[]): { system: Json[]; messages: WireMessage[] } {
  const system: Json[] = []
  const out: WireMessage[] = []
  const add = (role: WireMessage['role'], blocks: Json[]): void => {
    if (blocks.length === 0) return
    const last = out.at(-1)
    if (last !== undefined && last.role === role) last.content.push(...blocks)
    else out.push({ role, content: [...blocks] })
  }
  const text = (value: string): Json[] => (value === '' ? [] : [{ type: 'text', text: value }])

  for (const message of messages) {
    switch (message.role) {
      case 'system':
        // Only the head of the conversation is a system prompt to this API.
        if (out.length === 0) system.push(...text(message.content))
        else add('user', text(message.content))
        break
      case 'user':
        add('user', text(message.content))
        break
      case 'tool':
        add('user', [
          {
            type: 'tool_result',
            tool_use_id: wireId(message.toolCallId),
            content: message.content,
            ...(message.isError ? { is_error: true } : {}),
          },
        ])
        break
      case 'assistant': {
        const calls = message.toolCalls ?? []
        add(
          'assistant',
          replayed(message, calls) ?? [...text(message.content), ...calls.map(toolUse)],
        )
        break
      }
    }
  }
  return { system, messages: out }
}

/** Marks the end of a block list as a prompt-cache breakpoint. */
function withBreakpoint(blocks: Json[]): Json[] {
  const last = blocks.at(-1)
  if (last === undefined || !CACHEABLE.has(asString(last.type))) return blocks
  return [...blocks.slice(0, -1), { ...last, cache_control: { type: 'ephemeral' } }]
}

export function buildAnthropicBody(config: ProviderConfig, request: ChatRequest): Json {
  const maxTokens = request.maxOutputTokens ?? config.maxOutputTokens
  const { system, messages } = toWire(request.messages)
  const lastMessage = messages.at(-1)
  if (lastMessage !== undefined) lastMessage.content = withBreakpoint(lastMessage.content)

  const body: Json = { model: config.model, max_tokens: maxTokens, stream: true }
  if (system.length > 0) body.system = withBreakpoint(system)
  body.messages = messages
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
    }))
  }

  const level = thinkingLevel(config.thinking)
  const budget = Math.min(config.thinkingBudgetTokens ?? 0, maxTokens - 1)
  let thinks = false
  if (level === 'off') {
    body.thinking = { type: 'disabled' }
  } else if (config.thinkingBudgetTokens !== undefined && config.thinkingBudgetTokens > 0) {
    // A budget has to leave room for the answer; a request too small for one runs without thinking.
    if (budget >= MIN_THINKING_BUDGET) {
      body.thinking = { type: 'enabled', budget_tokens: budget }
      thinks = true
    }
  } else if (level !== undefined) {
    body.thinking = { type: 'adaptive', display: 'summarized' }
    thinks = true
  }
  if (level !== undefined && level !== 'off') body.output_config = { effort: level }
  // The API refuses a temperature next to thinking.
  if (config.temperature !== undefined && !thinks) body.temperature = config.temperature
  return body
}

function finishReason(raw: string | undefined, hasToolCalls: boolean): FinishReason {
  switch (raw) {
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length'
    case 'refusal':
      return 'content_filter'
    default:
      return hasToolCalls ? 'tool_calls' : 'stop'
  }
}

type Block =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: string; name: string; json: string }

/** Folds the events of a Messages API stream into one `ChatResponse`. */
export class AnthropicAssembler implements StreamAssembler {
  #request: ChatRequest
  #blocks = new Map<number, Block>()
  #reasoning = ''
  #started = false
  #stopReason: string | undefined
  #usage: Record<string, number> = {}

  constructor(request: ChatRequest) {
    this.#request = request
  }

  get finished(): boolean {
    return this.#stopReason !== undefined
  }

  get empty(): boolean {
    return !this.#started && this.#stopReason === undefined && this.#blocks.size === 0
  }

  push(event: unknown): { deltas: ChatDelta[]; error?: StreamErrorPayload; done?: boolean } {
    const deltas: ChatDelta[] = []
    if (!isObject(event)) return { deltas }
    switch (event.type) {
      case 'error': {
        const error = isObject(event.error) ? event.error : {}
        return {
          deltas,
          error: {
            message: asString(error.message) || 'The provider reported an error mid-stream.',
            code: asString(error.type),
          },
        }
      }
      case 'message_start':
        this.#started = true
        if (isObject(event.message)) this.#readUsage(event.message.usage)
        break
      case 'content_block_start':
        this.#start(asCount(event.index), event.content_block, deltas)
        break
      case 'content_block_delta':
        this.#delta(asCount(event.index), event.delta, deltas)
        break
      case 'message_delta':
        if (isObject(event.delta)) {
          const reason = asString(event.delta.stop_reason)
          if (reason !== '') this.#stopReason = reason
        }
        this.#readUsage(event.usage)
        break
      case 'message_stop':
        return { deltas, done: true }
    }
    return { deltas }
  }

  #readUsage(raw: unknown): void {
    if (!isObject(raw)) return
    for (const key of [
      'input_tokens',
      'output_tokens',
      'cache_creation_input_tokens',
      'cache_read_input_tokens',
    ]) {
      const count = asCount(raw[key])
      if (count !== undefined) this.#usage[key] = count
    }
  }

  #start(index: number | undefined, raw: unknown, deltas: ChatDelta[]): void {
    if (index === undefined || !isObject(raw)) return
    switch (raw.type) {
      case 'text':
        this.#blocks.set(index, { type: 'text', text: '' })
        this.#text(index, asString(raw.text), deltas)
        break
      case 'thinking':
        this.#blocks.set(index, {
          type: 'thinking',
          thinking: '',
          signature: asString(raw.signature),
        })
        this.#thinking(index, asString(raw.thinking), deltas)
        break
      case 'redacted_thinking':
        this.#blocks.set(index, { type: 'redacted_thinking', data: asString(raw.data) })
        break
      case 'tool_use': {
        const whole = isObject(raw.input) && Object.keys(raw.input).length > 0
        this.#blocks.set(index, {
          type: 'tool_use',
          id: asString(raw.id),
          name: asString(raw.name),
          json: whole ? JSON.stringify(raw.input) : '',
        })
        break
      }
    }
  }

  #delta(index: number | undefined, raw: unknown, deltas: ChatDelta[]): void {
    if (index === undefined || !isObject(raw)) return
    const block = this.#blocks.get(index)
    switch (raw.type) {
      case 'text_delta':
        this.#text(index, asString(raw.text), deltas)
        break
      case 'thinking_delta':
        this.#thinking(index, asString(raw.thinking), deltas)
        break
      case 'signature_delta':
        if (block?.type === 'thinking') block.signature += asString(raw.signature)
        break
      case 'input_json_delta':
        if (block?.type === 'tool_use') block.json += asString(raw.partial_json)
        break
    }
  }

  #text(index: number, text: string, deltas: ChatDelta[]): void {
    const block = this.#blocks.get(index)
    if (text === '' || block?.type !== 'text') return
    block.text += text
    deltas.push({ type: 'text', text })
  }

  #thinking(index: number, text: string, deltas: ChatDelta[]): void {
    const block = this.#blocks.get(index)
    if (text === '' || block?.type !== 'thinking') return
    // Thinking between tool calls arrives as separate blocks.
    const lead = block.thinking === '' && this.#reasoning !== '' ? '\n\n' : ''
    block.thinking += text
    this.#reasoning += lead + text
    deltas.push({ type: 'reasoning', text: lead + text })
  }

  #ordered(): Block[] {
    return [...this.#blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block)
  }

  #message(): { message: AssistantMessage; blocks: Block[] } {
    const blocks = this.#ordered()
    let content = ''
    const toolCalls: ToolCall[] = []
    for (const block of blocks) {
      if (block.type === 'text') content += block.text
      if (block.type === 'tool_use') {
        if (block.id === '') block.id = `toolu_${randomUUID().replaceAll('-', '')}`
        toolCalls.push({ id: block.id, name: block.name, arguments: block.json })
      }
    }
    return {
      blocks,
      message: {
        role: 'assistant',
        content,
        ...(this.#reasoning !== '' ? { reasoning: this.#reasoning } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      },
    }
  }

  #reported(): Usage | undefined {
    const usage = this.#usage
    if (usage.input_tokens === undefined) return undefined
    const cacheRead = usage.cache_read_input_tokens
    const cacheWrite = usage.cache_creation_input_tokens
    return {
      // The API counts cache reads and writes apart from `input_tokens`.
      inputTokens: usage.input_tokens + (cacheWrite ?? 0) + (cacheRead ?? 0),
      outputTokens: usage.output_tokens ?? 0,
      ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
      ...(cacheWrite !== undefined && cacheWrite > 0 ? { cacheWriteInputTokens: cacheWrite } : {}),
    }
  }

  usageSoFar(): { usage: Usage; estimated: boolean } {
    const usage = this.#reported()
    if (usage !== undefined) return { usage, estimated: false }
    return { usage: estimateUsage(this.#request, this.#message().message), estimated: true }
  }

  finish(): ChatResponse {
    const { message, blocks } = this.#message()
    const first = message.toolCalls?.[0]
    // The API wants the thinking of a tool-use turn back unchanged; a block without a signature cannot go back.
    const signed = blocks.filter((block) => block.type !== 'thinking' || block.signature !== '')
    if (first !== undefined && signed.some((block) => block.type.endsWith('thinking'))) {
      const stored = signed.map((block) =>
        block.type === 'tool_use' ? { type: 'tool_use', id: block.id } : block,
      )
      message.providerData = { provider: PROVIDER_ID, data: JSON.stringify(stored) }
    }
    return {
      message,
      usage: this.#reported() ?? estimateUsage(this.#request, message),
      finishReason: finishReason(this.#stopReason, first !== undefined),
    }
  }
}

/** Anthropic Messages API. See docs/architecture.md#llm. */
export function anthropicDialect(config: ProviderConfig): Dialect {
  const versioned = /\/v\d+\/*(?:[?#]|$)/.test(config.baseUrl)
  return {
    id: PROVIDER_ID,
    url: endpointUrl(config.baseUrl, versioned ? '/messages' : '/v1/messages'),
    headers: (apiKey) => ({ 'x-api-key': apiKey, 'anthropic-version': API_VERSION }),
    body: (request) => buildAnthropicBody(config, request),
    assembler: (request) => new AnthropicAssembler(request),
  }
}
