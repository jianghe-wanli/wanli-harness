import { readFileSync, statSync } from 'node:fs'
import { asObject, defineTool, requireString } from '../../core/tool.ts'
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
import { diffStats, invisibleChange, truncateDiff, unifiedDiff } from './diff.ts'
import { MovedError, readVerified } from './handle.ts'
import { freshnessError } from './state.ts'
import { decodeText, encodeText, isBinary, plural, splitLines, toCrlf, usesCrlf } from './text.ts'

export const PREVIEW_DIFF_LINES = 80
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024

interface WriteArgs {
  path: string
  content: string
}

/** Bytes to store for `content`, keeping the BOM and CRLF style of the file it replaces. */
function encodeLike(content: string, previous: Uint8Array | undefined): Buffer {
  if (previous === undefined || isBinary(previous)) return Buffer.from(content, 'utf8')
  const old = decodeText(previous)
  return encodeText(usesCrlf(old.text) ? toCrlf(content) : content, old.bom)
}

function previewFor(shown: string, content: string, previous: Uint8Array | undefined): string {
  if (previous === undefined) {
    const diff = unifiedDiff('', content, { oldLabel: '/dev/null', newLabel: `b/${shown}` })
    return diff === '' ? `Create empty file ${shown}` : truncateDiff(diff, PREVIEW_DIFF_LINES)
  }
  if (isBinary(previous)) {
    return `Replace binary file ${shown} (${previous.length} bytes) with ${plural(splitLines(content).length, 'line')} of text.`
  }
  const before = decodeText(previous).text
  const next = decodeText(encodeLike(content, previous)).text
  const diff = unifiedDiff(before, next, { oldLabel: `a/${shown}`, newLabel: `b/${shown}` })
  if (diff !== '') return truncateDiff(diff, PREVIEW_DIFF_LINES)
  const change = invisibleChange(before, next)
  return change === undefined
    ? `No changes to ${shown}`
    : `No line of ${shown} changes, but ${change}.`
}

export function createWriteTool(env: FsEnv): Tool {
  return defineTool<WriteArgs>({
    spec: {
      name: 'write',
      description:
        'Create a file or replace its whole content. Creates missing parent directories. ' +
        'To overwrite an existing file you must have read it in this session and it must not ' +
        'have changed since. Prefer edit for small changes to existing files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path; relative paths resolve from the cwd.' },
          content: { type: 'string', description: 'Complete new content of the file.' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
    parse(raw) {
      const args = asObject(raw)
      return { path: requireString(args, 'path'), content: requireString(args, 'content') }
    },
    permissions(args, ctx) {
      const { path, shown } = target(env, args.path, ctx)
      if (
        wouldOnlyAsk(ctx, 'write', path) &&
        unreadRefusal(env, ctx, { path, shown }, { verb: 'write', maxBytes: MAX_FILE_BYTES }) !==
          undefined
      ) {
        return []
      }
      let preview: string
      try {
        const stats = statSync(path, { throwIfNoEntry: false })
        if (stats === undefined) preview = previewFor(shown, args.content, undefined)
        else if (!stats.isFile() || stats.size > MAX_PREVIEW_BYTES) {
          preview = `Replace ${shown} (${stats.size} bytes); no diff preview available.`
        } else {
          const bytes = readFileSync(path)
          // Content the session has not read must not reach the log through a preview.
          preview =
            env.tracker.check(ctx.sessionId, path, bytes) === 'fresh'
              ? previewFor(shown, args.content, bytes)
              : `Replace ${shown} (${stats.size} bytes); no diff preview because the file was not read or has changed.`
        }
      } catch {
        preview = `Write ${shown}; the current content could not be read for a diff.`
      }
      return [{ kind: 'write', tool: 'write', path, preview }]
    },
    refusal(args, ctx) {
      const { path, shown } = target(env, args.path, ctx)
      return boundRefusal(env, ctx, { path, shown }, { verb: 'write', maxBytes: MAX_FILE_BYTES })
    },
    async execute(args, ctx) {
      const { path, shown } = target(env, args.path, ctx)
      if (!stillAuthorised(ctx, 'write', 'write', path)) {
        const refusal = wouldOnlyAsk(ctx, 'write', path)
          ? unreadRefusal(env, ctx, { path, shown }, { verb: 'write', maxBytes: MAX_FILE_BYTES })
          : undefined
        return refusal === undefined ? movedTarget(shown) : fail(refusal)
      }
      return withPathLock(path, async () => {
        let previous: Buffer | undefined
        try {
          const found = await readVerified(path, MAX_FILE_BYTES)
          if (found.kind === 'directory') {
            return fail(`${shown} is a directory. Pass the path of a file inside it.`)
          }
          if (found.kind === 'special') {
            return fail(`${shown} is not a regular file and cannot be written.`)
          }
          if (found.kind === 'large') {
            return fail(
              `${shown} is too large to overwrite safely (${found.size} bytes). Use bash.`,
            )
          }
          previous = found.bytes
        } catch (error) {
          if (error instanceof MovedError || !isNotFound(error)) return fsFailure(error, shown)
        }

        if (previous !== undefined) {
          const freshness = env.tracker.check(ctx.sessionId, path, previous)
          if (freshness !== 'fresh') return fail(freshnessError(freshness, shown, 'write'))
        }

        const bytes = encodeLike(args.content, previous)
        if (previous !== undefined && previous.equals(bytes)) {
          return ok(`${shown} already has this content; nothing written.`)
        }
        try {
          await writeFileAtomic(path, bytes)
        } catch (error) {
          return fsFailure(error, shown)
        }
        env.tracker.record(ctx.sessionId, path, bytes)

        const lineCount = plural(splitLines(args.content).length, 'line')
        if (previous === undefined) return ok(`Created ${shown} (${lineCount}).`)
        if (isBinary(previous)) return ok(`Replaced ${shown} (${lineCount}).`)
        const stats = diffStats(decodeText(previous).text, decodeText(bytes).text)
        return ok(`Updated ${shown} (${lineCount}; +${stats.added} -${stats.removed}).`)
      })
    },
  })
}
