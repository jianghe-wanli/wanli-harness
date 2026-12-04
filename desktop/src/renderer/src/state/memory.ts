import type { MemoryScopeName } from '../../../../../src/core/protocol.ts'
import type { PermissionRequest, PermissionVerdict } from '../../../../../src/core/types.ts'

export const SCOPE_NAME: Record<MemoryScopeName, string> = { user: '用户级', project: '项目级' }

export interface MemoryAsk {
  /** Known only when the kernel's verdict names it; absent, the request is treated as the stricter user scope. */
  scope?: MemoryScopeName
  /** `MEMORY.md` or `topics/<name>.md`. */
  file: string
}

/**
 * What a request of the model's `memory` tool is about, for the approval
 * card. The path lies outside the project, so the file is named from its
 * last segments; the scope comes from the verdict the permission engine
 * wrote, never from guessing at the path.
 */
export function memoryAsk(
  request: PermissionRequest,
  verdict: PermissionVerdict,
): MemoryAsk | undefined {
  if (request.tool !== 'memory' || (request.kind !== 'write' && request.kind !== 'read')) {
    return undefined
  }
  const parts = request.path.replaceAll('\\', '/').split('/')
  const name = parts.at(-1) ?? ''
  const file = parts.at(-2) === 'topics' ? `topics/${name}` : name
  const scope = /: (user|project) memory \(/.exec(verdict.reason)?.[1] as
    MemoryScopeName | undefined
  return { ...(scope !== undefined ? { scope } : {}), file }
}

/** A name the kernel accepts for a topic file. */
export function isTopicName(text: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(text)
}
