import { createHash } from 'node:crypto'
import type { MemoryScope, MemoryStore } from '../app.ts'
import { HarnessError } from '../core/errors.ts'
import type { ClientMethods, MemoryScopeInfo } from '../core/protocol.ts'

/** A whole file travels in one request; the store's own budgets are far below this. */
const MAX_CONTENT_CHARS = 256 * 1024
const SCOPES: readonly MemoryScope[] = ['user', 'project']

type MemoryMethod = 'memory/list' | 'memory/read' | 'memory/write' | 'memory/delete'
type Result<M extends MemoryMethod> = ClientMethods[M]['result']

function invalid(message: string): HarnessError {
  return new HarnessError('invalid_params', message)
}

function revisionOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

interface Target {
  scope: MemoryScope
  topic?: string
}

/** Scope and topic of a request; like the memory tool, it takes no path and no field it does not know. */
function target(params: Record<string, unknown>, allowed: readonly string[]): Target {
  for (const key of Object.keys(params)) {
    if (!allowed.includes(key)) throw invalid(`Unknown field ${JSON.stringify(key.slice(0, 40))}.`)
  }
  const { scope, topic } = params
  if (scope !== 'user' && scope !== 'project') throw invalid('"scope" must be "user" or "project".')
  if (topic !== undefined && typeof topic !== 'string') throw invalid('"topic" must be a string.')
  return { scope, ...(topic !== undefined ? { topic } : {}) }
}

function expected(params: Record<string, unknown>): string | null | undefined {
  const { ifRevision } = params
  if (ifRevision === undefined || ifRevision === null) return ifRevision
  if (typeof ifRevision !== 'string' || !/^[0-9a-f]{64}$/.test(ifRevision)) {
    throw invalid('"ifRevision" must be a revision returned by memory/read, or null.')
  }
  return ifRevision
}

function checkRevision(store: MemoryStore, where: Target, want: string | null | undefined): void {
  if (want === undefined) return
  const now = store.read(where.scope, where.topic)
  if ((now === undefined ? null : revisionOf(now)) === want) return
  throw new HarnessError(
    'memory_conflict',
    now === undefined
      ? 'The file was deleted in the meantime. Nothing was changed.'
      : 'The file was changed in the meantime. Nothing was changed; read it again.',
  )
}

function scopeInfo(store: MemoryStore, scope: MemoryScope): MemoryScopeInfo {
  try {
    const summary = store.summary(scope)
    return {
      scope,
      dir: summary.dir,
      index: store.read(scope) !== undefined,
      indexLines: summary.indexLines,
      indexTokens: summary.indexTokens,
      budget: summary.budget,
      topics: summary.topics,
      problems: store.problems(scope),
    }
  } catch (error) {
    // One unreadable scope (a directory replaced by a link, a file without read permission)
    // must not hide the other: the failure is reported as a problem of this scope.
    return {
      scope,
      dir: store.dir(scope),
      index: false,
      indexLines: 0,
      indexTokens: 0,
      budget: { lines: 0, tokens: 0 },
      topics: [],
      problems: [error instanceof Error ? error.message : String(error)],
    }
  }
}

/** The `memory/*` requests over the store the `/memory` commands use: same budgets, same checks. */
export function memoryMethods(store: MemoryStore): {
  [M in MemoryMethod]: (params: Record<string, unknown>) => Result<M>
} {
  return {
    'memory/list'(params) {
      if (Object.keys(params).length > 0) throw invalid('memory/list takes no parameters.')
      return { scopes: SCOPES.map((scope) => scopeInfo(store, scope)) }
    },
    'memory/read'(params) {
      const where = target(params, ['scope', 'topic'])
      const content = store.read(where.scope, where.topic)
      if (content === undefined) return { content: null, revision: null }
      return { content, revision: revisionOf(content) }
    },
    'memory/write'(params) {
      const where = target(params, ['scope', 'topic', 'content', 'ifRevision'])
      const { content } = params
      if (typeof content !== 'string' || content.length > MAX_CONTENT_CHARS) {
        throw invalid(`"content" must be a string of at most ${MAX_CONTENT_CHARS} characters.`)
      }
      const want = expected(params)
      // Refuses a bad topic name and bad content before the revision is looked at.
      store.planWrite(where.scope, where.topic, content)
      checkRevision(store, where, want)
      return { revision: revisionOf(store.write(where.scope, where.topic, content).after) }
    },
    'memory/delete'(params) {
      const where = target(params, ['scope', 'topic', 'ifRevision'])
      checkRevision(store, where, expected(params))
      return { deleted: store.remove(where.scope, where.topic) }
    },
  }
}
