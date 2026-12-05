import type { TodoItem, TodoStatus } from '../app.ts'
import { oneLine, visible, type Style } from './style.ts'

const BOXES: Record<TodoStatus, string> = { pending: '☐', in_progress: '◐', completed: '☑' }

/** The todo list as terminal lines. Item text is model output: nothing of it controls the terminal. */
export function todoLines(todos: readonly TodoItem[], style: Style): string[] {
  if (todos.length === 0) return [style.dim('  (todo list is empty)')]
  return todos.map((item) => {
    const text = `  ${BOXES[item.status]} ${visible(oneLine(item.content, 300))}`
    if (item.status === 'completed') return style.dim(text)
    return item.status === 'in_progress' ? style.bold(text) : text
  })
}
