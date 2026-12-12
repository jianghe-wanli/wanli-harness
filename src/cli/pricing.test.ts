import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../core/config.ts'
import { main } from './index.ts'

function setup(userConfig?: string) {
  const root = mkdtempSync(join(tmpdir(), 'wanli-pricing-cli-'))
  const home = join(root, 'home')
  const cwd = join(root, 'project')
  mkdirSync(home)
  mkdirSync(join(cwd, '.wanli'), { recursive: true })
  const file = join(home, 'config.yaml')
  if (userConfig !== undefined) writeFileSync(file, userConfig)
  const env = { WANLI_HOME: home }
  const call = async (argv: string[], input = '') => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const stdin = new PassThrough()
    stdin.end(input)
    const code = await main(['pricing', ...argv], { stdin, stdout, stderr, env, cwd })
    return { code, out: String(stdout.read() ?? ''), err: String(stderr.read() ?? '') }
  }
  const set = (pricing: unknown) => call(['set', '--json'], JSON.stringify(pricing))
  return { call, set, file, home, cwd, env, root }
}

const PRICES = {
  currency: 'CNY',
  inputPerMillion: 2,
  cachedInputPerMillion: 0.2,
  outputPerMillion: 3,
  models: {
    'deepseek-reasoner': { inputPerMillion: 4, cachedInputPerMillion: 0.4, outputPerMillion: 16 },
  },
}

