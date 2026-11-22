/** Writes to one stream and remembers whether the cursor is at the start of a line. */
export class Printer {
  atLineStart = true
  readonly #stream: NodeJS.WritableStream

  constructor(stream: NodeJS.WritableStream) {
    this.#stream = stream
  }

  write(text: string): void {
    if (text === '') return
    this.#stream.write(text)
    this.atLineStart = text.endsWith('\n')
  }

  /** Moves to a new line unless the cursor is already at the start of one. */
  freshLine(): void {
    if (!this.atLineStart) this.write('\n')
  }

  /** Writes `text` on its own line. */
  line(text: string): void {
    this.freshLine()
    this.write(`${text}\n`)
  }
}
