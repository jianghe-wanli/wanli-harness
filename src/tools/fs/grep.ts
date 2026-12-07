import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { dirname, resolve as resolvePath } from 'node:path'
import { createInterface } from 'node:readline'
import picomatch from 'picomatch'
import { ToolInputError } from '../../core/errors.ts'
import {
  asObject,
  defineTool,
  optionalBoolean,
  optionalInteger,
  optionalString,
  requireString,
} from '../../core/tool.ts'
import type { Tool, ToolResult } from '../../core/types.ts'
import {
  describeFsError,
  fsFailure,
  fail,
  hiddenNote,
  ok,
  target,
  throwIfAborted,
  visibleUnder,
  movedTarget,
  stillAuthorised,
  type FsEnv,
} from './common.ts'
import { readVerified } from './handle.ts'
import { displayPath, globOptions, globPattern } from './paths.ts'
import { clipLine, decodeText, isBinary, MAX_OUTPUT_CHARS, splitLines } from './text.ts'
import { walkFiles, type WalkState } from './walk.ts'

const MODES = ['content', 'files_with_matches', 'count'] as const
type Mode = (typeof MODES)[number]

export const DEFAULT_GREP_LIMIT = 100
export const MAX_GREP_LIMIT = 1000
const MAX_CONTEXT = 20
const MAX_GREP_LINE_CHARS = 300
const MAX_JS_FILE_BYTES = 8 * 1024 * 1024
const MAX_WALK_ENTRIES = 200_000

interface GrepArgs {
  pattern: string
  path: string
  glob: string | undefined
  mode: Mode
  ignoreCase: boolean
  context: number
  limit: number
}

interface Line {
  number: number
  text: string
  isMatch: boolean
}

interface FileHits {
  path: string
  lines: Line[]
  matchCount: number
}

interface Search {
  files: FileHits[]
  /** True when more results exist than `limit` allows. */
  truncated: boolean
  notes: string[]
  error?: string
}

interface SearchInput {
  args: GrepArgs
  root: string
  rootIsFile: boolean
  projectRoot: string
  signal: AbortSignal
  /** False for files whose content must not be shown. */
  visible: (path: string) => boolean
}

/** Collects hits and enforces the result limit for both search back ends. */
class Collector {
  readonly files: FileHits[] = []
  truncated = false
  /** Files with hits that were left out. */
  hidden = 0
  #matches = 0
  readonly #args: GrepArgs
  readonly #visible: (path: string) => boolean
  readonly #discarded = new WeakSet<FileHits>()

  constructor(input: SearchInput) {
    this.#args = input.args
    this.#visible = input.visible
  }

  /** Returns `undefined` once the limit is reached; the caller should stop. */
  open(path: string): FileHits | undefined {
    if (!this.#visible(path)) {
      this.hidden += 1
      const discarded: FileHits = { path, lines: [], matchCount: 0 }
      this.#discarded.add(discarded)
      return discarded
    }
    if (this.#args.mode !== 'content' && this.files.length >= this.#args.limit) {
      this.truncated = true
      return undefined
    }
    const file: FileHits = { path, lines: [], matchCount: 0 }
    this.files.push(file)
    return file
  }

