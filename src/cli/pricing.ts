import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { isMap, parse as parseYaml, parseDocument } from 'yaml'
import { DEFAULT_CONFIG, resolvePaths } from '../core/config.ts'
import type { ModelPrice, PricingConfig } from '../core/config.ts'
import { HarnessError } from '../core/errors.ts'
import { leadsToNetwork } from '../core/paths.ts'
import { UsageError } from './args.ts'
import type { Env } from './style.ts'

export const PRICING_HELP = `Usage: wanli pricing <command>

The prices the cost display and --max-cost use, kept in the pricing section of
the user config (~/.wanli/config.yaml). A project config cannot set them.

Commands:
  show [--json]  Print the prices of the user config.
  set --json     Read prices as JSON on stdin and replace the pricing section
                 with them; the rest of the file is kept. Prints the result.

JSON: {"currency":"USD","inputPerMillion":1,"cachedInputPerMillion":0.1,
"outputPerMillion":2,"cacheWriteInputPerMillion":1.25,"models":{"<model>":
{"inputPerMillion":3,"cachedInputPerMillion":0.3,"outputPerMillion":6,
"cacheWriteInputPerMillion":3.75}}}
A request is priced with the entry of its model, else with the top-level prices.
cacheWriteInputPerMillion (tokens written to the prompt cache, reported by the
Anthropic API) is optional: left out, the price is unknown, such tokens count
at the input price and the cost is shown as approximate (~).
`

export const MAX_PRICE = 1_000_000
export const MAX_PRICED_MODELS = 200
export const MAX_MODEL_NAME_CHARS = 200
export const MAX_CURRENCY_CHARS = 12
const MAX_INPUT_BYTES = 256 * 1024
const PRICE_KEYS = [
  'inputPerMillion',
  'cachedInputPerMillion',
  'outputPerMillion',
  'cacheWriteInputPerMillion',
] as const

export interface PricingIO {
  stdin: NodeJS.ReadableStream
  stdout: NodeJS.WritableStream
  env: Env
  cwd: string
}

function invalid(message: string): HarnessError {
  return new HarnessError('config_invalid', message)
}

function mapping(raw: unknown, where: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw invalid(`${where} must be a mapping`)
  }
  return raw as Record<string, unknown>
}

function hasControl(text: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text)
}

function prices(raw: Record<string, unknown>, where: string): ModelPrice {
  const price: ModelPrice = { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 }
  for (const key of PRICE_KEYS) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_PRICE) {
      throw invalid(`${where}.${key} must be a number from 0 to ${MAX_PRICE}`)
    }
    price[key] = value
  }
  return price
}

/**
 * A price list from outside (a file, stdin), checked field by field; missing prices are 0,
 * except the cache-write price, which stays absent: unknown.
 */
export function checkPricing(raw: unknown, where = 'pricing', legacy = false): PricingConfig {
  const root = mapping(raw, where)
  for (const key of Object.keys(root)) {
    if (
      key !== 'currency' &&
      key !== 'models' &&
      !(PRICE_KEYS as readonly string[]).includes(key)
    ) {
      throw invalid(`${where}: unknown key ${JSON.stringify(key.slice(0, 40))}`)
    }
  }
  let currency = root.currency ?? DEFAULT_CONFIG.pricing.currency
  // What a hand-written file may hold is what loadConfig accepts: any string. It is read as the
  // label it is shown as, so the file can still be opened and corrected.
  if (legacy && typeof currency === 'string') {
    currency = currency
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
      .trim()
      .slice(0, MAX_CURRENCY_CHARS)
      .trim()
  }
  if (
    typeof currency !== 'string' ||
    currency !== currency.trim() ||
    currency.length > MAX_CURRENCY_CHARS ||
    hasControl(currency)
  ) {
    throw invalid(
      `${where}.currency must be at most ${MAX_CURRENCY_CHARS} characters, e.g. USD or CNY`,
    )
  }
  const pricing: PricingConfig = { ...prices(root, where), currency }
  if (root.models === undefined || root.models === null) return pricing

  const entries = Object.entries(mapping(root.models, `${where}.models`))
  if (entries.length > MAX_PRICED_MODELS) {
    throw invalid(`${where}.models holds more than ${MAX_PRICED_MODELS} models`)
  }
  const models = new Map<string, ModelPrice>()
  for (const [name, entryRaw] of entries) {
    if (
      name === '' ||
      name !== name.trim() ||
      name.length > MAX_MODEL_NAME_CHARS ||
      hasControl(name)
    ) {
      throw invalid(
        `${where}.models: a model name must be 1 to ${MAX_MODEL_NAME_CHARS} characters without line breaks`,
      )
    }
    const entryWhere = `${where}.models.${JSON.stringify(name)}`
    const entry = mapping(entryRaw, entryWhere)
    for (const key of Object.keys(entry)) {
      if (!(PRICE_KEYS as readonly string[]).includes(key)) {
        throw invalid(`${entryWhere}: unknown key ${JSON.stringify(key.slice(0, 40))}`)
      }
    }
    models.set(name, prices(entry, entryWhere))
  }
  // Not an object literal: a model named `__proto__` must stay an entry.
  if (models.size > 0) pricing.models = Object.fromEntries(models)
  return pricing
}

