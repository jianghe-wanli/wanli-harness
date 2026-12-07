import { randomUUID } from 'node:crypto'
import type { ProviderConfig } from '../core/config.ts'
import { ProviderError } from '../core/errors.ts'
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
import { RetryableProviderError } from './failures.ts'
import { argumentsObject, readProviderData, thinkingLevel } from './mapping.ts'
import type { Dialect, StreamAssembler, StreamErrorPayload } from './transport.ts'
import { asCount, asString, estimateUsage, isObject, type Json } from './wire.ts'

const PROVIDER_ID = 'gemini'

/** The thought signatures logged with a message, by tool-call id. */
function storedSignatures(message: AssistantMessage): Map<string, string> {
  const stored = readProviderData(message, PROVIDER_ID)
  const signatures = isObject(stored) && isObject(stored.signatures) ? stored.signatures : {}
  return new Map(
    Object.entries(signatures).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '',
    ),
  )
}

/** What the API documents for a function call whose real signature is not available. */
const PLACEHOLDER_SIGNATURE = 'skip_thought_signature_validator'

/** Gemini 3 and later refuse a function call of the running turn that has no signature. */
function validatesSignatures(model: string): boolean {
  return !/(?:^|\/)gemini-[12](?:[.-]|$)/.test(model)
}

interface Content {
  role: 'user' | 'model'
  parts: Json[]
}

function toContents(
  messages: Message[],
  placeholder: boolean,
): { system: Json[]; contents: Content[] } {
  const system: Json[] = []
  const contents: Content[] = []
  const add = (role: Content['role'], parts: Json[]): void => {
    if (parts.length === 0) return
    const last = contents.at(-1)
    if (last !== undefined && last.role === role) last.parts.push(...parts)
    else contents.push({ role, parts: [...parts] })
  }
  const text = (value: string): Json[] => (value === '' ? [] : [{ text: value }])

  for (const message of messages) {
    switch (message.role) {
      case 'system':
        if (contents.length === 0) system.push(...text(message.content))
        else add('user', text(message.content))
        break
      case 'user':
        add('user', text(message.content))
        break
      case 'tool':
        add('user', [
          {
            functionResponse: {
              id: message.toolCallId,
              name: message.name,
              response: message.isError ? { error: message.content } : { output: message.content },
            },
          },
        ])
        break
      case 'assistant': {
        const signatures = storedSignatures(message)
        const calls = (message.toolCalls ?? []).map((call, index): Json => {
          const signature =
            signatures.get(call.id) ??
            (index === 0 && placeholder ? PLACEHOLDER_SIGNATURE : undefined)
          return {
            functionCall: { id: call.id, name: call.name, args: argumentsObject(call.arguments) },
            ...(signature !== undefined ? { thoughtSignature: signature } : {}),
          }
        })
        add('model', [...text(message.content), ...calls])
        break
      }
    }
  }
  return { system, contents }
}

export function buildGeminiBody(config: ProviderConfig, request: ChatRequest): Json {
  const { system, contents } = toContents(request.messages, validatesSignatures(config.model))
  const body: Json = { contents }
  if (system.length > 0) body.systemInstruction = { parts: system }
  if (request.tools && request.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parametersJsonSchema: tool.parameters,
        })),
      },
    ]
  }
  const generation: Json = { maxOutputTokens: request.maxOutputTokens ?? config.maxOutputTokens }
  if (config.temperature !== undefined) generation.temperature = config.temperature

  const level = thinkingLevel(config.thinking)
  const budget = config.thinkingBudgetTokens
  if (level === 'off') {
    // Only models that take a budget can stop thinking; the others just keep it to themselves.
    if (budget === 0) generation.thinkingConfig = { thinkingBudget: 0 }
  } else {
    const thinking: Json = { includeThoughts: true }
    // The API takes a level or a budget, not both.
    if (level !== undefined) thinking.thinkingLevel = level
    else if (budget !== undefined) thinking.thinkingBudget = budget
    generation.thinkingConfig = thinking
  }
  body.generationConfig = generation
  return body
}

const FILTERED = new Set([
  'SAFETY',
  'RECITATION',
  'LANGUAGE',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'ESCALATION',
  'PUP_LIMITED_DISABLED',
])

/** The model produced something unusable; another sample usually works. */
const INVALID_OUTPUT = new Set([
  'MALFORMED_FUNCTION_CALL',
  'MALFORMED_RESPONSE',
  'UNEXPECTED_TOOL_CALL',
])

function finishReason(raw: string | undefined, hasToolCalls: boolean): FinishReason {
  if (raw === 'MAX_TOKENS' || raw === 'CONTINUATION') return 'length'
  if (raw !== undefined && FILTERED.has(raw)) return 'content_filter'
  return hasToolCalls ? 'tool_calls' : 'stop'
}

/** Folds the chunks of a `streamGenerateContent` stream into one `ChatResponse`. */
export class GeminiAssembler implements StreamAssembler {
  #request: ChatRequest
  #content = ''
  #reasoning = ''
  #calls: Array<ToolCall & { signature: string }> = []
  #finishReason: string | undefined
  #blockReason: string | undefined
  #usage: Usage | undefined

  constructor(request: ChatRequest) {
    this.#request = request
  }