  /** Returns false once the limit is reached; the caller should stop. */
  add(file: FileHits, line: Line): boolean {
    if (this.#discarded.has(file)) return true
    if (this.#args.mode !== 'content') {
      if (line.isMatch) file.matchCount += 1
      return true
    }
    if (line.isMatch) {
      if (this.#matches >= this.#args.limit) {
        this.truncated = true
        return false
      }
      this.#matches += 1
      file.matchCount += 1
    }
    file.lines.push(line)
    return true
  }
}

function rgArguments(input: SearchInput): string[] {
  const { args } = input
  return [
    '--json',
    '--no-config',
    '--no-require-git',
    '--sort',
    'path',
    ...(args.ignoreCase ? ['--ignore-case'] : []),
    ...(args.mode === 'content' && args.context > 0 ? ['--context', String(args.context)] : []),
    ...(args.mode === 'files_with_matches' ? ['--max-count', '1'] : []),
    ...(args.glob !== undefined ? ['--glob', args.glob] : []),
    ...(args.glob !== undefined && globOptions().nocase ? ['--glob-case-insensitive'] : []),
    '--regexp',
    args.pattern,
    '--',
    input.rootIsFile ? input.root : '.',
  ]
}

interface RgEvent {
  type?: string
  data?: {
    path?: { text?: string; bytes?: string }
    lines?: { text?: string; bytes?: string }
    line_number?: number
  }
}

function rgText(value: { text?: string; bytes?: string } | undefined): string {
  if (value?.text !== undefined) return value.text
  return value?.bytes === undefined ? '' : Buffer.from(value.bytes, 'base64').toString('utf8')
}

/** Resolves `undefined` when the ripgrep binary cannot be started. */
function searchWithRg(rgPath: string, input: SearchInput): Promise<Search | undefined> {
  return new Promise((resolve, reject) => {
    const collector = new Collector(input)
    // ripgrep matches --glob relative to its working directory.
    const searchDir = input.rootIsFile ? dirname(input.root) : input.root
    const child = spawn(rgPath, rgArguments(input), {
      cwd: searchDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    let stopped = false
    let current: FileHits | undefined
    const stop = (): void => {
      stopped = true
      child.kill()
    }
    const onAbort = (): void => stop()
    input.signal.addEventListener('abort', onAbort, { once: true })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 4000) stderr += chunk
    })

    createInterface({ input: child.stdout }).on('line', (raw) => {
      if (stopped) return
      let event: RgEvent
      try {
        event = JSON.parse(raw) as RgEvent
      } catch {
        return
      }
      if (event.type === 'begin') {
        current = collector.open(resolvePath(searchDir, rgText(event.data?.path)))
        if (current === undefined) stop()
      } else if ((event.type === 'match' || event.type === 'context') && current !== undefined) {
        const line: Line = {
          number: event.data?.line_number ?? 0,
          text: rgText(event.data?.lines).replace(/\r?\n$/, ''),
          isMatch: event.type === 'match',
        }
        if (!collector.add(current, line)) stop()
      }
    })

    child.on('error', (error: NodeJS.ErrnoException) => {
      input.signal.removeEventListener('abort', onAbort)
      if (error.code === 'ENOENT' || error.code === 'EACCES') resolve(undefined)
      else reject(error)
    })
    child.on('close', (code) => {
      input.signal.removeEventListener('abort', onAbort)
      if (input.signal.aborted) return reject(new Error('Aborted.'))
      const search: Search = { files: collector.files, truncated: collector.truncated, notes: [] }
      if (collector.hidden > 0) search.notes.push(hiddenNote(collector.hidden))
      if (!stopped && code !== 0 && code !== 1) {
        const detail = stderr.trim() || `ripgrep exited with code ${String(code)}`
        if (collector.files.length === 0) search.error = detail
        else search.notes.push(`[Some files could not be searched: ${detail.split('\n')[0]}]`)
      }
      resolve(search)
    })
  })
}

