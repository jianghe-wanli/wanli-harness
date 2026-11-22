/** Base class for expected, coded failures. */
export class HarnessError extends Error {
  readonly code: string

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'HarnessError'
    this.code = code
  }
}

/** The request does not fit the model's context window. */
export class ContextOverflowError extends HarnessError {
  constructor(message = 'The request exceeds the model context window.', options?: ErrorOptions) {
    super('context_overflow', message, options)
    this.name = 'ContextOverflowError'
  }
}

/** A model provider request failed after retries. */
export class ProviderError extends HarnessError {
  readonly status: number | undefined
  readonly retryable: boolean

  constructor(
    message: string,
    details: { status?: number; retryable?: boolean } = {},
    options?: ErrorOptions,
  ) {
    super('provider_error', message, options)
    this.name = 'ProviderError'
    this.status = details.status
    this.retryable = details.retryable ?? false
  }
}

/** The model supplied arguments a tool cannot accept. */
export class ToolInputError extends HarnessError {
  constructor(message: string) {
    super('tool_input', message)
    this.name = 'ToolInputError'
  }
}

/** A module contract has no implementation yet. */
export class NotImplementedError extends HarnessError {
  constructor(what: string) {
    super('not_implemented', `${what} is not implemented yet.`)
    this.name = 'NotImplementedError'
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
