import { describe, expect, it } from 'vitest'
import { createTodoTool } from '../app.ts'
import { call, cli } from './testkit.test.ts'

const tools = () => [createTodoTool()]
const ESC = '\u001b'

describe('todo list in the terminal', () => {
  it('is printed after each update, and by /todos', async () => {
    const t = cli({
      tools,
      steps: [
        {
          toolCalls: [
            call('t1', 'todo', {
              todos: [
                { content: 'read the code', status: 'completed' },
                { content: `fix ${ESC}[2Jit`, status: 'in_progress' },
                { content: 'run the tests', status: 'pending' },
              ],
            }),
          ],
        },
        { text: 'working' },
      ],
    })
    await t.run([], '/todos\ngo\n/todos\n')

    const out = t.out()
    expect(out).toContain('No todo list in this session yet.')
    const list = '  ☑ read the code\n  ◐ fix [2Jit\n  ☐ run the tests\n'
    expect(out.split(list)).toHaveLength(3)
    expect(out).not.toContain(ESC)
    expect(out.indexOf('✓ todo')).toBeLessThan(out.indexOf(list))
  })

  it('a refused update prints no list and leaves the old one', async () => {
    const t = cli({
      tools,
      steps: [
        { toolCalls: [{ id: 't1', name: 'todo', arguments: '{"todos":[{"content":"x"}]}' }] },
        { text: 'hm' },
      ],
    })
    await t.run([], 'go\n/todos\n')
    expect(t.out()).toContain('✗ todo')
    expect(t.out()).not.toContain('☐')
    expect(t.out()).toContain('No todo list in this session yet.')
  })

  it('is shown when a session with open items is resumed, and not in headless output', async () => {
    const step = {
      toolCalls: [
        { id: 't1', name: 'todo', arguments: '{"todos":[{"content":"x","status":"pending"}]}' },
      ],
    }
    const t = cli({ tools, steps: [step, { text: 'ok' }] })
    await t.run([], 'go\n/resume session-1\n')
    expect(t.out()).toMatch(/resumed session session-1 .*\ntodo list:\n {2}☐ x\n/)

    const headless = cli({ tools, steps: [step, { text: 'ok' }] })
    expect(await headless.run(['-p', 'go'])).toBe(0)
    expect(headless.out()).toBe('ok\n')
    expect(headless.err()).toContain('✓ todo')
    expect(headless.err()).not.toContain('☐')
  })
})
