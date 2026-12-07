import type { AssistantMessage } from '../core/types.ts'

/**
 * The provider state logged with a message, parsed, when this provider wrote
 * it. The log is read back from disk: anything unreadable counts as absent.
 */
export function readProviderData(message: AssistantMessage, provider: string): unknown {
  const stored = message.providerData
  if (stored?.provider !== provider || typeof stored.data !== 'string') return undefined
  try {
    return JSON.parse(stored.data)
  } catch {
    return undefined
  }
}

/** `off`, an effort level, or nothing: the `provider.thinking` setting in the form the APIs take. */
export function thinkingLevel(value: string | undefined): string | undefined {
  const level = value?.trim().toLowerCase()
  return level === undefined || level === '' ? undefined : level
}

/** The arguments object an API wants; text that is not a JSON object becomes an empty one. */
export function argumentsObject(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // The loop already answered this call with an error result.
  }
  return {}
}
