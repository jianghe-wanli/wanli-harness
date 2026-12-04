import type { ProviderConfig } from '../core/config.ts'
import { HarnessError, ProviderError, RequestAbortedError } from '../core/errors.ts'
import type { ChatDelta, ChatRequest, ChatResponse, LLMProvider } from '../core/types.ts'
import {
  RetryableProviderError,
  createRedactor,
  httpFailure,
  networkFailure,
  streamFailure,
  type FailureContext,
} from './failures.ts'
import { SseDecoder } from './sse.ts'
import { ResponseAssembler, buildRequestBody } from './wire.ts'

export interface ProviderOptions {
  config: ProviderConfig
  /** Source of the API key; defaults to `process.env`. */
  env?: Record<string, string | undefined>
  /** Injectable for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch
  /** Waits between retries; injectable for tests. Must reject when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Jitter source in [0, 1); injectable for tests. */
  random?: () => number
}

const BASE_DELAY_MS = 500
const MAX_DELAY_MS = 30_000
/** A server asking for a longer wait than this is treated as a failure, not slept through. */
const MAX_RETRY_AFTER_MS = 120_000
const MAX_ERROR_BODY_CHARS = 16_384

function aborted(signal: AbortSignal): HarnessError {
  return new HarnessError('aborted', 'The model request was aborted.', { cause: signal.reason })
}

