import type { ServerInfo } from '../../../../../src/core/protocol.ts'
import {
  checkPricing,
  currencyProblem,
  MAX_PRICE,
  MAX_PRICED_MODELS,
  modelNameProblem,
  OPTIONAL_PRICE_KEY,
  PRICE_KEYS,
  PricingProblem,
} from '../../../shared/pricing.ts'

type Pricing = ServerInfo['pricing']
type PriceKey = (typeof PRICE_KEYS)[number]
type Prices = Omit<Pricing, 'currency' | 'models'>

/** One row of the price form as typed; an empty field is 0, and unknown for the cache-write price. */
export type PriceFields = Record<PriceKey, string>

export interface PricingForm {
  currency: string
  defaults: PriceFields
  models: ({ name: string } & PriceFields)[]
}

export const PRICE_LABEL: Record<PriceKey, string> = {
  inputPerMillion: '输入',
  cachedInputPerMillion: '缓存命中的输入',
  outputPerMillion: '输出',
  cacheWriteInputPerMillion: '写入缓存的输入',
}

/** What an empty field stands for. */
export function pricePlaceholder(key: PriceKey): string {
  return key === OPTIONAL_PRICE_KEY ? '未知' : '0'
}

function fields(price: Prices): PriceFields {
  const text = (value: number): string => (value === 0 ? '' : String(value))
  return {
    inputPerMillion: text(price.inputPerMillion),
    cachedInputPerMillion: text(price.cachedInputPerMillion),
    outputPerMillion: text(price.outputPerMillion),
    // A 0 here was typed: it says cache writes are free, which an empty field does not.
    cacheWriteInputPerMillion:
      price.cacheWriteInputPerMillion === undefined ? '' : String(price.cacheWriteInputPerMillion),
  }
}

export const EMPTY_PRICES: PriceFields = {
  inputPerMillion: '',
  cachedInputPerMillion: '',
  outputPerMillion: '',
  cacheWriteInputPerMillion: '',
}

export function pricingForm(pricing: Pricing): PricingForm {
  return {
    currency: pricing.currency,
    defaults: fields(pricing),
    models: Object.entries(pricing.models ?? {}).map(([name, price]) => ({
      name,
      ...fields(price),
    })),
  }
}

/** Why `text` is not a price; `undefined` when it is one. */
export function priceProblem(text: string): string | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  // Number() alone would take `0x10`, `1e3` and `Infinity`.
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return '单价要写成数字，例如 2 或 0.28。'
  if (Number(trimmed) > MAX_PRICE) return `单价不能超过 ${MAX_PRICE}。`
  return undefined
}

function numbers(row: PriceFields, what: string): Prices {
  const price: Prices = { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 }
  for (const key of PRICE_KEYS) {
    const problem = priceProblem(row[key])
    if (problem !== undefined) throw new PricingProblem(`${what}的${PRICE_LABEL[key]}：${problem}`)
    if (row[key].trim() === '' && key === OPTIONAL_PRICE_KEY) continue
    price[key] = row[key].trim() === '' ? 0 : Number(row[key].trim())
  }
  return price
}

/** The prices the form holds, or what has to be corrected before they can be saved. */
export function readPricingForm(form: PricingForm): { pricing: Pricing } | { problem: string } {
  try {
    const currency = form.currency.trim()
    const problem = currencyProblem(currency)
    if (problem !== undefined) throw new PricingProblem(problem)
    if (form.models.length > MAX_PRICED_MODELS) {
      throw new PricingProblem(`最多给 ${MAX_PRICED_MODELS} 个模型单独定价。`)
    }
    const models = new Map<string, Prices>()
    for (const row of form.models) {
      const name = row.name.trim()
      const nameProblem = modelNameProblem(name)
      if (nameProblem !== undefined) throw new PricingProblem(nameProblem)
      if (models.has(name)) throw new PricingProblem(`模型 ${name} 出现了两次。`)
      models.set(name, numbers(row, `模型 ${name} `))
    }
    return {
      pricing: checkPricing({
        ...numbers(form.defaults, '默认单价'),
        currency,
        ...(models.size > 0 ? { models: Object.fromEntries(models) } : {}),
      }),
    }
  } catch (error) {
    if (error instanceof PricingProblem) return { problem: error.message }
    throw error
  }
}
