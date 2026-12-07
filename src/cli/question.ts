import type { Questioner } from '../core/types.ts'
import type { Printer } from './printer.ts'
import { sanitize, visible, type Style } from './style.ts'

/** The part of the line reader a question needs. */
interface AnswerReader {
  next(prompt: string, signal?: AbortSignal): Promise<string | null>
}

export interface InteractiveQuestionerOptions {
  reader: AnswerReader
  out: Printer
  style: Style
}

/** Reads the reply to a question with options: a number picks one, anything else is the answer itself. */
export function pickAnswer(reply: string, options: readonly string[]): string {
  const text = reply.trim()
  if (/^\d{1,2}$/.test(text)) {
    const picked = options[Number(text) - 1]
    if (picked !== undefined) return picked
  }
  return text
}

/**
 * Asks on the terminal. The question is model output: it is shown under a
 * label that says so, with nothing in it that controls the terminal.
 */
export function createInteractiveQuestioner(options: InteractiveQuestionerOptions): Questioner {
  const { reader, out, style } = options
  return {
    async ask(question, signal) {
      const choices = question.options ?? []
      out.line(style.cyan('? The model asks:'))
      for (const line of sanitize(question.question).split('\n')) out.line(`  ${visible(line)}`)
      choices.forEach((choice, index) => {
        out.line(
          `  ${style.bold(`${index + 1})`)} ${visible(sanitize(choice).replace(/\s+/g, ' '))}`,
        )
      })
      out.line(
        style.dim(
          choices.length > 0
            ? '  Type a number or your own answer; an empty line skips the question.'
            : '  Type your answer; an empty line skips the question.',
        ),
      )
      let reply: string | null
      try {
        reply = await reader.next(style.bold('answer: '), signal)
      } catch {
        // The turn was interrupted, or another prompt holds the terminal: either way nobody answered.
        return signal.aborted ? { declined: true } : { unavailable: TERMINAL_BUSY }
      }
      if (reply === null) {
        if (!signal.aborted) out.line(style.dim('  input closed: not answered'))
        return { declined: true }
      }
      const answer = pickAnswer(reply, choices)
      return answer === '' ? { declined: true } : { answer }
    },
  }
}

const TERMINAL_BUSY = 'the terminal is busy with another prompt'

/** Named in the error a headless run gives the model for `ask_user`. */
export const HEADLESS_NO_USER = 'headless mode (-p)'
