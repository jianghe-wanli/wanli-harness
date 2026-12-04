import type { Usage } from './types.ts'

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

/** A model request stopped by its abort signal, with what it had used by then when that is known. */
export class RequestAbortedError extends HarnessError {
  /** Absent when nothing of the response had arrived. */
  readonly usage: Usage | undefined
  /** True when `usage` was counted from the text instead of reported by the provider. */
  readonly estimated: boolean

  constructor(
    message = 'The model request was aborted.',
    details: { usage?: Usage; estimated?: boolean } = {},
    options?: ErrorOptions,
  ) {
    super('aborted', message, options)
    this.name = 'RequestAbortedError'
    this.usage = details.usage
    this.estimated = details.estimated ?? false
  }
}

/** The reason of an abort signal when a limit of the run, not the person, stopped it. */
export class RunLimitError extends HarnessError {
  /** `message` completes "Stopped because …", e.g. "the --max-cost limit was reached". */
  constructor(message: string) {
    super('run_limit', message)
    this.name = 'RunLimitError'
  }
}

/** Who stopped the run, to start what a tool call cut short by `signal` tells the model. */
export function stoppedBy(signal: AbortSignal): string {
  return signal.reason instanceof RunLimitError
    ? `Stopped because ${signal.reason.message}`
    : 'Interrupted by the user'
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
