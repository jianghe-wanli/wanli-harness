import { expect, test } from 'vitest'
import { parseTodos } from '../../../../../src/tools/todo/index.ts'
import { parseTodoArgs } from './todos.ts'

// The renderer may not import kernel code, so it reads the arguments itself: both readers must agree.
test('reads todo arguments exactly as the tool does', () => {
  const item = (content: unknown, status: unknown) => ({ content, status })
  const cases: unknown[] = [
    { todos: [] },
    { todos: [item(' a ', 'pending'), item('b', 'in_progress'), item('c', 'completed')] },
    { todos: [item('a', 'in_progress'), item('b', 'in_progress')] },
    { todos: [item('', 'pending')] },
    { todos: [item('a', 'done')] },
    { todos: [item(1, 'pending')] },
    { todos: [{ content: 'a', status: 'pending', id: 1 }] },
    { todos: [item('a'.repeat(300), 'pending')] },
    { todos: [item('a'.repeat(301), 'pending')] },
    { todos: Array.from({ length: 50 }, () => item('a', 'pending')) },
    { todos: Array.from({ length: 51 }, () => item('a', 'pending')) },
    { todos: [null] },
    { todos: 'x' },
    { todos: [], other: 1 },
    [],
    null,
    'text',
  ]
  for (const args of cases) {
    let expected: unknown
    try {
      expected = parseTodos(args)
    } catch {
      expected = undefined
    }
    expect(parseTodoArgs(JSON.stringify(args)), JSON.stringify(args).slice(0, 80)).toEqual(expected)
  }
  expect(parseTodoArgs('{not json')).toBeUndefined()
})
