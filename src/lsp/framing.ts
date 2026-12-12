/** Largest message accepted from a language server, in bytes. */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024
const MAX_HEADER_BYTES = 8 * 1024
const SEPARATOR = Buffer.from('\r\n\r\n')

/** One message as the base protocol frames it: a `Content-Length` header, a blank line, the JSON. */
export function frame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body])
}

/**
 * Cuts a byte stream into messages. `onMessage` gets each decoded body; `onError` is called
 * once, with why, when the stream stops being readable as messages, and nothing is read after.
 */
export class FrameReader {
  readonly #onMessage: (message: unknown) => void
  readonly #onError: (reason: string) => void
  readonly #maxBytes: number
  #buffered: Buffer = Buffer.alloc(0)
  #wanted: number | undefined
  #broken = false

  constructor(
    onMessage: (message: unknown) => void,
    onError: (reason: string) => void,
    maxBytes = MAX_MESSAGE_BYTES,
  ) {
    this.#onMessage = onMessage
    this.#onError = onError
    this.#maxBytes = maxBytes
  }

  push(chunk: Buffer): void {
    if (this.#broken) return
    this.#buffered = this.#buffered.length === 0 ? chunk : Buffer.concat([this.#buffered, chunk])
    for (;;) {
      if (this.#wanted === undefined) {
        const end = this.#buffered.indexOf(SEPARATOR)
        if (end === -1) {
          if (this.#buffered.length > MAX_HEADER_BYTES) {
            this.#fail('the server sent something that is not a message header')
          }
          return
        }
        const header = this.#buffered.subarray(0, end).toString('ascii')
        const match = /^content-length:[ \t]*(\d+)[ \t]*$/im.exec(header)
        if (match === null) return this.#fail('the server sent a message without a Content-Length')
        const length = Number(match[1])
        if (!Number.isSafeInteger(length) || length > this.#maxBytes) {
          return this.#fail(`the server sent a message longer than ${this.#maxBytes} bytes`)
        }
        this.#wanted = length
        this.#buffered = this.#buffered.subarray(end + SEPARATOR.length)
      }
      if (this.#buffered.length < this.#wanted) return
      const body = this.#buffered.subarray(0, this.#wanted)
      this.#buffered = this.#buffered.subarray(this.#wanted)
      this.#wanted = undefined
      let message: unknown
      try {
        message = JSON.parse(body.toString('utf8'))
      } catch {
        return this.#fail('the server sent a message that is not JSON')
      }
      this.#onMessage(message)
      if (this.#broken) return
    }
  }

  #fail(reason: string): void {
    this.#broken = true
    this.#buffered = Buffer.alloc(0)
    this.#onError(reason)
  }
}