  get finished(): boolean {
    return this.#finishReason !== undefined || this.#blockReason !== undefined
  }

  get empty(): boolean {
    return (
      !this.finished && this.#content === '' && this.#reasoning === '' && this.#calls.length === 0
    )
  }

  push(chunk: unknown): { deltas: ChatDelta[]; error?: StreamErrorPayload } {
    const deltas: ChatDelta[] = []
    if (!isObject(chunk)) return { deltas }
    if (isObject(chunk.error)) {
      return {
        deltas,
        error: {
          message: asString(chunk.error.message) || 'The provider reported an error mid-stream.',
          code: asString(chunk.error.status),
        },
      }
    }
    this.#readUsage(chunk.usageMetadata)
    if (isObject(chunk.promptFeedback)) {
      const reason = asString(chunk.promptFeedback.blockReason)
      if (reason !== '') this.#blockReason = reason
    }
    const candidate = Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined
    if (!isObject(candidate)) return { deltas }
    const parts = isObject(candidate.content) ? candidate.content.parts : undefined
    for (const part of Array.isArray(parts) ? parts : []) this.#part(part, deltas)
    const finish = asString(candidate.finishReason)
    if (finish !== '' && finish !== 'FINISH_REASON_UNSPECIFIED') this.#finishReason = finish
    return { deltas }
  }

  #part(part: unknown, deltas: ChatDelta[]): void {
    if (!isObject(part)) return
    const text = asString(part.text)
    if (text !== '') {
      if (part.thought === true) {
        this.#reasoning += text
        deltas.push({ type: 'reasoning', text })
      } else {
        this.#content += text
        deltas.push({ type: 'text', text })
      }
    }
    if (isObject(part.functionCall)) {
      const call = part.functionCall
      this.#calls.push({
        id: asString(call.id) || `call_${randomUUID().replaceAll('-', '')}`,
        name: asString(call.name),
        arguments: JSON.stringify(isObject(call.args) ? call.args : {}),
        signature: asString(part.thoughtSignature),
      })
    }
  }

  #readUsage(raw: unknown): void {
    if (!isObject(raw)) return
    const prompt = asCount(raw.promptTokenCount)
    if (prompt === undefined) return
    const cached = asCount(raw.cachedContentTokenCount)
    this.#usage = {
      inputTokens: prompt + (asCount(raw.toolUsePromptTokenCount) ?? 0),
      // Thinking is billed as output but counted apart from the candidates.
      outputTokens:
        (asCount(raw.candidatesTokenCount) ?? 0) + (asCount(raw.thoughtsTokenCount) ?? 0),
      ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    }
  }

  #message(): AssistantMessage {
    const toolCalls = this.#calls.map(({ id, name, arguments: args }) => ({
      id,
      name,
      arguments: args,
    }))
    return {
      role: 'assistant',
      content: this.#content,
      ...(this.#reasoning !== '' ? { reasoning: this.#reasoning } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    }
  }

  usageSoFar(): { usage: Usage; estimated: boolean } {
    if (this.#usage !== undefined) return { usage: this.#usage, estimated: false }
    return { usage: estimateUsage(this.#request, this.#message()), estimated: true }
  }

  finish(): ChatResponse {
    const reason = this.#finishReason
    if (reason === undefined && this.#blockReason !== undefined) {
      throw new ProviderError(
        `The provider blocked the prompt (${this.#blockReason}) and returned no response.`,
      )
    }
    if (reason !== undefined && INVALID_OUTPUT.has(reason)) {
      throw new RetryableProviderError(`The model produced an invalid response (${reason}).`)
    }
    if (reason === 'MISSING_THOUGHT_SIGNATURE') {
      throw new ProviderError(
        'The provider refused the conversation history: a thought signature is missing.',
      )
    }
    const message = this.#message()
    const signatures = Object.fromEntries(
      this.#calls.filter((call) => call.signature !== '').map((call) => [call.id, call.signature]),
    )
    if (Object.keys(signatures).length > 0) {
      message.providerData = { provider: PROVIDER_ID, data: JSON.stringify({ signatures }) }
    }
    return {
      message,
      usage: this.#usage ?? estimateUsage(this.#request, message),
      finishReason: finishReason(reason, this.#calls.length > 0),
    }
  }
}

function streamUrl(baseUrl: string, model: string): string {
  const queryAt = baseUrl.search(/[?#]/)
  const path = (queryAt === -1 ? baseUrl : baseUrl.slice(0, queryAt)).replace(/\/+$/, '')
  const rest = queryAt === -1 ? '' : baseUrl.slice(queryAt)
  const query = rest.startsWith('?') ? `?alt=sse&${rest.slice(1)}` : `?alt=sse${rest}`
  const name = encodeURIComponent(model.replace(/^models\//, ''))
  return `${path}/models/${name}:streamGenerateContent${query}`
}

/** Gemini API (`generateContent`). See docs/architecture.md#llm. */
export function geminiDialect(config: ProviderConfig): Dialect {
  return {
    id: PROVIDER_ID,
    url: streamUrl(config.baseUrl, config.model),
    headers: (apiKey) => ({ 'x-goog-api-key': apiKey }),
    body: (request) => buildGeminiBody(config, request),
    assembler: (request) => new GeminiAssembler(request),
  }
}
