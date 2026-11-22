import { McpError } from './errors.ts'

const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/** Shorter literal values are too common as plain words to blank out everywhere. */
const MIN_LITERAL_SECRET = 8
const MIN_REFERENCED_SECRET = 3

export interface ExpandedValues {
  values: Record<string, string>
  /** Strings that must never show up in an error, a status or a tool result. */
  secrets: string[]
}

/**
 * Replaces `${NAME}` in every value from `env`. Throws when a variable is
 * not set; the message names the variable, never a value.
 */
export function expandValues(
  map: Record<string, string>,
  env: Record<string, string | undefined>,
  what: 'env' | 'header',
  /** Leaves a reference to an unset variable as it is instead of throwing. */
  lenient = false,
): ExpandedValues {
  const values: Record<string, string> = {}
  const secrets: string[] = []
  for (const [key, raw] of Object.entries(map)) {
    const value = raw.replace(REFERENCE, (_, name: string) => {
      const found = env[name]
      if (found === undefined) {
        if (lenient) return `\${${name}}`
        throw new McpError(
          'mcp_config',
          `${what} "${key}" refers to the environment variable ${name}, which is not set`,
        )
      }
      if (found.length >= MIN_REFERENCED_SECRET) secrets.push(found)
      return found
    })
    values[key] = value
    // A header such as "Bearer <token>" also gives its token away on its own.
    const parts = what === 'header' ? [value, ...value.split(/\s+/)] : [value]
    for (const part of parts) {
      if (part.length >= MIN_LITERAL_SECRET) secrets.push(part)
    }
  }
  return { values, secrets }
}

export type Redactor = (text: string) => string

/** Blanks out every occurrence of a secret, longest first so a part never unmasks the whole. */
export function createRedactor(secrets: readonly string[]): Redactor {
  const ordered = [...new Set(secrets)].sort((a, b) => b.length - a.length)
  return (text) => {
    let out = text
    for (const secret of ordered) out = out.replaceAll(secret, '[redacted]')
    return out
  }
}

/** The parts of a server address that may be a key: the whole of it and the values in its query. */
export function urlSecrets(address: string): string[] {
  const secrets = [address]
  try {
    const url = new URL(address)
    if (url.search !== '') secrets.push(url.search.slice(1), url.href)
    if (url.password !== '') secrets.push(url.password, decodeURIComponent(url.password))
    for (const value of url.searchParams.values()) {
      if (value.length >= MIN_REFERENCED_SECRET) secrets.push(value, encodeURIComponent(value))
    }
  } catch {
    // Not an address; the whole text is still kept out of messages.
  }
  return secrets.filter((secret) => secret !== '')
}
