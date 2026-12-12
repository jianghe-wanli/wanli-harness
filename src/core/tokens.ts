import type { ModelPrice, PricingConfig } from './config.ts'
import type { Message, Usage } from './types.ts'

const CHARS_PER_TOKEN = 4
const MESSAGE_OVERHEAD_TOKENS = 4

/** Rough, provider-independent estimate. Use real `Usage` when available. */
export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

export function estimateMessageTokens(message: Message): number {
  let chars = message.content.length
  if (message.role === 'assistant') {
    for (const call of message.toolCalls ?? []) chars += call.name.length + call.arguments.length
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + MESSAGE_OVERHEAD_TOKENS
}

export function estimateTokens(messages: readonly Message[]): number {
  let total = 0
  for (const message of messages) total += estimateMessageTokens(message)
  return total
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }
}

export function addUsage(a: Usage, b: Usage): Usage {
  const written = (a.cacheWriteInputTokens ?? 0) + (b.cacheWriteInputTokens ?? 0)
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedInputTokens: (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0),
    ...(written > 0 ? { cacheWriteInputTokens: written } : {}),
  }
}

/** The prices that apply to `model`: its entry in `pricing.models`, else the default list. */
export function priceOf(pricing: PricingConfig, model?: string): ModelPrice {
  const models = pricing.models
  if (model !== undefined && models !== undefined && Object.hasOwn(models, model)) {
    return models[model]!
  }
  return pricing
}

/**
 * Price of `usage` in the currency of `pricing`, or `undefined` when no price
 * is configured. Cached input tokens are billed at their own rate, and so are
 * tokens written to the cache when that price is known; when it is not they
 * count at the input price, a lower bound (see `cacheWritePriceMissing`).
 * `model` is the model that made the requests; without it the default list is used.
 */
export function costOf(usage: Usage, pricing: PricingConfig, model?: string): number | undefined {
  const { inputPerMillion, cachedInputPerMillion, outputPerMillion, cacheWriteInputPerMillion } =
    priceOf(pricing, model)
  if (
    inputPerMillion === 0 &&
    cachedInputPerMillion === 0 &&
    outputPerMillion === 0 &&
    (cacheWriteInputPerMillion ?? 0) === 0
  ) {
    return undefined
  }
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens)
  const written = Math.min(usage.cacheWriteInputTokens ?? 0, usage.inputTokens - cached)
  return (
    ((usage.inputTokens - cached - written) * inputPerMillion +
      cached * cachedInputPerMillion +
      written * (cacheWriteInputPerMillion ?? inputPerMillion) +
      usage.outputTokens * outputPerMillion) /
    1_000_000
  )
}

/**
 * True when `usage` has tokens written to the cache and the prices of `model`
 * do not say what they cost: `costOf` is then a lower bound, not the amount.
 */
export function cacheWritePriceMissing(
  usage: Usage,
  pricing: PricingConfig,
  model?: string,
): boolean {
  return (
    (usage.cacheWriteInputTokens ?? 0) > 0 &&
    priceOf(pricing, model).cacheWriteInputPerMillion === undefined
  )
}