/** Rejects as soon as `signal` aborts, even when `promise` ignores it. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Appends the route to the path, keeping any query string (e.g. `?api-version=`) intact. */
function endpointUrl(baseUrl: string): string {
  const queryAt = baseUrl.search(/[?#]/)
  const path = queryAt === -1 ? baseUrl : baseUrl.slice(0, queryAt)
  const rest = queryAt === -1 ? '' : baseUrl.slice(queryAt)
  return `${path.replace(/\/+$/, '')}/chat/completions${rest}`
}

/** OpenAI-compatible chat-completions provider. See docs/architecture.md#llm. */
export function createProvider(options: ProviderOptions): LLMProvider {
  const { config } = options
  const env = options.env ?? process.env
  const sleep = options.sleep ?? defaultSleep
  const random = options.random ?? Math.random
  const url = endpointUrl(config.baseUrl)

  function backoffMs(attempt: number, error: RetryableProviderError): number | undefined {
    const exponential = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt)
    const jittered = exponential * (0.5 + random() / 2)
    if (error.retryAfterMs === undefined) return jittered
    if (error.retryAfterMs > MAX_RETRY_AFTER_MS) return undefined
    return Math.max(error.retryAfterMs, jittered)
  }

  async function attempt(
    apiKey: string,
    ctx: FailureContext,
    request: ChatRequest,
    emit: (delta: ChatDelta) => void,
  ): Promise<ChatResponse> {
    const doFetch = options.fetch ?? fetch
    const timeout = new AbortController()
    const timer =
      config.requestTimeoutMs > 0
        ? setTimeout(() => timeout.abort(), config.requestTimeoutMs)
        : undefined
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeout.signal])
      : timeout.signal
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined

    /** Maps a transport-level rejection to abort, timeout, or a retryable network failure. */
    const transport = (what: string, error: unknown): HarnessError => {
      if (request.signal?.aborted) return aborted(request.signal)
      if (timeout.signal.aborted) {
        return new RetryableProviderError(
          `Model request timed out after ${config.requestTimeoutMs} ms.`,
        )
      }
      return networkFailure(ctx, what, error)
    }

    try {
      let response: Response
      try {
        response = await raceAbort(
          doFetch(url, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              Accept: 'text/event-stream',
            },
            body: JSON.stringify(buildRequestBody(config, request)),
            signal,
          }),
          signal,
        )
      } catch (error) {
        throw transport('Could not reach the model provider', error)
      }

      if (!response.ok) {
        let body = ''
        try {
          body = (await raceAbort(response.text(), signal)).slice(0, MAX_ERROR_BODY_CHARS)
        } catch (error) {
          if (signal.aborted) throw transport('Could not read the provider error', error)
        }
        throw httpFailure(ctx, response.status, body, response.headers.get('retry-after'))
      }
      if (response.body === null) {
        throw new RetryableProviderError('The model provider returned an empty response.')
      }

      reader = response.body.getReader()
      const utf8 = new TextDecoder()
      const sse = new SseDecoder()
      const assembler = new ResponseAssembler()
      let done = false

      const consume = (events: string[]): void => {
        for (const data of events) {
          if (done) return
          if (data.trim() === '[DONE]') {
            done = true
            return
          }
          let chunk: unknown
          try {
            chunk = JSON.parse(data)
          } catch {
            throw new RetryableProviderError('The model provider sent a malformed stream chunk.')
          }
          const { deltas, error } = assembler.push(chunk)
          if (error !== undefined) throw streamFailure(ctx, error.code, error.message)
          for (const delta of deltas) emit(delta)
        }
      }

      while (!done) {
        let result: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>
        try {
          result = await raceAbort(reader.read(), signal)
        } catch (error) {
          if (request.signal?.aborted) {
            throw new RequestAbortedError(undefined, assembler.usageSoFar(request), {
              cause: request.signal.reason,
            })
          }
          throw transport('The model stream was interrupted', error)
        }
        if (result.done) {
          consume(sse.feed(utf8.decode()))
          consume(sse.flush())
          break
        }
        consume(sse.feed(utf8.decode(result.value, { stream: true })))
      }

      if (!done && !assembler.finished) {
        throw new RetryableProviderError('The model stream ended before the response completed.')
      }
      if (assembler.empty) {
        throw new RetryableProviderError('The model provider returned a stream with no completion.')
      }
      if (assembler.rawFinishReason === 'insufficient_system_resource') {
        throw new RetryableProviderError(
          'The model provider ran out of capacity and cut the response short.',
        )
      }
      return assembler.finish(request)
    } finally {
      clearTimeout(timer)
      // Releases the connection on every exit path; a finished stream ignores it.
      reader?.cancel().catch(() => {})
      timeout.abort()
    }
  }

  return {
    id: 'openai-compatible',
    model: config.model,
    contextWindow: config.contextWindow,
    maxOutputTokens: config.maxOutputTokens,

    async chat(request, onDelta) {
      const apiKey = env[config.apiKeyEnv]?.trim()
      if (!apiKey) {
        throw new HarnessError(
          'missing_api_key',
          `No API key found. Set the ${config.apiKeyEnv} environment variable to your provider API key.`,
        )
      }
      if (request.signal?.aborted) throw aborted(request.signal)

      const ctx: FailureContext = { redact: createRedactor(apiKey), apiKeyEnv: config.apiKeyEnv }
      let emitted = false
      const emit = (delta: ChatDelta): void => {
        if (onDelta === undefined) return
        emitted = true
        onDelta(delta)
      }

      for (let retries = 0; ; retries++) {
        try {
          return await attempt(apiKey, ctx, request, emit)
        } catch (error) {
          if (!(error instanceof RetryableProviderError)) throw error
          if (emitted) {
            throw new ProviderError(
              `${error.message} Part of the response was already streamed, so it was not retried.`,
              { status: error.status, retryable: true },
            )
          }
          const delay = retries < config.maxRetries ? backoffMs(retries, error) : undefined
          if (delay === undefined) {
            if (retries === 0) throw error
            throw new ProviderError(`${error.message} Gave up after ${retries + 1} attempts.`, {
              status: error.status,
              retryable: true,
            })
          }
          try {
            await sleep(delay, request.signal)
          } catch (sleepError) {
            if (request.signal?.aborted) throw aborted(request.signal)
            throw sleepError
          }
          if (request.signal?.aborted) throw aborted(request.signal)
        }
      }
    },
  }
}
