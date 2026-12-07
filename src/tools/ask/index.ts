import type { PermissionRule } from '../../core/config.ts'
import { ToolInputError } from '../../core/errors.ts'
import { asObject, defineTool, requireString } from '../../core/tool.ts'
import type { Question, Questioner, Tool, ToolResult } from '../../core/types.ts'

export const ASK_USER_TOOL_NAME = 'ask_user'

export const ASK_LIMITS = {
  questionChars: 2000,
  minOptions: 2,
  maxOptions: 6,
  optionChars: 200,
  answerChars: 10_000,
} as const

const DESCRIPTION = `Asks the user one question and waits for the answer.
- Use it when only the user can decide: requirements that can be read two ways, a choice between real alternatives, a missing fact you cannot find out with your tools.
- Do not use it for what you can check yourself, for progress reports, or to get permission to run a tool: tool permissions have their own prompt, and an answer here never approves anything.
- Give "options" (${ASK_LIMITS.minOptions}-${ASK_LIMITS.maxOptions} short, distinct answers) when the choices are known; the user can still answer in their own words.
- One question per call. The user may decline to answer; then go on with your best judgement and say what you assumed.`

/** Why nobody could be asked, and what to do instead. The reason names the kind of run. */
export function unavailableMessage(reason: string): string {
  return (
    `No user is available to answer questions in this run (${reason}). Do not ask again. ` +
    'Decide yourself where that is safe and state the assumption in your final answer; ' +
    'otherwise stop and say what you need to know.'
  )
}

const DECLINED =
  'The user declined to answer. Go on with your best judgement and say what you assumed; do not ask the same question again.'

const ARGUMENTS = ['question', 'options']

function fail(content: string): ToolResult {
  return { content, isError: true }
}

/** Validates the arguments of an `ask_user` call. Throws `ToolInputError` saying what to fix. */
export function parseQuestion(raw: unknown): Question {
  const args = asObject(raw)
  const unknown = Object.keys(args).find((key) => !ARGUMENTS.includes(key))
  if (unknown !== undefined) {
    throw new ToolInputError(
      `Unknown argument "${unknown.slice(0, 40)}"; send "question" and optionally "options".`,
    )
  }
  const question = requireString(args, 'question').trim()
  if (question === '') throw new ToolInputError('"question" must not be empty.')
  if (question.length > ASK_LIMITS.questionChars) {
    throw new ToolInputError(
      `"question" is ${question.length} characters; keep it to ${ASK_LIMITS.questionChars}.`,
    )
  }
  if (args.options === undefined || args.options === null) return { question }
  const range = `${ASK_LIMITS.minOptions} to ${ASK_LIMITS.maxOptions}`
  if (!Array.isArray(args.options)) {
    throw new ToolInputError(`"options" must be an array of ${range} strings; omit it otherwise.`)
  }
  if (args.options.length === 0) return { question }
  const options: string[] = []
  for (const each of args.options as unknown[]) {
    if (typeof each !== 'string' || each.trim() === '') {
      throw new ToolInputError('Every option must be a non-empty string.')
    }
    const option = each.trim()
    if (option.length > ASK_LIMITS.optionChars) {
      throw new ToolInputError(
        `An option is ${option.length} characters; keep each to ${ASK_LIMITS.optionChars}.`,
      )
    }
    if (options.includes(option)) {
      throw new ToolInputError(`The option "${option.slice(0, 60)}" is given twice.`)
    }
    options.push(option)
  }
  if (options.length < ASK_LIMITS.minOptions || options.length > ASK_LIMITS.maxOptions) {
    throw new ToolInputError(
      `"options" has ${options.length} entries; give ${range}, or omit it for an open question.`,
    )
  }
  return { question, options }
}

/**
 * True when the rules deny every call of the tool. It asks for no permission, so there is no
 * request for a rule to deny: the tool is withheld instead. As in the permission engine the
 * last matching rule wins, and a rule of the project file only tightens.
 */
export function askUserDenied(rules: readonly PermissionRule[]): boolean {
  let denied = false
  for (const rule of rules) {
    if (rule.tool !== ASK_USER_TOOL_NAME || rule.kind !== undefined || rule.match.trim() !== '**') {
      continue
    }
    if (rule.action === 'deny') denied = true
    else if (rule.action === 'allow' && rule.fromProject !== true) denied = false
  }
  return denied
}

export interface AskUserToolOptions {
  /** Absent where nobody can answer (headless runs): every call then fails and says so. */
  questioner?: Questioner
  /** Names the kind of run in the error when there is no questioner. */
  unavailable?: string
}

/** The `ask_user` tool. The answer is the tool result, so it is in the log like any other. */
export function createAskUserTool(options: AskUserToolOptions = {}): Tool {
  const { questioner } = options
  return defineTool<Question>({
    spec: {
      name: ASK_USER_TOOL_NAME,
      description: DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'The question, complete on its own.' },
          options: {
            type: 'array',
            description: 'Suggested answers.',
            items: { type: 'string' },
            minItems: ASK_LIMITS.minOptions,
            maxItems: ASK_LIMITS.maxOptions,
          },
        },
        required: ['question'],
        additionalProperties: false,
      },
    },
    parse: parseQuestion,
    permissions: () => [],
    async execute(question, ctx) {
      if (questioner === undefined) {
        return fail(unavailableMessage(options.unavailable ?? 'it has no interactive user'))
      }
      const reply = await questioner.ask(
        { ...question, ...(ctx.toolCallId !== undefined ? { toolCallId: ctx.toolCallId } : {}) },
        ctx.signal,
      )
      if (ctx.signal.aborted) return fail('Interrupted before the user answered.')
      if ('unavailable' in reply) return fail(unavailableMessage(reply.unavailable))
      if ('declined' in reply) return fail(DECLINED)
      const answer = reply.answer.trim()
      if (answer === '') return fail(DECLINED)
      const cut = answer.length > ASK_LIMITS.answerChars
      const text = cut ? answer.slice(0, ASK_LIMITS.answerChars) : answer
      return {
        content: `The user answered: ${text}${cut ? `\n[Answer cut at ${ASK_LIMITS.answerChars} characters]` : ''}`,
      }
    },
  })
}
