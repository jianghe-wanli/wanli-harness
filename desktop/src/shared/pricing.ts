import type { ModelPrice, PricingConfig } from '../../../src/core/config.ts'

/**
 * The rules prices are held to on both sides of the IPC boundary. They are
 * those of the kernel's `wanli pricing set`, which checks again.
 */
export const MAX_PRICE = 1_000_000
export const MAX_PRICED_MODELS = 200
export const MAX_MODEL_NAME_CHARS = 200
export const MAX_CURRENCY_CHARS = 12
export const PRICE_KEYS = [
  'inputPerMillion',
  'cachedInputPerMillion',
  'outputPerMillion',
  'cacheWriteInputPerMillion',
] as const
/** The one price that may be left out: absent is unknown, which is not the same as 0. */
export const OPTIONAL_PRICE_KEY = 'cacheWriteInputPerMillion'

/** A message fit for display about prices that break a rule. */
export class PricingProblem extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PricingProblem'
  }
}

function hasControl(text: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text)
}

function mapping(raw: unknown, what: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new PricingProblem(`${what}的格式不对。`)
  }
  return raw as Record<string, unknown>
}

function prices(raw: Record<string, unknown>, what: string, extra: readonly string[]): ModelPrice {
  for (const key of Object.keys(raw)) {
    if (!(PRICE_KEYS as readonly string[]).includes(key) && !extra.includes(key)) {
      throw new PricingProblem(`${what}里有不认识的字段。`)
    }
  }
  const price: ModelPrice = { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 }
  for (const key of PRICE_KEYS) {
    if (key === OPTIONAL_PRICE_KEY && raw[key] === undefined) continue
    const value = raw[key] ?? 0
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_PRICE) {
      throw new PricingProblem(`${what}的单价必须是 0 到 ${MAX_PRICE} 之间的数字。`)
    }
    price[key] = value
  }
  return price
}

/** Why `name` cannot be a model with its own prices; `undefined` when it can. */
export function modelNameProblem(name: string): string | undefined {
  if (name === '' || name !== name.trim()) return '模型名不能为空，前后也不能有空格。'
  if (name.length > MAX_MODEL_NAME_CHARS) return `模型名最长 ${MAX_MODEL_NAME_CHARS} 个字符。`
  if (hasControl(name)) return '模型名里不能有控制字符。'
  return undefined
}

/** Why `currency` cannot be the label of amounts; `undefined` when it can. Empty: amounts carry no label. */
export function currencyProblem(currency: string): string | undefined {
  if (currency !== currency.trim()) return '货币前后不能有空格。'
  if (currency.length > MAX_CURRENCY_CHARS) return `货币最长 ${MAX_CURRENCY_CHARS} 个字符。`
  if (hasControl(currency)) return '货币里不能有控制字符。'
  return undefined
}

/** A fresh price list holding only checked fields, or throws a `PricingProblem`. */
export function checkPricing(raw: unknown): PricingConfig {
  const root = mapping(raw, '单价')
  const currency = root.currency
  if (typeof currency !== 'string') throw new PricingProblem('货币的格式不对。')
  const problem = currencyProblem(currency)
  if (problem !== undefined) throw new PricingProblem(problem)
  const pricing: PricingConfig = { ...prices(root, '默认单价', ['currency', 'models']), currency }
  if (root.models === undefined) return pricing

  const entries = Object.entries(mapping(root.models, '按模型的单价'))
  if (entries.length > MAX_PRICED_MODELS) {
    throw new PricingProblem(`最多给 ${MAX_PRICED_MODELS} 个模型单独定价。`)
  }
  const models = new Map<string, ModelPrice>()
  for (const [name, entry] of entries) {
    const nameProblem = modelNameProblem(name)
    if (nameProblem !== undefined) throw new PricingProblem(nameProblem)
    models.set(name, prices(mapping(entry, `模型 ${name} `), `模型 ${name} `, []))
  }
  // Not an object literal: a model named `__proto__` must stay an entry.
  if (models.size > 0) pricing.models = Object.fromEntries(models)
  return pricing
}