async function searchWithJs(input: SearchInput): Promise<Search> {
  const { args } = input
  const collector = new Collector(input)
  const search: Search = { files: collector.files, truncated: false, notes: [] }

  let regex: RegExp
  try {
    const inlineIgnoreCase = args.pattern.startsWith('(?i)')
    regex = new RegExp(
      inlineIgnoreCase ? args.pattern.slice(4) : args.pattern,
      args.ignoreCase || inlineIgnoreCase ? 'i' : '',
    )
  } catch (error) {
    search.error = error instanceof Error ? error.message : String(error)
    return search
  }

  let globMatches: ((rel: string) => boolean) | undefined
  if (args.glob !== undefined) {
    try {
      globMatches = picomatch(args.glob, {
        dot: true,
        basename: !args.glob.includes('/'),
        ...globOptions(),
      })
    } catch (error) {
      search.error = `invalid glob "${args.glob}": ${String(error)}`
      return search
    }
  }

  const state: WalkState = { truncated: false }
  let tooLarge = 0

  const searchFile = async (path: string): Promise<boolean> => {
    let bytes: Buffer
    try {
      const found = await readVerified(path, MAX_JS_FILE_BYTES)
      if (found.kind === 'large') {
        tooLarge += 1
        return true
      }
      if (found.kind !== 'file') return true
      bytes = found.bytes
    } catch (error) {
      if (input.rootIsFile) throw error
      return true
    }
    if (isBinary(bytes)) return true

    const lines = splitLines(decodeText(bytes).text)
    const hits = lines.flatMap((line, index) => (regex.test(line) ? [index] : []))
    if (hits.length === 0) return true
    const file = collector.open(path)
    if (file === undefined) return false

    const context = args.mode === 'content' ? args.context : 0
    const isHit = new Set(hits)
    let printedUpTo = -1
    for (const hit of hits) {
      const from = Math.max(printedUpTo + 1, hit - context)
      for (let index = from; index <= hit; index += 1) {
        const line = { number: index + 1, text: lines[index]!, isMatch: isHit.has(index) }
        if (!collector.add(file, line)) return false
      }
      printedUpTo = hit
      const to = Math.min(lines.length - 1, hit + context)
      for (let index = hit + 1; index <= to && !isHit.has(index); index += 1) {
        collector.add(file, { number: index + 1, text: lines[index]!, isMatch: false })
        printedUpTo = index
      }
    }
    return true
  }

  if (input.rootIsFile) {
    await searchFile(input.root)
  } else {
    const walk = walkFiles(
      {
        root: input.root,
        projectRoot: input.projectRoot,
        includeHidden: false,
        includeSymlinks: false,
        signal: input.signal,
        maxEntries: MAX_WALK_ENTRIES,
      },
      state,
    )
    for await (const entry of walk) {
      throwIfAborted(input.signal)
      if (globMatches !== undefined && !globMatches(entry.rel)) continue
      if (!(await searchFile(entry.path))) break
    }
  }

  search.truncated = collector.truncated
  if (collector.hidden > 0) search.notes.push(hiddenNote(collector.hidden))
  if (state.truncated) {
    search.notes.push(
      `[Stopped after scanning ${MAX_WALK_ENTRIES} files; results are incomplete. ` +
        `Search a narrower path.]`,
    )
  }
  if (tooLarge > 0) {
    search.notes.push(
      `[Skipped ${tooLarge} file(s) larger than ${MAX_JS_FILE_BYTES} bytes; use bash to search them.]`,
    )
  }
  return search
}

function format(search: Search, args: GrepArgs, cwd: string): ToolResult {
  const files = search.files.filter((file) => file.matchCount > 0)
  const notes = [...search.notes]
  if (files.length === 0) {
    return ok(['No matches found.', ...notes].join('\n'))
  }

  const out: string[] = []
  let chars = 0
  let clipped = false
  const push = (line: string): boolean => {
    if (chars + line.length + 1 > MAX_OUTPUT_CHARS) {
      clipped = true
      return false
    }
    out.push(line)
    chars += line.length + 1
    return true
  }

  outer: for (const file of files) {
    const shown = displayPath(file.path, cwd)
    if (args.mode === 'files_with_matches') {
      if (!push(shown)) break
    } else if (args.mode === 'count') {
      if (!push(`${shown}:${file.matchCount}`)) break
    } else {
      let previous: number | undefined
      for (const line of file.lines) {
        const gap = previous === undefined ? out.length > 0 : line.number !== previous + 1
        if (args.context > 0 && gap && !push('--')) break outer
        const mark = line.isMatch ? ':' : '-'
        const text = clipLine(line.text, MAX_GREP_LINE_CHARS)
        if (!push(`${shown}${mark}${line.number}${mark}${text}`)) break outer
        previous = line.number
      }
    }
  }

  if (search.truncated || clipped) {
    const unit = args.mode === 'content' ? 'matching lines' : 'files'
    const reason = clipped ? 'Output size limit reached' : `Stopped at ${args.limit} ${unit}`
    notes.push(
      `[${reason}; more results exist. Narrow the pattern, path or glob` +
        (clipped ? '.]' : `, or raise limit (max ${MAX_GREP_LIMIT}).]`),
    )
  }
  return ok([...out, ...(notes.length > 0 ? ['', ...notes] : [])].join('\n'))
}

