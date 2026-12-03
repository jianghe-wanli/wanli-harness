import { stat, lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import picomatch from 'picomatch'
import { ToolInputError } from '../../core/errors.ts'
import { asObject, defineTool, optionalString, requireString } from '../../core/tool.ts'
import type { Tool } from '../../core/types.ts'
import {
  describeFsError,
  fail,
  hiddenNote,
  ok,
  target,
  visibleUnder,
  movedTarget,
  stillAuthorised,
  type FsEnv,
} from './common.ts'
import { displayPath, globOptions, globPattern } from './paths.ts'
import { walkFiles, type WalkState } from './walk.ts'

export const MAX_GLOB_RESULTS = 200
const MAX_WALK_ENTRIES = 200_000

interface GlobArgs {
  pattern: string
  path: string
}

export function createGlobTool(env: FsEnv): Tool {
  return defineTool<GlobArgs>({
    spec: {
      name: 'glob',
      description:
        'Find files by glob pattern, newest first. Patterns are relative to path and use ' +
        '"**" to cross directories: "**/*.ts" finds TypeScript files at any depth, "*.ts" ' +
        'only directly in path. Skips files ignored by .gitignore, and hidden files unless ' +
        `the pattern names them (".github/**"). Returns at most ${MAX_GLOB_RESULTS} paths.`,
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern, e.g. "src/**/*.test.ts".' },
          path: { type: 'string', description: 'Directory to search. Default: the cwd.' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
    parse(raw) {
      const args = asObject(raw)
      const pattern = globPattern(requireString(args, 'pattern')).replace(/^\.\//, '')
      if (pattern.trim() === '') throw new ToolInputError('"pattern" must not be empty.')
      if (pattern.startsWith('/') || pattern.startsWith('~') || isAbsolute(pattern)) {
        throw new ToolInputError(
          '"pattern" must be relative. Put the directory in "path" and the rest in "pattern".',
        )
      }
      return { pattern, path: optionalString(args, 'path') ?? '.' }
    },
    permissions(args, ctx) {
      return [{ kind: 'read', tool: 'glob', path: target(env, args.path, ctx).path }]
    },
    async execute(args, ctx) {
      const { path: root, shown } = target(env, args.path, ctx)
      if (!stillAuthorised(ctx, 'read', 'glob', root)) return movedTarget(shown)
      try {
        const stats = await stat(root)
        if (!stats.isDirectory()) {
          return fail(`${shown} is not a directory. Pass a directory as path.`)
        }
      } catch (error) {
        return fail(describeFsError(error, shown))
      }

      let matches: (rel: string) => boolean
      try {
        matches = picomatch(args.pattern, { dot: false, ...globOptions() })
      } catch (error) {
        return fail(`Invalid glob pattern "${args.pattern}": ${String(error)}. Fix the pattern.`)
      }

      const state: WalkState = { truncated: false }
      const found: Array<{ path: string; mtimeMs: number }> = []
      const walk = walkFiles(
        {
          root,
          projectRoot: env.projectRoot,
          includeHidden: /(^|\/)\./.test(args.pattern),
          includeSymlinks: true,
          signal: ctx.signal,
          maxEntries: MAX_WALK_ENTRIES,
        },
        state,
      )
      const visible = visibleUnder(ctx, 'glob')
      let hidden = 0
      for await (const entry of walk) {
        if (!matches(entry.rel)) continue
        if (!visible(entry.path)) {
          hidden += 1
          continue
        }
        const stats = await lstat(entry.path).catch(() => undefined)
        if (stats !== undefined) found.push({ path: entry.path, mtimeMs: stats.mtimeMs })
      }

      const notes: string[] = []
      if (hidden > 0) notes.push(hiddenNote(hidden))
      if (state.truncated) {
        notes.push(
          `[Stopped after scanning ${MAX_WALK_ENTRIES} files; results are incomplete. ` +
            `Search a narrower path.]`,
        )
      }
      if (found.length === 0) {
        return ok(
          [
            `No files match "${args.pattern}" in ${shown}. ` +
              `Check the pattern; use "**/" to match at any depth.`,
            ...notes,
          ].join('\n'),
        )
      }
      found.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : 1))
      if (found.length > MAX_GLOB_RESULTS) {
        notes.push(
          `[Showing the ${MAX_GLOB_RESULTS} most recently modified of ${found.length} matches. ` +
            `Use a narrower pattern or path to see the rest.]`,
        )
      }
      const lines = found.slice(0, MAX_GLOB_RESULTS).map((file) => displayPath(file.path, ctx.cwd))
      return ok([...lines, ...(notes.length > 0 ? ['', ...notes] : [])].join('\n'))
    },
  })
}
