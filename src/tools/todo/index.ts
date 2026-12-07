import type { PermissionRule } from '../../core/config.ts'
import { ToolInputError } from '../../core/errors.ts'
import { asObject, defineTool } from '../../core/tool.ts'
import type { Compactor, SessionEvent, Tool, ToolCall } from '../../core/types.ts'

export const TODO_TOOL_NAME = 'todo'

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface TodoItem {
  content: string
  status: TodoStatus
}

export const TODO_LIMITS = { items: 50, contentChars: 300 } as const

const STATUSES: readonly TodoStatus[] = ['pending', 'in_progress', 'completed']

/** How the user message begins that repeats the list after a compaction summarised it away. */
export const TODO_NOTE_HEAD = '[Todo list after compaction]'

const DESCRIPTION = `Keeps your task list for this session; the user sees it. Send the whole list every time: it replaces the previous one.
- Use it for work with three or more steps, or when the user gives several tasks. Skip it for a single simple step.
- Write the list before you start. Keep exactly one item "in_progress" while you work, and mark an item "completed" as soon as it is done, not in batches.
- Add steps you discover, and drop the ones that no longer apply. An empty list clears it.
- It only records the plan: it runs nothing and asks nobody.`

const ITEM_FIELDS = ['content', 'status']

// An item is one line: the list is logged again in a user message after a compaction, where a
// blank line followed by a marker (such as a plan-mode note) would be read as the harness's own.
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function parseItem(raw: unknown, index: number): TodoItem {
  const at = `"todos[${index}]"`
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ToolInputError(`${at} must be an object with "content" and "status".`)
  }
  const item = raw as Record<string, unknown>
  const unknown = Object.keys(item).find((key) => !ITEM_FIELDS.includes(key))
  if (unknown !== undefined) {
    throw new ToolInputError(`${at} has an unknown field "${unknown.slice(0, 40)}".`)
  }
  const { content, status } = item
  if (typeof content !== 'string' || content.trim() === '') {
    throw new ToolInputError(`${at}.content must be a non-empty string.`)
  }
  if (content.length > TODO_LIMITS.contentChars) {
    throw new ToolInputError(
      `${at}.content is ${content.length} characters; keep an item to ${TODO_LIMITS.contentChars}.`,
    )
  }
  if (typeof status !== 'string' || !(STATUSES as readonly string[]).includes(status)) {
    throw new ToolInputError(`${at}.status must be one of: ${STATUSES.join(', ')}.`)
  }
  return { content: oneLine(content), status: status as TodoStatus }
}

/** Validates the arguments of a `todo` call. Throws `ToolInputError` saying what to fix. */
export function parseTodos(raw: unknown): TodoItem[] {
  const args = asObject(raw)
  const unknown = Object.keys(args).find((key) => key !== 'todos')
  if (unknown !== undefined) {
    throw new ToolInputError(`Unknown argument "${unknown.slice(0, 40)}"; send only "todos".`)
  }
  if (!Array.isArray(args.todos)) throw new ToolInputError('"todos" must be an array of items.')
  if (args.todos.length > TODO_LIMITS.items) {
    throw new ToolInputError(
      `"todos" has ${args.todos.length} items; keep the list to ${TODO_LIMITS.items} by merging steps.`,
    )
  }
  const todos = args.todos.map(parseItem)
  const active = todos.filter((item) => item.status === 'in_progress').length
  if (active > 1) {
    throw new ToolInputError(
      `${active} items are "in_progress"; keep at most one and send the list again.`,
    )
  }
  return todos
}

const MARKS: Record<TodoStatus, string> = { pending: '[ ]', in_progress: '[~]', completed: '[x]' }

/** The list as the model reads it back: one line per item. */
export function formatTodos(todos: readonly TodoItem[]): string {
  return todos.map((item) => `${MARKS[item.status]} ${item.content}`).join('\n')
}

function summary(todos: readonly TodoItem[]): string {
  if (todos.length === 0) return 'Todo list cleared.'
  const done = todos.filter((item) => item.status === 'completed').length
  const head = `Todo list updated: ${done} of ${todos.length} completed.`
  const rest =
    done === todos.length
      ? 'Every item is completed.'
      : todos.some((item) => item.status === 'in_progress')
        ? 'Continue with the item in progress.'
        : 'No item is in progress: mark the one you work on next.'
  return `${head} ${rest}\n${formatTodos(todos)}`
}

