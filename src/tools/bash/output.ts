import { closeSync, openSync, writeSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { errorMessage } from '../../core/errors.ts'

/** Upper bound for a spill file, so a runaway command cannot fill the disk. */
export const MAX_SPILL_BYTES = 64 * 1024 * 1024

const HEAD_SHARE = 0.4

export interface CollectedOutput {
  /** Complete output, or its head and tail when `truncated`. */
  text: string
  truncated: boolean
  totalChars: number
  /** File holding the complete output; set only when `truncated`. */
  spillFile?: string
  /** True when the spill file itself hit `MAX_SPILL_BYTES`. */
  spillCapped?: boolean
  /** Why the complete output could not be saved, when it could not. */
  spillError?: string
}

/**
 * Accumulates command output with bounded memory: everything is kept until it
 * exceeds `maxChars`; from then on only a head and a rolling tail stay in
 * memory and the complete stream goes to a spill file.
 */
export class OutputCollector {
  readonly #maxChars: number
  readonly #headChars: number
  readonly #tailChars: number
  readonly #openSpill: () => string
  readonly #decoder = new StringDecoder('utf8')
  #buffered = ''
  #head = ''
  #tail = ''
  #total = 0
  #spilling = false
  #spillFile: string | undefined
  #fd: number | undefined
  #spillBytes = 0
  #spillCapped = false
  #spillError: string | undefined

  /** `newSpillPath` is called at most once, when the output first overflows. */
  constructor(maxChars: number, newSpillPath: () => string) {
    this.#maxChars = maxChars
    this.#headChars = Math.floor(maxChars * HEAD_SHARE)
    this.#tailChars = maxChars - this.#headChars
    this.#openSpill = newSpillPath
  }

  push(chunk: Buffer): void {
    this.#append(this.#decoder.write(chunk))
  }

  finish(): CollectedOutput {
    this.#append(this.#decoder.end())
    if (this.#fd !== undefined) {
      try {
        closeSync(this.#fd)
      } catch (error) {
        this.#spillError ??= errorMessage(error)
      }
      this.#fd = undefined
    }
    if (!this.#spilling) {
      return { text: this.#buffered, truncated: false, totalChars: this.#total }
    }
    const omitted = this.#total - this.#head.length - this.#tail.length
    return {
      text: `${this.#head}\n\n[... ${omitted} characters omitted ...]\n\n${this.#tail}`,
      truncated: true,
      totalChars: this.#total,
      ...(this.#spillFile !== undefined ? { spillFile: this.#spillFile } : {}),
      ...(this.#spillCapped ? { spillCapped: true } : {}),
      ...(this.#spillError !== undefined ? { spillError: this.#spillError } : {}),
    }
  }

  #append(text: string): void {
    if (text === '') return
    this.#total += text.length
    if (!this.#spilling) {
      this.#buffered += text
      if (this.#buffered.length <= this.#maxChars) return
      this.#spilling = true
      this.#head = this.#buffered.slice(0, this.#headChars)
      this.#tail = this.#buffered.slice(this.#buffered.length - this.#tailChars)
      this.#startSpill()
      this.#spill(this.#buffered)
      this.#buffered = ''
      return
    }
    const joined = this.#tail + text
    this.#tail = joined.slice(Math.max(0, joined.length - this.#tailChars))
    this.#spill(text)
  }

  #startSpill(): void {
    try {
      const file = this.#openSpill()
      this.#fd = openSync(file, 'wx', 0o600)
      this.#spillFile = file
    } catch (error) {
      this.#spillError = errorMessage(error)
    }
  }

  #spill(text: string): void {
    if (this.#fd === undefined || this.#spillCapped || this.#spillError !== undefined) return
    const bytes = Buffer.from(text, 'utf8')
    const room = MAX_SPILL_BYTES - this.#spillBytes
    const slice = bytes.length > room ? bytes.subarray(0, room) : bytes
    if (bytes.length > room) this.#spillCapped = true
    try {
      // writeSync may write less than asked, e.g. when the disk is nearly full.
      for (let written = 0; written < slice.length;) {
        const count = writeSync(this.#fd, slice, written)
        if (count === 0) throw new Error('no space left to save the output')
        written += count
        this.#spillBytes += count
      }
    } catch (error) {
      this.#spillError = errorMessage(error)
    }
  }
}
