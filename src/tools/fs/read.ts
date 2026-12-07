import { ToolInputError } from '../../core/errors.ts'
import { asObject, defineTool, optionalInteger, requireString } from '../../core/tool.ts'
import type { Tool } from '../../core/types.ts'
import {
  describeFsError,
  fail,
  fsFailure,
  MAX_FILE_BYTES,
  movedTarget,
  ok,
  stillAuthorised,
  target,
  type FsEnv,
} from './common.ts'
import { readVerified } from './handle.ts'
import { clipLine, decodeText, isBinary, MAX_OUTPUT_CHARS, splitLines } from './text.ts'

export const DEFAULT_READ_LINES = 2000
export const MAX_READ_LINE_CHARS = 2000

interface ReadArgs {
  path: string
  offset: number
  limit: number
}

export function createReadTool(env: FsEnv): Tool {
  return defineTool<ReadArgs>({
    spec: {
      name: 'read',
      description:
        `Read a text file. Returns lines prefixed with their line number and a tab. ` +
        `Returns at most ${DEFAULT_READ_LINES} lines per call; pass offset and limit to page ` +
        `through longer files. Read a file before you edit or overwrite it.`,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path; relative paths resolve from the cwd.' },
          offset: { type: 'integer', description: 'First line to return, 1-based. Default 1.' },
          limit: {
            type: 'integer',
            description: `Maximum lines to return. Default ${DEFAULT_READ_LINES}.`,
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    parse(raw) {
      const args = asObject(raw)
      const offset = optionalInteger(args, 'offset') ?? 1
      const limit = optionalInteger(args, 'limit') ?? DEFAULT_READ_LINES
      if (offset < 1) throw new ToolInputError('"offset" must be 1 or greater.')
      if (limit < 1) throw new ToolInputError('"limit" must be 1 or greater.')
      return { path: requireString(args, 'path'), offset, limit }
    },
    permissions(args, ctx) {
      return [{ kind: 'read', tool: 'read', path: target(env, args.path, ctx).path }]
    },
    async execute(args, ctx) {
      const { path, shown } = target(env, args.path, ctx)
      if (!stillAuthorised(ctx, 'read', 'read', path)) return movedTarget(shown)
      let bytes: Buffer
      try {
        const found = await readVerified(path, MAX_FILE_BYTES, ctx.signal)
        if (found.kind === 'directory') return fail(describeFsError({ code: 'EISDIR' }, shown))
        if (found.kind === 'special') {
          return fail(`${shown} is not a regular file. Use bash if you need to inspect it.`)
        }
        if (found.kind === 'large') {
          return fail(
            `${shown} is too large to read (${found.size} bytes). ` +
              `Use grep to find the relevant lines, or bash (head, tail, sed -n) to view a slice.`,
          )
        }
        bytes = found.bytes
      } catch (error) {
        if (ctx.signal.aborted) throw error
        return fsFailure(error, shown)
      }
      if (isBinary(bytes)) {
        return fail(
          `${shown} is a binary file (${bytes.length} bytes) and cannot be shown as text. ` +
            `Use bash (file, xxd, strings) if you need to inspect it.`,
        )
      }

      const decoded = decodeText(bytes)
      const lines = splitLines(decoded.text)
      if (lines.length === 0) {
        env.tracker.record(ctx.sessionId, path, bytes)
        return ok(`[${shown} is empty.]`)
      }
      if (args.offset > lines.length) {
        return fail(
          `offset ${args.offset} is past the end of ${shown}, which has ${lines.length} lines. ` +
            `Use an offset between 1 and ${lines.length}.`,
        )
      }

      env.tracker.record(ctx.sessionId, path, bytes)
      const out: string[] = []
      let chars = 0
      let next = args.offset
      const end = Math.min(lines.length, args.offset - 1 + args.limit)
      for (; next <= end; next += 1) {
        const line = `${next}\t${clipLine(lines[next - 1]!, MAX_READ_LINE_CHARS)}`
        if (out.length > 0 && chars + line.length + 1 > MAX_OUTPUT_CHARS) break
        out.push(line)
        chars += line.length + 1
      }

      const notes: string[] = []
      if (next <= lines.length) {
        notes.push(
          `[Showing lines ${args.offset}-${next - 1} of ${lines.length}. ` +
            `Call read with offset=${next} to continue.]`,
        )
      }
      if (!decoded.validUtf8) {
        notes.push(
          '[This file is not valid UTF-8; undecodable bytes are shown as \uFFFD. edit will refuse it.]',
        )
      }
      return ok([...out, ...(notes.length > 0 ? ['', ...notes] : [])].join('\n'))
    },
  })
}
