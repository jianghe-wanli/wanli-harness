import type { ProviderConfig } from '../core/config.ts'
import { NotImplementedError } from '../core/errors.ts'
import type { LLMProvider } from '../core/types.ts'

export interface ProviderOptions {
  config: ProviderConfig
  /** Source of the API key; defaults to `process.env`. */
  env?: Record<string, string | undefined>
  /** Injectable for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch
}

/** OpenAI-compatible chat-completions provider. See docs/architecture.md#llm. */
export function createProvider(_options: ProviderOptions): LLMProvider {
  throw new NotImplementedError('createProvider')
}
