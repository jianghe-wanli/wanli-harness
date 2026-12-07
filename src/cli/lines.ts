import { createInterface, type Interface } from 'node:readline'
import type { Printer } from './printer.ts'

export interface LineReaderOptions {
  input: NodeJS.ReadableStream
  output: NodeJS.WritableStream
  /** Tracks the cursor on `output`, so prompts and other writes never share a line. */
  printer: Printer
  terminal: boolean
  /** Ctrl-C seen by readline (a raw-mode terminal delivers it as a key, not a signal). */
  onInterrupt: () => void
  /** Tab completion on a terminal: what the typed line could be completed to. */
  complete?: (line: string) => Promise<string[]>
}

type Waiter = { resolve: (line: string | null) => void; reject: (error: Error) => void }

/**
 * Line-at-a-time input over readline. Lines that arrive while nobody is
 * waiting are queued, so piped input answers prompts in order.
 */
export class LineReader {
  readonly #rl: Interface
  readonly #queue: string[] = []
  #waiter: Waiter | undefined
  #closed = false
  readonly #printer: Printer
  readonly #terminal: boolean

  constructor(options: LineReaderOptions) {
    this.#printer = options.printer
    this.#terminal = options.terminal
    this.#rl = createInterface({
      input: options.input,
      output: options.output,
      terminal: options.terminal,
      historySize: options.terminal ? 200 : 0,
      ...(options.terminal && options.complete !== undefined
        ? { completer: completer(options.complete) }
        : {}),
    })
    this.#rl.on('line', (line) => {
      const waiter = this.#waiter
      if (waiter === undefined) {
        this.#queue.push(line)
        return
      }
      this.#waiter = undefined
      // A terminal echoes the Enter key; piped input leaves the cursor after the prompt.
      if (this.#terminal) this.#printer.atLineStart = true
      waiter.resolve(line)
    })
    this.#rl.on('close', () => {
      this.#closed = true
      const waiter = this.#waiter
      this.#waiter = undefined
      waiter?.resolve(null)
    })
    this.#rl.on('SIGINT', options.onInterrupt)
  }

  /** True while a prompt is displayed and waiting for a line. */
  get waiting(): boolean {
    return this.#waiter !== undefined
  }

  /**
   * Shows `prompt` and resolves with the next line, or `null` at end of
   * input. Rejects, without consuming a line, when `signal` aborts first.
   */
  next(prompt: string, signal?: AbortSignal): Promise<string | null> {
    if (this.#waiter !== undefined) {
      return Promise.reject(new Error('LineReader: a prompt is already waiting'))
    }
    if (signal?.aborted) return Promise.reject(new Error('Input aborted.'))
    const queued = this.#queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (this.#closed) return Promise.resolve(null)

    this.#showPrompt(prompt)
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        if (this.#waiter !== waiter) return
        this.#waiter = undefined
        // What was typed so far answered this prompt; it must not open the next one.
        if (this.#terminal) {
          this.#rl.write(null, { ctrl: true, name: 'e' })
          this.#rl.write(null, { ctrl: true, name: 'u' })
        }
        reject(new Error('Input aborted.'))
      }
      const waiter: Waiter = {
        resolve: (line) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(line)
        },
        reject,
      }
      this.#waiter = waiter
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** Discards the partially typed line and shows the prompt again. */
  resetLine(): void {
    if (this.#closed || this.#waiter === undefined) return
    if (this.#terminal) this.#rl.write(null, { ctrl: true, name: 'u' })
    this.#showPrompt(this.#rl.getPrompt())
  }

  #showPrompt(prompt: string): void {
    this.#printer.freshLine()
    this.#rl.setPrompt(prompt)
    this.#rl.prompt()
    this.#printer.atLineStart = false
  }

  close(): void {
    if (!this.#closed) this.#rl.close()
  }
}

type Completed = (error: Error | null, result: [string[], string]) => void

/** A failed completion completes nothing; it must not take the prompt down with it. */
function completer(complete: (line: string) => Promise<string[]>) {
  return (line: string, done: Completed): void => {
    complete(line).then(
      (matches) => done(null, [matches, line]),
      () => done(null, [[], line]),
    )
  }
}
