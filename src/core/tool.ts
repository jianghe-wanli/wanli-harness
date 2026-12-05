import { ToolInputError } from './errors.ts'
import type { PermissionRequest, Tool, ToolContext, ToolResult, ToolSpec } from './types.ts'

export interface ToolDefinition<A> {
  spec: ToolSpec
  parse(raw: unknown): A
  permissions(args: A, ctx: ToolContext): PermissionRequest[]
  refusal?(args: A, ctx: ToolContext): string | undefined
  concurrent?(args: A): boolean
  execute(args: A, ctx: ToolContext): Promise<ToolResult>
}

/** Erases the argument type so tools of different shapes share one registry. */
export function defineTool<A>(definition: ToolDefinition<A>): Tool {
  return {
    spec: definition.spec,
    parse: (raw) => definition.parse(raw),
    permissions: (args, ctx) => definition.permissions(args as A, ctx),
    ...(definition.refusal !== undefined
      ? { refusal: (args, ctx) => definition.refusal?.(args as A, ctx) }
      : {}),
    ...(definition.concurrent !== undefined
      ? { concurrent: (args) => definition.concurrent?.(args as A) === true }
      : {}),
    execute: (args, ctx) => definition.execute(args as A, ctx),
  }
}

export class ToolRegistry {
  readonly #tools = new Map<string, Tool>()

  constructor(tools: Iterable<Tool> = []) {
    for (const tool of tools) this.register(tool)
  }

  register(tool: Tool): void {
    if (this.#tools.has(tool.spec.name)) {
      throw new Error(`Duplicate tool name: ${tool.spec.name}`)
    }
    this.#tools.set(tool.spec.name, tool)
  }

  /** Takes a tool out, for tools whose source can withdraw them (MCP). False when there was none. */
  unregister(name: string): boolean {
    return this.#tools.delete(name)
  }

  get(name: string): Tool | undefined {
    return this.#tools.get(name)
  }

  specs(): ToolSpec[] {
    return [...this.#tools.values()].map((tool) => tool.spec)
  }
}

// Argument helpers shared by tool implementations.

export function asObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ToolInputError('Arguments must be a JSON object.')
  }
  return raw as Record<string, unknown>
}

export function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string') throw new ToolInputError(`"${key}" must be a string.`)
  return value
}

export function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new ToolInputError(`"${key}" must be a string.`)
  return value
}

export function optionalInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ToolInputError(`"${key}" must be an integer.`)
  }
  return value
}

export function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new ToolInputError(`"${key}" must be a boolean.`)
  return value
}
