import { Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { Printer } from './printer.ts'
import { createInteractiveQuestioner, pickAnswer } from './question.ts'
import { createStyle } from './style.ts'

function terminal(replies: Array<string | null | Error>) {
  let text = ''
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      text += chunk.toString('utf8')
      done()
    },
  })
  const prompts: string[] = []
  const questioner = createInteractiveQuestioner({
    reader: {
      async next(prompt) {
        prompts.push(prompt)
        const reply = replies.shift()
        if (reply instanceof Error) throw reply
        return reply ?? null
      },
    },
    out: new Printer(stream),
    style: createStyle(false),
  })
  return { questioner, out: () => text, prompts }
}

const never = new AbortController().signal

describe('pickAnswer', () => {
  it('takes a number for the option and anything else as the answer', () => {
    expect(pickAnswer(' 2 ', ['a', 'b'])).toBe('b')
    expect(pickAnswer('3', ['a', 'b'])).toBe('3')
    expect(pickAnswer('0', ['a', 'b'])).toBe('0')
    expect(pickAnswer('neither', ['a', 'b'])).toBe('neither')
    expect(pickAnswer('1', [])).toBe('1')
    expect(pickAnswer('  ', ['a'])).toBe('')
  })
})

describe('interactive questioner', () => {
  it('shows the question with numbered options and returns the picked one', async () => {
    const t = terminal(['2'])
    const reply = await t.questioner.ask(
      { question: 'Which db?', options: ['pg', 'sqlite'] },
      never,
    )
    expect(reply).toEqual({ answer: 'sqlite' })
    expect(t.out()).toContain('? The model asks:')
    expect(t.out()).toContain('  Which db?')
    expect(t.out()).toContain('1) pg')
    expect(t.out()).toContain('2) sqlite')
    expect(t.prompts).toEqual(['answer: '])
  })

  it('takes free text, with and without options', async () => {
    const t = terminal(['use mysql', ' 42 '])
    expect(await t.questioner.ask({ question: 'q', options: ['a', 'b'] }, never)).toEqual({
      answer: 'use mysql',
    })
    expect(await t.questioner.ask({ question: 'q' }, never)).toEqual({ answer: '42' })
  })

  it('an empty line and the end of input decline', async () => {
    const t = terminal(['  ', null])
    expect(await t.questioner.ask({ question: 'q' }, never)).toEqual({ declined: true })
    expect(await t.questioner.ask({ question: 'q' }, never)).toEqual({ declined: true })
    expect(t.out()).toContain('input closed')
  })

  it('a reader that cannot be read says nobody can be asked; an interrupted one declines', async () => {
    const t = terminal([new Error('busy'), new Error('aborted')])
    expect(await t.questioner.ask({ question: 'q' }, never)).toMatchObject({
      unavailable: expect.stringContaining('busy'),
    })
    const controller = new AbortController()
    controller.abort()
    expect(await t.questioner.ask({ question: 'q' }, controller.signal)).toEqual({ declined: true })
  })

  it('shows nothing of the model that controls the terminal', async () => {
    const t = terminal(['1'])
    await t.questioner.ask(
      { question: 'a\u001b[2Jb\u001b]0;title\u0007', options: ['x\u001b[1A', 'y\r'] },
      never,
    )
    expect(t.out()).not.toContain('\u001b')
    expect(t.out()).not.toContain('\u0007')
  })
})
