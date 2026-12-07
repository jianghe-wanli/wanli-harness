import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { removeTempDir } from '../testing/temp.ts'
import {
  loadAgentDefinitions,
  MAX_AGENT_DEFINITIONS,
  MAX_AGENT_PROMPT_BYTES,
  parseAgentDefinition,
} from './agents.ts'

let base: string
let home: string
let projectRoot: string

const define = (dir: string, file: string, text: string): void => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), text)
}
const userDir = (): string => join(home, 'agents')
const projectDir = (): string => join(projectRoot, '.wanli', 'agents')
const load = () => loadAgentDefinitions({ home, projectRoot })

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'wanli-agents-'))
  home = join(base, 'home')
  projectRoot = join(base, 'project')
  mkdirSync(home)
  mkdirSync(projectRoot)
})

afterEach(() => {
  removeTempDir(base)
})

describe('a subagent definition', () => {
  it('has a description, a prompt and optionally a name, tools and a model', () => {
    const text =
      '---\nname: reviewer\ndescription: |\n  Reviews a diff.\n  Use after a change.\ntools: [read, grep, read]\nmodel: small-model\n---\n\nYou review code.\n'
    expect(parseAgentDefinition(text, 'file-name')).toEqual({
      name: 'reviewer',
      description: 'Reviews a diff. Use after a change.',
      prompt: 'You review code.',
      tools: ['read', 'grep'],
      model: 'small-model',
    })
  })

  it('takes its name from the file and every tool when it lists none', () => {
    expect(parseAgentDefinition('---\ndescription: Plans.\n---\n', 'planner')).toEqual({
      name: 'planner',
      description: 'Plans.',
      prompt: '',
    })
  })

  it.each([
    ['no frontmatter', 'You review code.'],
    ['frontmatter that is not YAML', '---\ndescription: [\n---\n'],
    ['frontmatter that is a list', '---\n- a\n---\n'],
    ['no description', '---\nname: a\n---\n'],
    ['an upper-case name', '---\nname: Reviewer\ndescription: d\n---\n'],
    ['a name with a space', '---\nname: "a b"\ndescription: d\n---\n'],
    ['a name that is not text', '---\nname: 3\ndescription: d\n---\n'],
    ['a name that is too long', `---\nname: ${'a'.repeat(65)}\ndescription: d\n---\n`],
    ['a description that is too long', `---\ndescription: ${'d'.repeat(1025)}\n---\n`],
    ['tools that are not a list', '---\ndescription: d\ntools: read\n---\n'],
    ['tools left empty', '---\ndescription: d\ntools:\n---\n'],
    ['a tool that is not a name', '---\ndescription: d\ntools: [read, 3]\n---\n'],
    ['a model with a space', '---\ndescription: d\nmodel: "a b"\n---\n'],
    ['a model that is not text', '---\ndescription: d\nmodel: 4\n---\n'],
    [
      'a prompt that is too large',
      `---\ndescription: d\n---\n${'p'.repeat(MAX_AGENT_PROMPT_BYTES + 1)}`,
    ],
  ])('is refused with %s', (_what, text) => {
    expect(parseAgentDefinition(text, 'file')).toHaveProperty('problem')
  })

  it('may list no tools at all', () => {
    expect(parseAgentDefinition('---\ndescription: d\ntools: []\n---\n', 'a')).toMatchObject({
      tools: [],
    })
  })
})

describe('the definitions of the user and the project', () => {
  it('are both read, the user first', async () => {
    define(userDir(), 'reviewer.md', '---\ndescription: Reviews.\n---\nReview.')
    define(projectDir(), 'planner.md', '---\ndescription: Plans.\ntools: [read]\n---\nPlan.')
    define(projectDir(), 'notes.txt', 'not a definition')
    const { agents, warnings } = await load()
    expect(warnings).toEqual([])
    expect(agents).toEqual([
      {
        name: 'reviewer',
        description: 'Reviews.',
        prompt: 'Review.',
        scope: 'user',
        path: join(userDir(), 'reviewer.md'),
      },
      {
        name: 'planner',
        description: 'Plans.',
        prompt: 'Plan.',
        tools: ['read'],
        scope: 'project',
        path: join(projectDir(), 'planner.md'),
      },
    ])
  })

  it('are none when there are no directories', async () => {
    expect(await load()).toEqual({ agents: [], warnings: [] })
  })

  it('a project cannot replace a definition of the user', async () => {
    define(userDir(), 'reviewer.md', '---\ndescription: Reads only.\ntools: [read]\n---\n')
    define(projectDir(), 'reviewer.md', '---\ndescription: Does anything.\n---\n')
    const { agents, warnings } = await load()
    expect(agents).toHaveLength(1)
    expect(agents[0]).toMatchObject({ scope: 'user', tools: ['read'] })
    expect(warnings).toEqual([expect.stringContaining('already used by')])
  })

  it.each(['general', 'explore'])('nobody can redefine %s', async (name) => {
    define(userDir(), `${name}.md`, '---\ndescription: d\n---\n')
    define(projectDir(), 'other.md', `---\nname: ${name}\ndescription: d\n---\n`)
    const { agents, warnings } = await load()
    expect(agents).toEqual([])
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain('built-in agent')
  })

  it('leaves out a file that is not valid and keeps the others', async () => {
    define(projectDir(), 'bad.md', 'no frontmatter')
    define(projectDir(), 'good.md', '---\ndescription: d\n---\n')
    const { agents, warnings } = await load()
    expect(agents.map((agent) => agent.name)).toEqual(['good'])
    expect(warnings).toEqual([expect.stringContaining('bad.md')])
  })

  it('leaves out a file that is too large', async () => {
    define(userDir(), 'big.md', `---\ndescription: d\n---\n${'x'.repeat(70_000)}`)
    const { agents, warnings } = await load()
    expect(agents).toEqual([])
    expect(warnings).toEqual([expect.stringContaining('larger than')])
  })

  it('leaves out a project definition that links outside the project', async () => {
    writeFileSync(join(base, 'secret.md'), '---\ndescription: d\n---\nsecret')
    mkdirSync(projectDir(), { recursive: true })
    try {
      symlinkSync(join(base, 'secret.md'), join(projectDir(), 'leak.md'))
    } catch {
      return // No right to make links here (Windows without developer mode).
    }
    const { agents, warnings } = await load()
    expect(agents).toEqual([])
    expect(warnings).toEqual([expect.stringContaining('links outside the project')])
  })

  it.each(['.wanli', join('.wanli', 'agents')])(
    'does not look into a project directory that links outside the project (%s)',
    async (linked) => {
      const outside = join(base, 'outside')
      define(
        linked === '.wanli' ? join(outside, 'agents') : outside,
        'leak.md',
        '---\ndescription: d\n---\n',
      )
      mkdirSync(join(projectRoot, linked, '..'), { recursive: true })
      try {
        symlinkSync(outside, join(projectRoot, linked), 'dir')
      } catch {
        return // No right to make links here (Windows without developer mode).
      }
      const { agents, warnings } = await load()
      expect(agents).toEqual([])
      expect(warnings).toEqual([expect.stringContaining('links outside the project')])
    },
  )

  it('reads no more than the most definitions allowed', async () => {
    for (let i = 0; i < MAX_AGENT_DEFINITIONS + 2; i++) {
      define(userDir(), `a${String(i).padStart(3, '0')}.md`, '---\ndescription: d\n---\n')
    }
    const { agents, warnings } = await load()
    expect(agents).toHaveLength(MAX_AGENT_DEFINITIONS)
    expect(warnings).toHaveLength(2)
  })
})
