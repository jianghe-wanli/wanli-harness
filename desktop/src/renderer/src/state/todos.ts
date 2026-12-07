/**
 * The todo list the model keeps with the `todo` tool. Mirrors `parseTodos` and
 * `currentTodos` in `src/tools/todo/index.ts`: the list is the arguments of the
 * last `todo` call of the log that succeeded.
 */

export const TODO_TOOL_NAME = 'todo'

/** How the user message begins that the harness logs to repeat the list after a compaction. */
export const TODO_NOTE_HEAD = '[Todo list after compaction]'

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface TodoItem {
  content: string
  status: TodoStatus
}

const MAX_ITEMS = 50
const MAX_CONTENT_CHARS = 300

/** The list a call's arguments hold; `undefined` when the tool would refuse them. */
export function parseTodoArgs(raw: string): TodoItem[] | undefined {
  let args: unknown
  try {
    args = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  if (Object.keys(args).some((key) => key !== 'todos')) return undefined
  const list: unknown = (args as { todos?: unknown }).todos
  if (!Array.isArray(list) || list.length > MAX_ITEMS) return undefined
  const todos: TodoItem[] = []
  for (const each of list as unknown[]) {
    if (typeof each !== 'object' || each === null || Array.isArray(each)) return undefined
    if (Object.keys(each).some((key) => key !== 'content' && key !== 'status')) return undefined
    const { content, status } = each as { content?: unknown; status?: unknown }
    if (typeof content !== 'string' || content.trim() === '') return undefined
    if (content.length > MAX_CONTENT_CHARS) return undefined
    if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') return undefined
    todos.push({ content: content.replace(/\s+/g, ' ').trim(), status })
  }
  if (todos.filter((item) => item.status === 'in_progress').length > 1) return undefined
  return todos
}

export function todosDone(todos: readonly TodoItem[]): number {
  return todos.filter((item) => item.status === 'completed').length
}