/** The `todo` tool. It holds no state: the list is what the session log says (`currentTodos`). */
export function createTodoTool(): Tool {
  return defineTool<TodoItem[]>({
    spec: {
      name: TODO_TOOL_NAME,
      description: DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            description: 'The whole list, in order.',
            maxItems: TODO_LIMITS.items,
            items: {
              type: 'object',
              properties: {
                content: {
                  type: 'string',
                  description: 'What to do, as a short imperative phrase.',
                },
                status: { type: 'string', enum: STATUSES },
              },
              required: ['content', 'status'],
              additionalProperties: false,
            },
          },
        },
        required: ['todos'],
        additionalProperties: false,
      },
    },
    parse: parseTodos,
    permissions: () => [],
    execute: async (todos) => ({ content: summary(todos) }),
  })
}

/** The list a `todo` call asks for; `undefined` for another tool's call or arguments the tool refuses. */
export function todosOfCall(call: ToolCall): TodoItem[] | undefined {
  if (call.name !== TODO_TOOL_NAME) return undefined
  try {
    return parseTodos(JSON.parse(call.arguments))
  } catch {
    return undefined
  }
}

/**
 * True when the rules deny every call of the tool. It asks for no permission, so there is no
 * request for a rule to deny: the tool is withheld instead. As in the permission engine the
 * last matching rule wins, and a rule of the project file only tightens.
 */
export function todoDenied(rules: readonly PermissionRule[]): boolean {
  let denied = false
  for (const rule of rules) {
    if (rule.tool !== TODO_TOOL_NAME || rule.kind !== undefined || rule.match.trim() !== '**') {
      continue
    }
    if (rule.action === 'deny') denied = true
    // Only an allow lifts a deny: the tool cannot ask, so an `ask` rule must not open it.
    else if (rule.action === 'allow' && rule.fromProject !== true) denied = false
  }
  return denied
}

export interface TodoState {
  todos: TodoItem[]
  /** `seq` of the assistant message whose call set the list. */
  seq: number
}

/**
 * The list of a session: the arguments of the last `todo` call that
 * succeeded. `undefined` when the log has none. Calls that failed, and the
 * lists of other tools that happen to share the name, change nothing.
 */
export function currentTodos(events: readonly SessionEvent[]): TodoState | undefined {
  const calls = new Map<string, TodoState>()
  let current: TodoState | undefined
  for (const event of events) {
    if (event.type !== 'message') continue
    const { message } = event
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) {
        const todos = todosOfCall(call)
        if (todos !== undefined) calls.set(call.id, { todos, seq: event.seq })
      }
    } else if (message.role === 'tool' && message.name === TODO_TOOL_NAME) {
      const state = calls.get(message.toolCallId)
      calls.delete(message.toolCallId)
      if (state !== undefined && message.isError !== true) current = state
    }
  }
  return current
}

/** The user message that gives the list back to the model once a summary replaced the call that set it. */
export function todoNote(todos: readonly TodoItem[]): string {
  return [
    `${TODO_NOTE_HEAD} Older history was summarised. This is your todo list as you last set it; it is still current:`,
    formatTodos(todos),
    'Carry on from it, and keep it up to date with the todo tool.',
  ].join('\n')
}

/**
 * A compactor that keeps the todo list in front of the model: when a
 * compaction leaves the call that set the list outside the kept tail and
 * items are still open, the list is logged again as a user message.
 */
export function keepTodosAcrossCompaction(compactor: Compactor): Compactor {
  return {
    shouldCompact: (input) => compactor.shouldCompact(input),
    async compact(input) {
      const event = await compactor.compact(input)
      if (event?.type !== 'compaction') return event
      const state = currentTodos(input.session.events())
      if (state === undefined || state.seq >= event.firstKeptSeq) return event
      if (state.todos.every((item) => item.status === 'completed')) return event
      await input.session.append({
        type: 'message',
        message: { role: 'user', content: todoNote(state.todos) },
      })
      return event
    },
  }
}
