import { describe, expect, it } from 'vitest'
import { ToolInputError } from '../../core/errors.ts'
import type { Question, QuestionAnswer, ToolContext } from '../../core/types.ts'
import {
  ASK_LIMITS,
  askUserDenied,
  createAskUserTool,
  parseQuestion,
  unavailableMessage,
} from './index.ts'

function ctx(signal = new AbortController().signal): ToolContext {
  return { cwd: '/work', sessionId: 's', signal, toolCallId: 'c1' }
}

function answering(reply: QuestionAnswer) {
  const asked: Question[] = []
  const tool = createAskUserTool({
    questioner: {
      async ask(question) {
        asked.push(question)
        return reply
      },
    },
  })
  return { tool, asked }
}

describe('parseQuestion', () => {
  it('accepts a question alone and with options, trimmed', () => {
    expect(parseQuestion({ question: '  Which db? ' })).toEqual({ question: 'Which db?' })
    expect(parseQuestion({ question: 'Which db?', options: [' pg ', 'sqlite'] })).toEqual({
      question: 'Which db?',
      options: ['pg', 'sqlite'],
    })
    expect(parseQuestion({ question: 'q', options: [] })).toEqual({ question: 'q' })
    expect(parseQuestion({ question: 'q', options: null })).toEqual({ question: 'q' })
  })

  it.each([
    ['not an object', 'q'],
    ['no question', {}],
    ['an empty question', { question: '  ' }],
    ['a question that is not text', { question: 3 }],
    ['a question too long', { question: 'x'.repeat(ASK_LIMITS.questionChars + 1) }],
    ['an unknown argument', { question: 'q', allow: true }],
    ['options that are not a list', { question: 'q', options: 'a,b' }],
    ['one option', { question: 'q', options: ['a'] }],
    ['too many options', { question: 'q', options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }],
    ['an empty option', { question: 'q', options: ['a', ' '] }],
    ['an option that is not text', { question: 'q', options: ['a', 2] }],
    ['the same option twice', { question: 'q', options: ['a', ' a'] }],
    [
      'an option too long',
      { question: 'q', options: ['a', 'x'.repeat(ASK_LIMITS.optionChars + 1)] },
    ],
  ])('rejects %s', (_what, raw) => {
    expect(() => parseQuestion(raw)).toThrow(ToolInputError)
  })
})

describe('ask_user', () => {
  it('asks for no permission and cannot run beside other calls of the user', () => {
    const { tool } = answering({ answer: 'x' })
    expect(tool.permissions({ question: 'q' }, ctx())).toEqual([])
    expect(tool.spec.name).toBe('ask_user')
  })

  it('hands the question on with the id of the call and returns the answer', async () => {
    const { tool, asked } = answering({ answer: '  sqlite ' })
    const result = await tool.execute({ question: 'Which db?', options: ['pg', 'sqlite'] }, ctx())
    expect(asked).toEqual([{ question: 'Which db?', options: ['pg', 'sqlite'], toolCallId: 'c1' }])
    expect(result).toEqual({ content: 'The user answered: sqlite' })
  })

  it('cuts an answer that is too long and says so', async () => {
    const { tool } = answering({ answer: 'x'.repeat(ASK_LIMITS.answerChars + 5) })
    const result = await tool.execute({ question: 'q' }, ctx())
    expect(result.isError).toBeUndefined()
    expect(result.content).toContain(`[Answer cut at ${ASK_LIMITS.answerChars} characters]`)
    expect(result.content.length).toBeLessThan(ASK_LIMITS.answerChars + 100)
  })

  it('reports a refusal and an empty answer as an error that says how to go on', async () => {
    for (const reply of [{ declined: true }, { answer: '  ' }] as QuestionAnswer[]) {
      const result = await answering(reply).tool.execute({ question: 'q' }, ctx())
      expect(result.isError).toBe(true)
      expect(result.content).toContain('declined to answer')
      expect(result.content).toContain('do not ask the same question again')
    }
  })

  it('fails at once, without asking anyone, where there is no user', async () => {
    const tool = createAskUserTool({ unavailable: 'headless mode (-p)' })
    const result = await tool.execute({ question: 'q' }, ctx())
    expect(result).toEqual({ content: unavailableMessage('headless mode (-p)'), isError: true })
    expect(result.content).toContain('Do not ask again')
  })

  it('passes on why an interface could not ask', async () => {
    const { tool } = answering({ unavailable: 'the interface cannot show questions' })
    const result = await tool.execute({ question: 'q' }, ctx())
    expect(result.isError).toBe(true)
    expect(result.content).toContain('(the interface cannot show questions)')
  })

  it('an answer that arrives after the turn was interrupted is not used', async () => {
    const controller = new AbortController()
    const tool = createAskUserTool({
      questioner: {
        async ask() {
          controller.abort()
          return { answer: 'too late' }
        },
      },
    })
    const result = await tool.execute({ question: 'q' }, ctx(controller.signal))
    expect(result.isError).toBe(true)
    expect(result.content).not.toContain('too late')
  })
})

describe('askUserDenied', () => {
  const deny = { action: 'deny', tool: 'ask_user', match: '**' } as const
  const allow = { action: 'allow', tool: 'ask_user', match: '**' } as const

  it('is true only for a rule that denies every call of the tool', () => {
    expect(askUserDenied([])).toBe(false)
    expect(askUserDenied([deny])).toBe(true)
    expect(askUserDenied([{ ...deny, tool: 'bash' }])).toBe(false)
    expect(askUserDenied([{ ...deny, match: 'x*' }])).toBe(false)
    expect(askUserDenied([{ ...deny, kind: 'write' }])).toBe(false)
  })

  it('the last rule wins; a project rule and an ask rule do not lift a denial', () => {
    expect(askUserDenied([deny, allow])).toBe(false)
    expect(askUserDenied([allow, deny])).toBe(true)
    expect(askUserDenied([deny, { ...allow, fromProject: true }])).toBe(true)
    expect(askUserDenied([deny, { ...allow, action: 'ask' }])).toBe(true)
  })
})
