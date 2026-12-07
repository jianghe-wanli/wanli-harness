import type { ProviderConfig } from '../core/config.ts'
import { HarnessError } from '../core/errors.ts'
import type { LLMProvider } from '../core/types.ts'
import { anthropicDialect } from './anthropic.ts'
import { RetryableProviderError } from './failures.ts'
import { geminiDialect } from './gemini.ts'
import {
  createStreamingProvider,
  endpointUrl,
  type Dialect,
  type ProviderOptions,
} from './transport.ts'
import { ResponseAssembler, buildRequestBody } from './wire.ts'

export type { ProviderOptions } from './transport.ts'

function openaiDialect(config: ProviderConfig): Dialect {
  return {
    id: 'openai-compatible',
    url: endpointUrl(config.baseUrl, '/chat/completions'),
    headers: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
    body: (request) => buildRequestBody(config, request),
    doneSentinel: '[DONE]',
    assembler(request) {
      const assembler = new ResponseAssembler()
      return {
        push: (event) => assembler.push(event),
        get finished() {
          return assembler.finished
        },
        get empty() {
          return assembler.empty
        },
        usageSoFar: () => assembler.usageSoFar(request),
        finish() {
          if (assembler.rawFinishReason === 'insufficient_system_resource') {
            throw new RetryableProviderError(
              'The model provider ran out of capacity and cut the response short.',
            )
          }
          return assembler.finish(request)
        },
      }
    },
  }
}

function dialectFor(config: ProviderConfig): Dialect {
  switch (config.api ?? 'openai') {
    case 'openai':
      return openaiDialect(config)
    case 'anthropic':
      return anthropicDialect(config)
    case 'gemini':
      return geminiDialect(config)
    default:
      throw new HarnessError(
        'config_invalid',
        `provider.api must be one of openai, anthropic, gemini; got "${String(config.api)}".`,
      )
  }
}

/** The provider for `config.api`: OpenAI-compatible, Anthropic Messages or Gemini. See docs/architecture.md#llm. */
export function createProvider(options: ProviderOptions): LLMProvider {
  return createStreamingProvider(options, dialectFor(options.config))
}
