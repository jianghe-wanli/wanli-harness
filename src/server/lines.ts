/** A complete input line, or the fact that one was dropped for being too long or not UTF-8. */
export type InputLine = { ok: true; text: string } | { ok: false; reason: string }

const NEWLINE = 0x0a
const CARRIAGE_RETURN = 0x0d

/**
 * Splits a byte stream into lines without ever holding more than `maxBytes`
 * of one line: a longer line is dropped up to its newline and reported once.
 */
export class LineSplitter {
  readonly #maxBytes: number
  readonly #onLine: (line: InputLine) => void
  readonly #decoder = new TextDecoder('utf-8', { fatal: true })
  #parts: Buffer[] = []
  #length = 0
  #discarding = false

  constructor(maxBytes: number, onLine: (line: InputLine) => void) {
    this.#maxBytes = maxBytes
    this.#onLine = onLine
  }

  push(chunk: Buffer | string): void {
    let rest = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    while (rest.length > 0) {
      const newline = rest.indexOf(NEWLINE)
      const piece = newline === -1 ? rest : rest.subarray(0, newline)
      rest = newline === -1 ? rest.subarray(rest.length) : rest.subarray(newline + 1)
      if (!this.#discarding) {
        if (this.#length + piece.length > this.#maxBytes) {
          this.#discarding = true
          this.#parts = []
          this.#length = 0
          this.#onLine({ ok: false, reason: `line longer than ${this.#maxBytes} bytes` })
        } else if (piece.length > 0) {
          this.#parts.push(piece)
          this.#length += piece.length
        }
      }
      if (newline !== -1) this.#finishLine()
    }
  }

  /** Hands over a last line that had no newline. */
  end(): void {
    if (!this.#discarding && this.#length > 0) this.#finishLine()
  }

  #finishLine(): void {
    if (this.#discarding) {
      this.#discarding = false
      return
    }
    let bytes = this.#parts.length === 1 ? (this.#parts[0] as Buffer) : Buffer.concat(this.#parts)
    this.#parts = []
    this.#length = 0
    if (bytes.at(-1) === CARRIAGE_RETURN) bytes = bytes.subarray(0, -1)
    let text: string
    try {
      text = this.#decoder.decode(bytes)
    } catch {
      this.#onLine({ ok: false, reason: 'line is not valid UTF-8' })
      return
    }
    if (text.trim() !== '') this.#onLine({ ok: true, text })
  }
}
