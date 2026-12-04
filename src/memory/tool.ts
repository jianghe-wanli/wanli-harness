import { ToolInputError } from '../core/errors.ts'
import { asObject, defineTool, optionalString, requireString } from '../core/tool.ts'
import type { PermissionRequest, Tool, ToolResult } from '../core/types.ts'
import { memoryDiff } from './diff.ts'
import {
  INDEX_FILE,
  MEMORY_LIMITS,
  MemoryError,
  type MemoryScope,
  type MemoryStore,
} from './store.ts'

export const MEMORY_TOOL_NAME = 'memory'

type MemoryAction = 'read' | 'write' | 'delete'

interface MemoryArgs {
  action: MemoryAction
  scope: MemoryScope
  topic?: string
  content?: string
}

const DESCRIPTION = `Reads and changes long-term memory: Markdown notes kept outside the project that later sessions start with.
- scope "project" is for facts about this project, "user" for preferences that hold in every project.
- Without "topic" the action applies to ${INDEX_FILE}, the short file every new session sees (user: ${MEMORY_LIMITS.indexLines.user} lines, project: ${MEMORY_LIMITS.indexLines.project} lines). With "topic" it applies to one longer note, listed in new sessions by its first line and read on demand.
- "write" replaces the whole file with "content": read it first and send the full new text. "delete" removes the file.
- Save only what the user asked you to remember or a durable fact that will matter later. Never save secrets, credentials or anything about permissions.
- The user approves every write and delete. Changes show up in new sessions, not in this one.`

function fail(content: string): ToolResult {
  return { content, isError: true }
}

function oneOf<T extends string>(value: string, allowed: readonly T[], field: string): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new ToolInputError(`"${field}" must be one of: ${allowed.join(', ')}.`)
  }
  return value as T
}

function name(args: MemoryArgs): string {
  return args.topic === undefined
    ? `${args.scope} ${INDEX_FILE}`
    : `${args.scope} topic "${args.topic}"`
}

/** The `memory` tool. See docs/architecture.md#memory. */
export interface MemoryToolOptions {
  /** Whether a session working in `cwd` belongs to the project the store keeps memory for. Absent: every session does. */
  ownsProject?: (cwd: string) => boolean
}

const ARGUMENTS = ['action', 'scope', 'topic', 'content']

export function createMemoryTool(store: MemoryStore, options: MemoryToolOptions = {}): Tool {
  /** What an approval prompt shows for a change; undefined when the change cannot be planned. */
  function preview(args: MemoryArgs): string | undefined {
    try {
      const before = store.read(args.scope, args.topic) ?? ''
      const after =
        args.action === 'delete'
          ? ''
          : store.planWrite(args.scope, args.topic, args.content ?? '').after
      const diff = memoryDiff(name(args), before, after)
      if (diff === '') return undefined
      // A remembered answer never covers user memory, so say so where the choice is made.
      return args.scope === 'user'
        ? `User memory applies to every project; each change to it is asked about.\n${diff}`
        : diff
    } catch (error) {
      // Execute reports why the change cannot be made.
      if (error instanceof MemoryError) return undefined
      throw error
    }
  }

  return defineTool<MemoryArgs>({
    spec: {
      name: MEMORY_TOOL_NAME,
      description: DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'write', 'delete'] },
          scope: { type: 'string', enum: ['user', 'project'] },
          topic: {
            type: 'string',
            description: `Topic name: lower-case letters, digits and "-". Leave out for ${INDEX_FILE}.`,
          },
          content: { type: 'string', description: 'The full new text of the file, for "write".' },
        },
        required: ['action', 'scope'],
        additionalProperties: false,
      },
    },
    parse(raw) {
      const input = asObject(raw)
      // An argument that is dropped would turn a call into another one: `path` instead of `topic` would hit MEMORY.md.
      for (const key of Object.keys(input)) {
        if (!ARGUMENTS.includes(key)) {
          throw new ToolInputError(
            `Unknown argument "${key}". Use "topic" to name a topic file; the tool takes no path.`,
          )
        }
      }
      if ('topic' in input && typeof input['topic'] !== 'string') {
        throw new ToolInputError(`"topic" must be a string. Leave it out for ${INDEX_FILE}.`)
      }
      const action = oneOf(requireString(input, 'action'), ['read', 'write', 'delete'], 'action')
      const scope = oneOf(requireString(input, 'scope'), ['user', 'project'], 'scope')
      const topic = optionalString(input, 'topic')
      const content = optionalString(input, 'content')
      if (action === 'write' && content === undefined) {
        throw new ToolInputError('"content" is required for "write".')
      }
      // Checks the topic name before any permission request is built from it.
      if (topic !== undefined) store.file(scope, topic)
      return {
        action,
        scope,
        ...(topic !== undefined ? { topic } : {}),
        ...(action === 'write' && content !== undefined ? { content } : {}),
      }
    },
    permissions(args, ctx): PermissionRequest[] {
      // A session resumed from another directory keeps that project's prompt; this store is not its project's.
      if (args.scope === 'project' && options.ownsProject?.(ctx.cwd) === false) {
        throw new ToolInputError(
          `This session was created in another project (${ctx.cwd}), so project memory is not available in it. Tell the user to start wanli in that directory, or use scope "user".`,
        )
      }
      const path = store.file(args.scope, args.topic)
      if (args.action === 'read') return [{ kind: 'read', tool: MEMORY_TOOL_NAME, path }]
      const shown = preview(args)
      return [
        {
          kind: 'write',
          tool: MEMORY_TOOL_NAME,
          path,
          ...(shown !== undefined ? { preview: shown } : {}),
        },
      ]
    },
    async execute(args): Promise<ToolResult> {
      try {
        if (args.action === 'read') {
          const content = store.read(args.scope, args.topic)
          if (content === undefined) {
            return fail(
              `The ${name(args)} does not exist. The topics that exist are listed in the system prompt.`,
            )
          }
          if (Buffer.byteLength(content, 'utf8') <= MEMORY_LIMITS.topicBytes) return { content }
          const cut = Buffer.from(content, 'utf8').subarray(0, MEMORY_LIMITS.topicBytes)
          return {
            content: `${cut.toString('utf8')}\n[cut: the file is larger than ${MEMORY_LIMITS.topicBytes} bytes]`,
          }
        }
        if (args.action === 'delete') {
          return store.remove(args.scope, args.topic)
            ? { content: `Deleted the ${name(args)}. New sessions will no longer see it.` }
            : fail(`The ${name(args)} does not exist, so nothing was deleted.`)
        }
        const change = store.write(args.scope, args.topic, args.content ?? '')
        return {
          content:
            change.before === change.after
              ? `The ${name(args)} already had this content.`
              : `Saved the ${name(args)}. New sessions will see it; this session's system prompt is unchanged.`,
        }
      } catch (error) {
        if (error instanceof MemoryError) return fail(error.message)
        throw error
      }
    },
  })
}