describe('wanli pricing', () => {
  it('shows the defaults when the user has no config file', async () => {
    const { call, file } = setup()
    const { code, out } = await call(['show', '--json'])
    expect(code).toBe(0)
    expect(JSON.parse(out)).toEqual({
      file,
      pricing: {
        inputPerMillion: 0,
        cachedInputPerMillion: 0,
        outputPerMillion: 0,
        currency: 'USD',
      },
    })
  })

  it('creates the user config with the prices, readable only by the user', async () => {
    const { set, call, file, cwd, env } = setup()
    const saved = await set(PRICES)
    expect(saved.code).toBe(0)
    expect(JSON.parse(saved.out).pricing).toEqual(PRICES)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)

    expect(JSON.parse((await call(['show', '--json'])).out).pricing).toEqual(PRICES)
    expect(loadConfig({ cwd, env }).config.pricing).toEqual(PRICES)

    const text = (await call(['show'])).out
    expect(text).toMatch(/currency {2}CNY/)
    expect(text).toMatch(/deepseek-reasoner {2}in 4, cached in 0.4, out 16/)
  })

  it('keeps a cache-write price as written: left out is unknown, 0 is free', async () => {
    const { set, call, cwd, env } = setup()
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
    expect((await set(prices)).code).toBe(0)
    expect(loadConfig({ cwd, env }).config.pricing).toEqual(prices)
    expect(JSON.parse((await call(['show', '--json'])).out).pricing).toEqual(prices)

    const text = (await call(['show'])).out
    expect(text).toMatch(/free {2}in 1, cached in 0, out 1, cache write 0\n/)
    expect(text).toMatch(/plain {2}in 1, cached in 0, out 1, cache write unknown/)
    expect((await set({ ...PRICES, cacheWriteInputPerMillion: -1 })).code).toBe(1)
  })

  it('replaces only the pricing section and keeps the rest of the file', async () => {
    const before = [
      '# my settings',
      'provider:',
      '  model: deepseek-chat # the cheap one',
      'pricing:',
      '  inputPerMillion: 9',
      '  models:',
      '    old-model: { outputPerMillion: 1 }',
      'limits:',
      '  maxSteps: 12',
      '',
    ].join('\n')
    const { set, file, home, cwd, env } = setup(before)
    expect((await set({ currency: 'USD', inputPerMillion: 1, outputPerMillion: 2 })).code).toBe(0)

    const after = readFileSync(file, 'utf8')
    expect(after).toContain('# my settings')
    expect(after).toContain('model: deepseek-chat # the cheap one')
    expect(after).not.toContain('old-model')
    const { config } = loadConfig({ cwd, env })
    expect(config.limits.maxSteps).toBe(12)
    expect(config.pricing).toEqual({
      currency: 'USD',
      inputPerMillion: 1,
      cachedInputPerMillion: 0,
      outputPerMillion: 2,
    })
    expect(readdirSync(home)).toEqual(['config.yaml'])
  })

  it.skipIf(process.platform === 'win32')(
    'writes through a linked config file and keeps its mode',
    async () => {
      const { set, file, root } = setup()
      const real = join(root, 'dotfiles.yaml')
      writeFileSync(real, 'limits: { maxSteps: 3 }\n', { mode: 0o640 })
      symlinkSync(real, file)
      expect((await set(PRICES)).code).toBe(0)
      expect(readFileSync(real, 'utf8')).toContain('CNY')
      expect(statSync(real).mode & 0o777).toBe(0o640)
      expect(readFileSync(file, 'utf8')).toContain('maxSteps: 3')
    },
  )

  it('refuses a config file it cannot parse and leaves it alone', async () => {
    // The line that does not parse holds a key: no error may quote it.
    const broken = 'provider:\n  apiKey: "sk-secret-value\n  baseUrl: [unclosed\n'
    const { set, call, file } = setup(broken)
    const { code, err } = await set(PRICES)
    expect(code).toBe(1)
    expect(err).toMatch(/cannot parse YAML/)
    expect(err).not.toContain('sk-secret-value')
    expect(readFileSync(file, 'utf8')).toBe(broken)
    const shown = await call(['show', '--json'])
    expect(shown.code).toBe(1)
    expect(shown.err).toMatch(/cannot parse YAML/)
    expect(shown.err).not.toContain('sk-secret-value')
  })

  it('shows prices whose currency label only the config loader accepts, so they can be corrected', async () => {
    const { call, set } = setup('pricing:\n  inputPerMillion: 2\n  currency: ""\n')
    const shown = await call(['show', '--json'])
    expect(shown.code).toBe(0)
    const { pricing } = JSON.parse(shown.out) as { pricing: { currency: string } }
    expect(pricing).toMatchObject({ inputPerMillion: 2, currency: '' })
    expect((await set(pricing)).code).toBe(0)

    const long = setup(`pricing:\n  currency: "  ${'x'.repeat(20)}\\n"\n`)
    const read = JSON.parse((await long.call(['show', '--json'])).out) as {
      pricing: { currency: string }
    }
    expect(read.pricing.currency).toBe('x'.repeat(12))
  })

  it.each([
    ['a negative price', { inputPerMillion: -1 }, /inputPerMillion must be a number from 0/],
    ['a price that is not a number', { outputPerMillion: '3' }, /outputPerMillion must be/],
    ['a price out of range', { inputPerMillion: 1e9 }, /inputPerMillion must be/],
    ['an unknown field', { perRequest: 1 }, /unknown key "perRequest"/],
    ['a long currency', { currency: 'x'.repeat(13) }, /currency must be/],
    ['a currency with a line break', { currency: 'US\nD' }, /currency must be/],
    ['an empty model name', { models: { '': {} } }, /model name/],
    ['a model name with a line break', { models: { 'a\nb': {} } }, /model name/],
    ['an unknown field of a model', { models: { m: { currency: 'EUR' } } }, /unknown key/],
    ['a negative model price', { models: { m: { outputPerMillion: -2 } } }, /outputPerMillion/],
    ['models that are a list', { models: [] }, /models must be a mapping/],
    [
      'too many models',
      { models: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`m${i}`, {}])) },
      /more than 200 models/,
    ],
  ])('refuses %s and writes nothing', async (_name, pricing, message) => {
    const { set, home } = setup()
    const { code, err } = await set(pricing)
    expect(code).toBe(1)
    expect(err).toMatch(message)
    expect(readdirSync(home)).toEqual([])
  })

  it.each([
    'inputPerMillion',
    'cachedInputPerMillion',
    'outputPerMillion',
    'cacheWriteInputPerMillion',
  ])('refuses a negative %s, for every model or for one, and writes nothing', async (key) => {
    const { set, home } = setup()
    for (const pricing of [{ [key]: -0.5 }, { models: { m: { [key]: -0.5 } } }]) {
      const { code, err } = await set(pricing)
      expect(code).toBe(1)
      expect(err).toContain(`${key} must be a number from 0 to`)
    }
    expect(readdirSync(home)).toEqual([])
    expect((await set({ [key]: 0, models: { m: { [key]: 0 } } })).code).toBe(0)
  })

  it('keeps a model named __proto__ as an entry', async () => {
    const { call, cwd, env } = setup()
    const input = '{"models":{"__proto__":{"inputPerMillion":5}}}'
    expect((await call(['set', '--json'], input)).code).toBe(0)
    const { models } = loadConfig({ cwd, env }).config.pricing
    expect(Object.keys(models ?? {})).toEqual(['__proto__'])
    expect(({} as { inputPerMillion?: number }).inputPerMillion).toBeUndefined()
  })

  it('reports usage errors', async () => {
    const { call, home } = setup()
    expect((await call(['set'])).code).toBe(2)
    expect((await call(['set', '--json'], 'not json')).code).toBe(2)
    expect((await call(['show', '--yaml'])).code).toBe(2)
    expect((await call(['drop'])).code).toBe(2)
    expect((await call([])).out).toMatch(/Usage: wanli pricing/)
    expect(readdirSync(home)).toEqual([])
  })

  it('never reads or writes the project config', async () => {
    const { set, call, cwd } = setup()
    const project = join(cwd, '.wanli', 'config.yaml')
    writeFileSync(project, 'pricing: { inputPerMillion: 7 }\n')
    expect(JSON.parse((await call(['show', '--json'])).out).pricing.inputPerMillion).toBe(0)
    await set(PRICES)
    expect(readFileSync(project, 'utf8')).toBe('pricing: { inputPerMillion: 7 }\n')
  })
})
