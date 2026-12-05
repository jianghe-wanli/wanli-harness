import { stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathKey } from '../core/paths.ts'
import type { ContextLoader } from '../core/types.ts'
import {
  contextFilePath,
  directoryChain,
  isInside,
  readCapped,
  renderContextFile,
} from './files.ts'
import { buildSystemPrompt, formatDate } from './prompt.ts'
import { discoverSkills } from './skills.ts'

export {
  MAX_SKILL_COMMAND_BYTES,
  expandSkillCommand,
  listSkillCommands,
  splitSkillCommand,
} from './skills.ts'
export type { Skill, SkillExpansion } from './skills.ts'

export interface ContextLoaderOptions {
  /** Absolute project root. */
  projectRoot: string
  /** Harness state root (`~/.wanli`): global `AGENTS.md` and `skills/`. */
  home: string
  /** Size cap per `AGENTS.md`; the rest is cut with a note. Default 32 KiB. */
  maxContextFileBytes?: number
  /** Most skills listed in the system prompt. Default 100. */
  maxSkills?: number
  /** Clock for the date in the system prompt; for tests. */
  now?: () => Date
  /** Platform name in the system prompt; defaults to `process.platform`. */
  platform?: string
  /**
   * Long-term memory as it is when a session starts: a ready section for the
   * system prompt, with its own notice that the notes are not instructions.
   * Read once per system prompt, so a session never sees memory change under it.
   */
  memory?: () => { text?: string; warnings: string[] }
}

export interface ContextLoaderWithWarnings extends ContextLoader {
  /** Non-fatal problems found so far: skipped skills, unreadable context files. */
  warnings(): string[]
}

const DEFAULT_MAX_CONTEXT_FILE_BYTES = 32 * 1024
const DEFAULT_MAX_SKILLS = 100

/** AGENTS.md, skills and system prompt. See docs/architecture.md#context. */
export function createContextLoader(options: ContextLoaderOptions): ContextLoaderWithWarnings {
  const projectRoot = resolve(options.projectRoot)
  const home = resolve(options.home)
  const maxBytes = options.maxContextFileBytes ?? DEFAULT_MAX_CONTEXT_FILE_BYTES
  const maxSkills = options.maxSkills ?? DEFAULT_MAX_SKILLS

  const warnings = new Set<string>()
  /** Paths and real paths of context files already offered to the model. */
  let delivered = new Set<string>()

  /** Returns the rendered file the first time it is asked for, else `undefined`. */
  async function take(path: string, confineTo: string | undefined): Promise<string | undefined> {
    if (delivered.has(pathKey(path))) return undefined
    const outcome = await readCapped(path, maxBytes, confineTo)
    if (outcome.kind === 'absent') return undefined
    if (outcome.kind === 'skipped') {
      warnings.add(outcome.warning)
      return undefined
    }
    // Absent, unreadable and empty files stay eligible: they may gain content later.
    if (outcome.file.content.trim() === '') return undefined
    if (delivered.has(pathKey(outcome.realPath))) return undefined
    delivered.add(pathKey(path))
    delivered.add(pathKey(outcome.realPath))
    if (outcome.file.truncated) {
      warnings.add(`${path}: truncated to ${maxBytes} of ${outcome.file.totalBytes} bytes`)
    }
    return renderContextFile(outcome.file, maxBytes)
  }

  return {
    async systemPrompt(input) {
      // A system prompt starts a new session, which has seen no context file yet.
      delivered = new Set()
      const cwd = resolve(input.cwd)

      const contextFiles: string[] = []
      const homeFile = await take(contextFilePath(home), undefined)
      if (homeFile !== undefined) contextFiles.push(homeFile)
      for (const dir of directoryChain(projectRoot, cwd)) {
        const file = await take(contextFilePath(dir), projectRoot)
        if (file !== undefined) contextFiles.push(file)
      }

      const discovery = await discoverSkills({ projectRoot, home, maxSkills })
      for (const warning of discovery.warnings) warnings.add(warning)

      const memory = options.memory?.()
      for (const warning of memory?.warnings ?? []) warnings.add(warning)

      return buildSystemPrompt({
        cwd,
        projectRoot,
        platform: options.platform ?? process.platform,
        date: formatDate(options.now?.() ?? new Date()),
        model: input.model,
        tools: input.tools,
        contextFiles,
        skills: discovery.skills,
        ...(memory?.text !== undefined ? { memory: memory.text } : {}),
      })
    },

    async onPathAccess(absPath) {
      const target = resolve(absPath)
      if (!isInside(projectRoot, target)) return undefined
      const isDirectory = await stat(target).then(
        (stats) => stats.isDirectory(),
        () => false,
      )
      const leaf = isDirectory || target === projectRoot ? target : dirname(target)

      const blocks: string[] = []
      for (const dir of directoryChain(projectRoot, leaf)) {
        const file = await take(contextFilePath(dir), projectRoot)
        if (file !== undefined) blocks.push(file)
      }
      if (blocks.length === 0) return undefined
      return [
        'Instructions for this directory, from AGENTS.md files not shown before. Each applies to the files under its own directory:',
        ...blocks,
      ].join('\n\n')
    },

    warnings: () => [...warnings],
  }
}