function refuseNetwork(file: string): void {
  if (leadsToNetwork(file)) {
    throw invalid(
      `${file}: a link in this path leads to a network (UNC) path, which wanli does not follow. Replace the link with the file itself.`,
    )
  }
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw invalid(`${file}: cannot be read (${(error as Error).message})`)
  }
}

/** The pricing section of the user config file alone: no project file, no overrides. */
export function readUserPricing(file: string): PricingConfig {
  refuseNetwork(file)
  const text = readText(file)
  if (text === undefined) return { ...DEFAULT_CONFIG.pricing }
  let raw: unknown
  try {
    raw = parseYaml(text)
  } catch {
    // Without the parser's message: it quotes the source, and this file may hold a key.
    throw invalid(`${file}: cannot parse YAML`)
  }
  if (raw === null || raw === undefined) return { ...DEFAULT_CONFIG.pricing }
  const section = mapping(raw, file).pricing
  if (section === undefined || section === null) return { ...DEFAULT_CONFIG.pricing }
  return checkPricing(section, `${file}: pricing`, true)
}

/**
 * Replaces the pricing section of the user config file and leaves the rest of
 * it, comments included, as it is. A file that does not parse is refused, not
 * overwritten.
 */
export function writeUserPricing(file: string, input: PricingConfig): PricingConfig {
  const pricing = checkPricing(input)
  refuseNetwork(file)
  // A config.yaml that is a link (dotfiles) stays one: its target is rewritten.
  let target = file
  try {
    target = realpathSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw invalid(`${file}: cannot be resolved (${(error as Error).message})`)
    }
    if (isDanglingLink(file)) throw invalid(`${file}: is a link to a file that does not exist`)
  }
  const text = readText(target)
  const doc = parseDocument(text ?? '')
  if (doc.errors.length > 0) {
    // Not the parser's message: it quotes the source, and this file may hold a key.
    const { code, linePos } = doc.errors[0]!
    const at = linePos === undefined ? '' : ` at line ${linePos[0].line}`
    throw invalid(`${file}: cannot parse YAML (${code}${at}). Nothing was changed.`)
  }
  if (doc.contents !== null && !isMap(doc.contents))
    throw invalid(`${file} must be a mapping. Nothing was changed.`)
  doc.set('pricing', doc.createNode(pricing))
  const next = doc.toString()

  const written = checkPricing((parseYaml(next) as { pricing: unknown }).pricing)
  if (JSON.stringify(written) !== JSON.stringify(pricing)) {
    throw new HarnessError('internal', `${file}: the prices did not survive being written as YAML`)
  }

  let mode = 0o600
  if (text !== undefined) mode = statSync(target).mode & 0o777
  else mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const temp = `${target}.${process.pid}.tmp`
  try {
    writeFileSync(temp, next, { mode, flag: 'wx' })
    chmodSync(temp, mode)
    renameSync(temp, target)
  } catch (error) {
    rmSync(temp, { force: true })
    throw invalid(`${file}: cannot be written (${(error as Error).message})`)
  }
  return pricing
}

/** True for a link with nothing behind it. */
function isDanglingLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink()
  } catch {
    return false
  }
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of stream) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    bytes += buffer.length
    if (bytes > MAX_INPUT_BYTES) throw new UsageError('pricing set: the input is too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function row(label: string, price: ModelPrice): string {
  const write = price.cacheWriteInputPerMillion
  return `  ${label}  in ${price.inputPerMillion}, cached in ${price.cachedInputPerMillion}, out ${price.outputPerMillion}, cache write ${write ?? 'unknown'}`
}

/** `wanli pricing ...`: shows or replaces the prices in the user config. */
export async function runPricing(argv: readonly string[], io: PricingIO): Promise<number> {
  const [command, ...rest] = argv
  const flags = new Set(rest)
  const only = (...allowed: string[]): void => {
    const unknown = rest.find((flag) => !allowed.includes(flag))
    if (unknown !== undefined) throw new UsageError(`pricing ${command}: unknown "${unknown}"`)
  }
  const out = (text: string): void => {
    io.stdout.write(`${text}\n`)
  }

  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      io.stdout.write(PRICING_HELP)
      return 0
    case 'show': {
      only('--json')
      const file = resolvePaths({ cwd: io.cwd, env: io.env }).userConfigFile
      const pricing = readUserPricing(file)
      if (flags.has('--json')) {
        out(JSON.stringify({ file, pricing }))
        return 0
      }
      out(`file      ${file}`)
      out(`currency  ${pricing.currency}`)
      out('per million tokens:')
      out(row('(default)', pricing))
      for (const [name, price] of Object.entries(pricing.models ?? {})) out(row(name, price))
      return 0
    }
    case 'set': {
      only('--json')
      if (!flags.has('--json')) {
        throw new UsageError('pricing set needs --json and the prices as JSON on stdin')
      }
      let raw: unknown
      try {
        raw = JSON.parse(await readAll(io.stdin))
      } catch (error) {
        if (error instanceof UsageError) throw error
        throw new UsageError('pricing set: the input is not JSON')
      }
      const file = resolvePaths({ cwd: io.cwd, env: io.env }).userConfigFile
      out(JSON.stringify({ file, pricing: writeUserPricing(file, checkPricing(raw)) }))
      return 0
    }
    default:
      throw new UsageError(`pricing: unknown command "${command}"`)
  }
}
