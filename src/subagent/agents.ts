import { constants } from 'node:fs'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { errorMessage } from '../core/errors.ts'
import { hostPathFlavour, isPathUnder, realpathExisting } from '../core/paths.ts'

/** A subagent type a person defined in a file. See docs/architecture.md#subagent. */
export interface AgentDefinition {
  name: string
  /** One line, shown to the calling model in the description of the `task` tool. */
  description: string
  /** The body of the file: added to the system prompt of the subagent. May be empty. */
  prompt: string
  /** Names of the tools the subagent may be given; absent means every tool a `general` subagent has. */
  tools?: string[]
  /** Model name on the configured provider; absent means the configured model. */
  model?: string
  scope: 'user' | 'project'
  /** Absolute path of the file. */
  path: string
}

export interface AgentDefinitions {
  /** User definitions, then project ones, each sorted by name. */
  agents: AgentDefinition[]
  warnings: string[]
}

export interface AgentDefinitionsOptions {
  /** Harness state root: definitions of the user are in `<home>/agents`. */
  home: string
  /** Definitions of the project are in `<projectRoot>/.wanli/agents`. */
  projectRoot: string
}

/** Names of the agents that are built in and cannot be defined. */
export const BUILT_IN_AGENTS: readonly string[] = ['general', 'explore']

export const MAX_AGENT_DEFINITIONS = 50
const MAX_FILE_BYTES = 64 * 1024
export const MAX_AGENT_PROMPT_BYTES = 32 * 1024
const MAX_NAME_CHARS = 64
const MAX_DESCRIPTION_CHARS = 1024
const MAX_TOOLS = 200
const MAX_TOOL_NAME_CHARS = 128
const MAX_MODEL_CHARS = 200
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/
const FRONTMATTER = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/

/**
 * Reads the subagent definitions of the user and of the project. A file that
 * cannot be read or is not valid is left out with a warning, never run with
 * defaults. A project is untrusted: its definition cannot take the name of a
 * built-in agent or of a definition of the user.
 */
export async function loadAgentDefinitions(
  options: AgentDefinitionsOptions,
): Promise<AgentDefinitions> {
  const sources = [
    { dir: join(options.home, 'agents'), scope: 'user' as const },
    { dir: join(options.projectRoot, '.wanli', 'agents'), scope: 'project' as const },
  ]
  const warnings: string[] = []
  const byName = new Map<string, AgentDefinition>()

  for (const source of sources) {
    const confineTo = source.scope === 'project' ? options.projectRoot : undefined
    for (const entry of await listDefinitionFiles(source.dir, confineTo, warnings)) {
      const path = join(source.dir, entry)
      const skip = (why: string): void => {
        warnings.push(`Subagent definition ${path}: skipped, ${why}`)
      }
      const read = await readDefinitionFile(path, confineTo)
      if ('problem' in read) {
        skip(read.problem)
        continue
      }
      const parsed = parseAgentDefinition(read.content, entry.slice(0, -'.md'.length))
      if ('problem' in parsed) {
        skip(parsed.problem)
        continue
      }
      if (BUILT_IN_AGENTS.includes(parsed.name)) {
        skip(`"${parsed.name}" is a built-in agent and cannot be redefined`)
        continue
      }
      const earlier = byName.get(parsed.name)
      if (earlier !== undefined) {
        skip(`the name "${parsed.name}" is already used by ${earlier.path}`)
        continue
      }
      if (byName.size >= MAX_AGENT_DEFINITIONS) {
        skip(`there are more than ${MAX_AGENT_DEFINITIONS} definitions`)
        continue
      }
      byName.set(parsed.name, { ...parsed, scope: source.scope, path })
    }
  }
  return { agents: [...byName.values()], warnings }
}

/** With `confineTo`, a directory whose real place is outside it is not looked into: listing it already reaches there. */
async function listDefinitionFiles(
  dir: string,
  confineTo: string | undefined,
  warnings: string[],
): Promise<string[]> {
  try {
    if (confineTo !== undefined) {
      const real = await realPathOf(dir)
      if (!isPathUnder(real, await realPathOf(confineTo))) {
        warnings.push(`Subagent definitions in ${dir}: skipped, it links outside the project`)
        return []
      }
    }
    const entries = await readdir(dir)
    return entries.filter((name) => name.endsWith('.md') && name.length > '.md'.length).sort()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      warnings.push(`Subagent definitions in ${dir}: skipped, ${errorMessage(error)}`)
    }
    return []
  }
}

