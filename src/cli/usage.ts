import type { PricingConfig } from '../core/config.ts'
import { addUsage, cacheWritePriceMissing, costOf, emptyUsage } from '../core/tokens.ts'
import type { Session, SessionEvent, Usage } from '../core/types.ts'
import { oneLine } from './style.ts'

export type UsageEvent = Extract<SessionEvent, { type: 'usage' }>

export function usageEvents(session: Session, afterSeq = 0): UsageEvent[] {
  return session
    .events()
    .filter((event): event is UsageEvent => event.type === 'usage' && event.seq > afterSeq)
}

/** `seq` of the newest event, to measure what a turn adds to the log. */
export function lastSeq(session: Session): number {
  return session.events().at(-1)?.seq ?? 0
}

/**
 * The usage event that measures how full the context is: the latest request of
 * the main conversation. Summary and subagent requests have a `source` and say
 * nothing about this session's context.
 */
export function contextUsage(events: readonly UsageEvent[]): UsageEvent | undefined {
  return events.findLast((event) => event.source === undefined)
}

export interface UsageSummary {
  /** Every model request: main conversation, subagents and compaction. */
  total: Usage
  subagent: Usage
  compaction: Usage
  /** Undefined when no price is configured. */
  cost: number | undefined
  /** Models other than `model` that produced part of the usage and have no prices of their own. */
  otherModels: string[]
  /** True when tokens written to the cache have no price and count at the input price: `cost` is a lower bound. */
  cacheWriteUnpriced: boolean
}

export function formatUsage(usage: Usage): string {
  const parts: string[] = []
  const cached = usage.cachedInputTokens ?? 0
  const written = usage.cacheWriteInputTokens ?? 0
  if (cached > 0) parts.push(`${cached} cached`)
  if (written > 0) parts.push(`${written} cache write`)
  return `${usage.inputTokens} in${parts.length > 0 ? ` (${parts.join(', ')})` : ''}, ${usage.outputTokens} out`
}

function tokens(usage: Usage): number {
  return usage.inputTokens + usage.outputTokens
}

export function summarizeUsage(
  events: readonly UsageEvent[],
  pricing: PricingConfig,
  model: string,
): UsageSummary {
  let total = emptyUsage()
  let subagent = emptyUsage()
  let compaction = emptyUsage()
  let cost: number | undefined
  const otherModels = new Set<string>()
  let cacheWriteUnpriced = false
  for (const event of events) {
    total = addUsage(total, event.usage)
    if (event.source === 'subagent') subagent = addUsage(subagent, event.usage)
    if (event.source === 'compaction') compaction = addUsage(compaction, event.usage)
    // Without an entry of its own a model is priced with the default list, which may not fit it.
    if (event.model !== model && !Object.hasOwn(pricing.models ?? {}, event.model)) {
      otherModels.add(event.model)
    }
    // Priced per request: the cached share is capped by each request's own input.
    const price = costOf(event.usage, pricing, event.model)
    if (price !== undefined) {
      cost = (cost ?? 0) + price
      if (cacheWritePriceMissing(event.usage, pricing, event.model)) cacheWriteUnpriced = true
    }
  }
  // Nothing used yet: a zero in the currency when the model has a price. Requests that have no
  // price stay without one; the current model's list is not theirs.
  if (events.length === 0) cost = costOf(total, pricing, model)
  return { total, subagent, compaction, cost, otherModels: [...otherModels], cacheWriteUnpriced }
}

export function formatCost(cost: number, pricing: PricingConfig): string | undefined {
  if (!Number.isFinite(cost) || cost < 0) return undefined
  const amount = cost >= 1 ? cost.toFixed(2) : cost.toFixed(4)
  const currency = oneLine(pricing.currency, 12)
  return currency === '' ? amount : `${amount} ${currency}`
}

/** ` (incl. subagents 4 in, 1 out; compaction 2 in, 1 out)`, or nothing when the main agent made every request. */
export function usageDetail(summary: UsageSummary): string {
  const parts: string[] = []
  if (tokens(summary.subagent) > 0) parts.push(`subagents ${formatUsage(summary.subagent)}`)
  if (tokens(summary.compaction) > 0) parts.push(`compaction ${formatUsage(summary.compaction)}`)
  return parts.length > 0 ? ` (incl. ${parts.join('; ')})` : ''
}

/** `12 in, 3 out (incl. subagents 4 in, 1 out) · cost 0.0010 USD`. */
export function usageText(summary: UsageSummary, pricing: PricingConfig): string {
  let text = `${formatUsage(summary.total)}${usageDetail(summary)}`
  const cost = summary.cost === undefined ? undefined : formatCost(summary.cost, pricing)
  if (cost !== undefined) {
    // A model without prices of its own is priced with the default list; cache writes without a
    // price count at the input price.
    const rough = summary.otherModels.length > 0 || summary.cacheWriteUnpriced
    text += ` · cost ${rough ? '~' : ''}${cost}`
  }
  return text
}
