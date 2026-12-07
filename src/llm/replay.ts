/**
 * Provider state that must be sent back with a tool call but has no place in
 * the kernel message types (thinking signatures), kept per tool-call id for
 * the life of the process. Oldest entries go first once it is full.
 */
export class ReplayStore<T> {
  #entries = new Map<string, T>()
  #limit: number

  constructor(limit = 2_000) {
    this.#limit = limit
  }

  get(id: string): T | undefined {
    return this.#entries.get(id)
  }

  set(id: string, value: T): void {
    this.#entries.delete(id)
    this.#entries.set(id, value)
    while (this.#entries.size > this.#limit) {
      const oldest = this.#entries.keys().next()
      if (oldest.done) break
      this.#entries.delete(oldest.value)
    }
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
