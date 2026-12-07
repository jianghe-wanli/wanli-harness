import { readFileSync, statSync } from 'node:fs'
import { ToolInputError } from '../../core/errors.ts'
import { asObject, defineTool, optionalBoolean, requireString } from '../../core/tool.ts'
import type { Tool } from '../../core/types.ts'
import { withPathLock, writeFileAtomic } from './atomic.ts'
import {
  describeFsError,
  fail,
  fsFailure,
  isNotFound,
  MAX_FILE_BYTES,
  ok,
  target,
  movedTarget,
  stillAuthorised,
  boundRefusal,
  unreadRefusal,
  wouldOnlyAsk,
  type FsEnv,
} from './common.ts'
import { invisibleChange, truncateDiff, unifiedDiff } from './diff.ts'
import { readVerified } from './handle.ts'
import { planEdit, type EditPlan } from './match.ts'
import { freshnessError } from './state.ts'
import { decodeText, encodeText, isBinary, plural } from './text.ts'
import { PREVIEW_DIFF_LINES } from './write.ts'

const RESULT_DIFF_LINES = 40
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024

interface EditArgs {
  path: string
  oldString: string
  newString: string
  replaceAll: boolean
}

function diffOf(shown: string, before: string, after: string, context: number): string {
  const diff = unifiedDiff(before, after, {
    oldLabel: `a/${shown}`,
    newLabel: `b/${shown}`,
    context,
  })
  if (diff !== '') return diff
  const change = invisibleChange(before, after)
  return change === undefined ? '' : `No line of ${shown} changes, but ${change}.`
}

export function createEditTool(env: FsEnv): Tool {
  const plan = (text: string, shown: string, args: EditArgs): EditPlan =>
    planEdit(text, shown, args.oldString, args.newString, args.replaceAll)

  return defineTool<EditArgs>({
    spec: {
      name: 'edit',
      description:
        'Replace text in an existing file. old_string must match the file content exactly, ' +
        'including indentation, and must identify one place unless replace_all is true; ' +
        'include enough surrounding lines to make it unique. Never include the line-number ' +
        'prefixes from read output. You must have read the file in this session. ' +
        'Returns a diff of the change.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path; relative paths resolve from the cwd.' },
          old_string: { type: 'string', description: 'Exact text to replace. Must not be empty.' },
          new_string: { type: 'string', description: 'Text to put in its place.' },
          replace_all: {
            type: 'boolean',
            description: 'Replace every exact match instead of requiring one. Default false.',
          },
        },
        required: ['path', 'old_string', 'new_string'],
        additionalProperties: false,
      },
    },
    parse(raw) {
      const args = asObject(raw)
      const oldString = requireString(args, 'old_string')
      const newString = requireString(args, 'new_string')
      if (oldString === '') {
        throw new ToolInputError(
          '"old_string" must not be empty. Use write to create a file or replace all of it.',
        )
      }
      if (oldString === newString) {
        throw new ToolInputError('"old_string" and "new_string" are identical; nothing to change.')
      }
      return {
        path: requireString(args, 'path'),
        oldString,
        newString,
        replaceAll: optionalBoolean(args, 'replace_all') ?? false,
      }
    },
    permissions(args, ctx) {
      const { path, shown } = target(env, args.path, ctx)
      if (
        wouldOnlyAsk(ctx, 'edit', path) &&
        unreadRefusal(env, ctx, { path, shown }, { verb: 'edit', maxBytes: MAX_FILE_BYTES }) !==
          undefined
      ) {
        return []
      }
      let preview: string | undefined
      try {
        const stats = statSync(path, { throwIfNoEntry: false })
        if (stats !== undefined && stats.isFile() && stats.size <= MAX_PREVIEW_BYTES) {
          const bytes = readFileSync(path)
          if (!isBinary(bytes) && env.tracker.check(ctx.sessionId, path, bytes) === 'fresh') {
            const before = decodeText(bytes).text
            const planned = plan(before, shown, args)
            if (planned.ok) {
              preview = truncateDiff(diffOf(shown, before, planned.text, 3), PREVIEW_DIFF_LINES)
            }
          }
        }
      } catch {
        // No preview: execute reports why the file cannot be edited.
      }
      return [{ kind: 'write', tool: 'edit', path, ...(preview !== undefined ? { preview } : {}) }]
    },
    refusal(args, ctx) {
      const { path, shown } = target(env, args.path, ctx)
      return boundRefusal(env, ctx, { path, shown }, { verb: 'edit', maxBytes: MAX_FILE_BYTES })
    },
    async execute(args, ctx) {
      const { path, shown } = target(env, args.path, ctx)
      if (!stillAuthorised(ctx, 'write', 'edit', path)) {
        const refusal = wouldOnlyAsk(ctx, 'edit', path)
          ? unreadRefusal(env, ctx, { path, shown }, { verb: 'edit', maxBytes: MAX_FILE_BYTES })
          : undefined
        return refusal === undefined ? movedTarget(shown) : fail(refusal)
      }
      return withPathLock(path, async () => {
        let bytes: Buffer
        try {
          const found = await readVerified(path, MAX_FILE_BYTES)
          if (found.kind === 'directory') return fail(describeFsError({ code: 'EISDIR' }, shown))
          if (found.kind === 'special') {
            return fail(`${shown} is not a regular file and cannot be edited.`)
          }
          if (found.kind === 'large') {
            return fail(
              `${shown} is too large to edit (${found.size} bytes). Use bash (sed, perl).`,
            )
          }
          bytes = found.bytes
        } catch (error) {
          if (isNotFound(error)) {
            return fail(
              `${shown} does not exist. Use write to create it, or glob to find the file.`,
            )
          }
          return fsFailure(error, shown)
        }
        if (isBinary(bytes)) return fail(`${shown} is a binary file and cannot be edited as text.`)

        const freshness = env.tracker.check(ctx.sessionId, path, bytes)
        if (freshness !== 'fresh') return fail(freshnessError(freshness, shown, 'edit'))

        const decoded = decodeText(bytes)
        if (!decoded.validUtf8) {
          return fail(
            `${shown} is not valid UTF-8, so editing it as text would corrupt it. ` +
              `Use bash to change it.`,
          )
        }

        const planned = plan(decoded.text, shown, args)
        if (!planned.ok) return fail(planned.message)
        if (planned.text === decoded.text) {
          return fail(`The edit would not change ${shown}. Check old_string and new_string.`)
        }

        const next = encodeText(planned.text, decoded.bom)
        try {
          await writeFileAtomic(path, next)
        } catch (error) {
          return fsFailure(error, shown)
        }
        env.tracker.record(ctx.sessionId, path, next)

        const diff = truncateDiff(diffOf(shown, decoded.text, planned.text, 2), RESULT_DIFF_LINES)
        const note =
          planned.fuzzy === undefined
            ? ''
            : `\nNote: old_string did not match exactly; it matched one place after ignoring ` +
              `differences up to ${planned.fuzzy}. Check that the diff is what you intended.`
        return ok(
          `Edited ${shown} (${plural(planned.replacements, 'replacement')}).${note}\n${diff}`,
        )
      })
    },
  })
}