export function createGrepTool(env: FsEnv): Tool {
  let rgPath = env.rgPath

  return defineTool<GrepArgs>({
    spec: {
      name: 'grep',
      description:
        'Search file contents with a regular expression (ripgrep syntax). Searches a file or ' +
        'a directory tree, skipping binary files, hidden files and files ignored by ' +
        '.gitignore. output_mode "content" (default) prints path:line:text, ' +
        '"files_with_matches" prints paths, "count" prints path:matching-line-count. ' +
        'Escape regex metacharacters to search for literal text.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression to search for.' },
          path: { type: 'string', description: 'File or directory to search. Default: the cwd.' },
          glob: {
            type: 'string',
            description: 'Only search files matching this glob, e.g. "*.ts" or "src/**/*.md".',
          },
          output_mode: { type: 'string', enum: [...MODES], description: 'Default "content".' },
          case_insensitive: { type: 'boolean', description: 'Ignore case. Default false.' },
          context: {
            type: 'integer',
            description: `Lines to show before and after each match in content mode (0-${MAX_CONTEXT}). Default 0.`,
          },
          limit: {
            type: 'integer',
            description:
              `Maximum matching lines (content) or files (other modes). ` +
              `Default ${DEFAULT_GREP_LIMIT}, max ${MAX_GREP_LIMIT}.`,
          },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
    parse(raw) {
      const args = asObject(raw)
      const pattern = requireString(args, 'pattern')
      if (pattern === '') throw new ToolInputError('"pattern" must not be empty.')
      const mode = optionalString(args, 'output_mode') ?? 'content'
      if (!MODES.some((known) => known === mode)) {
        throw new ToolInputError(`"output_mode" must be one of: ${MODES.join(', ')}.`)
      }
      const context = optionalInteger(args, 'context') ?? 0
      if (context < 0 || context > MAX_CONTEXT) {
        throw new ToolInputError(`"context" must be between 0 and ${MAX_CONTEXT}.`)
      }
      const limit = optionalInteger(args, 'limit') ?? DEFAULT_GREP_LIMIT
      if (limit < 1 || limit > MAX_GREP_LIMIT) {
        throw new ToolInputError(`"limit" must be between 1 and ${MAX_GREP_LIMIT}.`)
      }
      const glob = optionalString(args, 'glob')
      return {
        pattern,
        path: optionalString(args, 'path') ?? '.',
        glob: glob === undefined || glob === '' ? undefined : globPattern(glob),
        mode: mode as Mode,
        ignoreCase: optionalBoolean(args, 'case_insensitive') ?? false,
        context,
        limit,
      }
    },
    permissions(args, ctx) {
      return [{ kind: 'read', tool: 'grep', path: target(env, args.path, ctx).path }]
    },
    async execute(args, ctx) {
      const { path: root, shown } = target(env, args.path, ctx)
      if (!stillAuthorised(ctx, 'read', 'grep', root)) return movedTarget(shown)
      let rootIsFile: boolean
      try {
        const stats = await stat(root)
        rootIsFile = stats.isFile()
        if (!rootIsFile && !stats.isDirectory()) {
          return fail(`${shown} is not a file or directory. Pass a file or directory as path.`)
        }
      } catch (error) {
        return fail(describeFsError(error, shown))
      }

      const input: SearchInput = {
        args,
        root,
        rootIsFile,
        projectRoot: env.projectRoot,
        signal: ctx.signal,
        visible: rootIsFile ? () => true : visibleUnder(ctx, 'grep'),
      }
      let search = rgPath === undefined ? undefined : await searchWithRg(rgPath, input)
      let engine = 'ripgrep'
      if (search === undefined) {
        rgPath = undefined
        engine = 'JavaScript'
        try {
          search = await searchWithJs(input)
        } catch (error) {
          if (ctx.signal.aborted) throw error
          return fsFailure(error, shown)
        }
      }
      if (search.error !== undefined) {
        return fail(
          `grep failed: ${search.error}\n` +
            `Fix the pattern (${engine} regex syntax); escape characters such as ( [ { . to ` +
            `match them literally.`,
        )
      }
      return format(search, args, ctx.cwd)
    },
  })
}