/**
 * The whole text of a definition. With `confineTo`, a file whose real place is
 * outside that directory is refused: a repository must not pull another file
 * of the user into a prompt through a link.
 */
async function readDefinitionFile(
  path: string,
  confineTo: string | undefined,
): Promise<{ content: string } | { problem: string }> {
  try {
    const real = await realPathOf(path)
    if (confineTo !== undefined && !isPathUnder(real, await realPathOf(confineTo))) {
      return { problem: 'it links outside the project' }
    }
    // Checked before opening: opening a FIFO would block until a writer appears.
    if (!(await stat(real)).isFile()) return { problem: 'not a regular file' }
    // The path may have been swapped since: O_NOFOLLOW refuses a link, and the handle is checked again.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    const handle = await open(real, flags)
    try {
      const stats = await handle.stat()
      if (!stats.isFile()) return { problem: 'not a regular file' }
      if (stats.size > MAX_FILE_BYTES) {
        return { problem: `larger than ${MAX_FILE_BYTES} bytes` }
      }
      const buffer = Buffer.alloc(stats.size)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      const content = buffer.subarray(0, bytesRead).toString('utf8')
      return { content: content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n') }
    } finally {
      await handle.close()
    }
  } catch (error) {
    return { problem: errorMessage(error) }
  }
}

/** On Windows links are followed by hand, so that one leading to a share is refused, not opened. */
async function realPathOf(path: string): Promise<string> {
  return hostPathFlavour() === 'win32' ? realpathExisting(path) : realpath(path)
}

/** Reads one definition: YAML frontmatter, then the prompt. `fileName` is the name when the frontmatter gives none. */
export function parseAgentDefinition(
  text: string,
  fileName: string,
):
  | Pick<AgentDefinition, 'name' | 'description' | 'prompt' | 'tools' | 'model'>
  | { problem: string } {
  const match = FRONTMATTER.exec(text)
  if (match === null) return { problem: 'no YAML frontmatter delimited by "---" lines' }
  let data: unknown
  try {
    data = parseYaml(match[1] ?? '')
  } catch (error) {
    return { problem: `invalid YAML frontmatter (${firstLine(errorMessage(error))})` }
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { problem: 'frontmatter must be a mapping with "description"' }
  }
  const fields = data as Record<string, unknown>

  const name = fields.name ?? fileName
  if (typeof name !== 'string' || name.length > MAX_NAME_CHARS || !NAME_PATTERN.test(name)) {
    return {
      problem: `the name must be at most ${MAX_NAME_CHARS} characters of a-z, 0-9, "-" and "_", starting with a letter or digit`,
    }
  }

  if (typeof fields.description !== 'string' || fields.description.trim() === '') {
    return { problem: 'frontmatter "description" must be a non-empty string' }
  }
  // One line: it is put into a list the calling model reads.
  const description = fields.description.replace(/\s+/g, ' ').trim()
  if (description.length > MAX_DESCRIPTION_CHARS) {
    return { problem: `"description" is longer than ${MAX_DESCRIPTION_CHARS} characters` }
  }

  let tools: string[] | undefined
  if (fields.tools !== undefined) {
    // Present but not usable: skipped, since falling back to every tool would widen what was asked for.
    const listed = fields.tools
    if (
      !Array.isArray(listed) ||
      listed.length > MAX_TOOLS ||
      !listed.every(
        (tool): tool is string =>
          typeof tool === 'string' && tool !== '' && tool.length <= MAX_TOOL_NAME_CHARS,
      )
    ) {
      return { problem: '"tools" must be a list of tool names' }
    }
    tools = [...new Set(listed)]
  }

  let model: string | undefined
  if (fields.model !== undefined) {
    if (
      typeof fields.model !== 'string' ||
      fields.model === '' ||
      fields.model.length > MAX_MODEL_CHARS ||
      /[\s\p{Cc}]/u.test(fields.model)
    ) {
      return { problem: '"model" must be a model name without spaces' }
    }
    model = fields.model
  }

  const prompt = text.slice(match[0].length).trim()
  if (Buffer.byteLength(prompt) > MAX_AGENT_PROMPT_BYTES) {
    return { problem: `the prompt is larger than ${MAX_AGENT_PROMPT_BYTES} bytes` }
  }
  return {
    name,
    description,
    prompt,
    ...(tools !== undefined ? { tools } : {}),
    ...(model !== undefined ? { model } : {}),
  }
}

function firstLine(text: string): string {
  return text.split('\n', 1)[0] ?? ''
}
