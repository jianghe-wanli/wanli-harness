import { HarnessError } from '../core/errors.ts'

export interface ServeIO {
  stdin?: NodeJS.ReadableStream
  stdout?: NodeJS.WritableStream
  stderr?: NodeJS.WritableStream
  env?: Record<string, string | undefined>
  /** Absolute working directory; defaults to `process.cwd()`. */
  cwd?: string
}

/**
 * Runs `wanli serve`: speaks the protocol of `src/core/protocol.ts` on
 * `stdin`/`stdout` until `stdin` ends, then resolves with the exit code.
 * `argv` holds the arguments after `serve`.
 */
export async function serve(_argv: string[], _io: ServeIO = {}): Promise<number> {
  throw new HarnessError('not_implemented', 'wanli serve is not implemented yet')
}
