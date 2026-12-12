import { expect, test } from 'vitest'
import { pricingForm, readPricingForm, type PricingForm } from './pricing.ts'

const PRICES = {
  currency: 'CNY',
  inputPerMillion: 2,
  cachedInputPerMillion: 0.2,
  outputPerMillion: 3,
  models: { big: { inputPerMillion: 4, cachedInputPerMillion: 0, outputPerMillion: 16 } },
}

const form = (patch: Partial<PricingForm> = {}): PricingForm => ({
  ...pricingForm(PRICES),
  ...patch,
})
const price = {
  inputPerMillion: '1',
  cachedInputPerMillion: '',
  outputPerMillion: '2',
  cacheWriteInputPerMillion: '',
}

test('a price list survives the form unchanged; a price of 0 shows as an empty field', () => {
  expect(form().models[0]).toMatchObject({ name: 'big', cachedInputPerMillion: '' })
  expect(readPricingForm(form())).toEqual({ pricing: PRICES })
})

test('empty fields are 0 and a form without models has no models', () => {
  const read = readPricingForm({
    currency: ' USD ',
    defaults: {
      inputPerMillion: ' 0.28 ',
      cachedInputPerMillion: '',
      outputPerMillion: '',
      cacheWriteInputPerMillion: '',
    },
    models: [],
  })
  expect(read).toEqual({
    pricing: {
      currency: 'USD',
      inputPerMillion: 0.28,
      cachedInputPerMillion: 0,
      outputPerMillion: 0,
    },
  })
})

test('an empty cache-write price is unknown and a typed 0 is free; both survive the form', () => {
  const prices = {
    ...PRICES,
    cacheWriteInputPerMillion: 2.5,
    models: {
      free: {
        inputPerMillion: 1,
        cachedInputPerMillion: 0,
        outputPerMillion: 1,
        cacheWriteInputPerMillion: 0,
      },
      plain: { inputPerMillion: 1, cachedInputPerMillion: 0, outputPerMillion: 1 },
    },
  }
  const shown = pricingForm(prices)
  expect(shown.defaults.cacheWriteInputPerMillion).toBe('2.5')
  expect(shown.models.map((row) => row.cacheWriteInputPerMillion)).toEqual(['0', ''])
  expect(readPricingForm(shown)).toEqual({ pricing: prices })
  const bad = readPricingForm(form({ defaults: { ...price, cacheWriteInputPerMillion: '-1' } }))
  expect('problem' in bad && bad.problem).toMatch(/默认单价的写入缓存的输入/)
})

test.each([
  ['a negative price', { defaults: { ...price, inputPerMillion: '-1' } }, /默认单价的输入/],
  ['text for a price', { defaults: { ...price, outputPerMillion: 'two' } }, /默认单价的输出/],
  ['an exponent', { defaults: { ...price, inputPerMillion: '1e3' } }, /数字/],
  ['a price out of range', { defaults: { ...price, inputPerMillion: '10000000' } }, /不能超过/],
  ['a long currency', { currency: 'x'.repeat(13) }, /货币最长/],
  ['a model without a name', { models: [{ name: '', ...price }] }, /模型名不能为空/],
  [
    'a model twice',
    {
      models: [
        { name: 'm', ...price },
        { name: ' m', ...price },
      ],
    },
    /出现了两次/,
  ],
  [
    'a bad model price',
    { models: [{ name: 'm', ...price, cachedInputPerMillion: '0x1' }] },
    /模型 m 的缓存命中的输入/,
  ],
])('says what to correct for %s', (_name, patch, message) => {
  const read = readPricingForm(form(patch))
  expect('problem' in read && read.problem).toMatch(message)
})

test.each([
  'inputPerMillion',
  'cachedInputPerMillion',
  'outputPerMillion',
  'cacheWriteInputPerMillion',
] as const)('a negative %s cannot be saved, for every model or for one; 0 can', (key) => {
  for (const patch of [
    { defaults: { ...price, [key]: '-0.5' } },
    { models: [{ name: 'm', ...price, [key]: '-0.5' }] },
  ]) {
    const read = readPricingForm(form(patch))
    expect('problem' in read && read.problem).toMatch(/单价要写成数字/)
  }
  expect('pricing' in readPricingForm(form({ defaults: { ...price, [key]: '0' } }))).toBe(true)
})

test('a model named __proto__ is an entry like any other', () => {
  const read = readPricingForm(form({ models: [{ name: '__proto__', ...price }] }))
  expect('pricing' in read && Object.keys(read.pricing.models ?? {})).toEqual(['__proto__'])
})
