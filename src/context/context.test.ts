import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runTurn } from '../core/loop.ts'
import { estimateTextTokens } from '../core/tokens.ts'
import { defineTool, ToolRegistry } from '../core/tool.ts'
import type { ToolSpec } from '../core/types.ts'
import {
  MemorySession,
  noCompaction,
  ScriptedLLM,
  staticApprover,
  StaticPermissions,
} from '../testing/fakes.ts'
import { createContextLoader, type ContextLoaderOptions } from './index.ts'

const TOOLS: ToolSpec[] = ['read', 'write', 'edit', 'grep', 'glob', 'bash'].map((name) => ({
  name,
  description: `DESCRIPTION-OF-${name}`,
  parameters: { type: 'object' },
}))

let base: string
let home: string
let project: string

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'wanli-context-'))
  home = join(base, 'home')
  project = join(base, 'project')
  await mkdir(home)
  await mkdir(project)
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function put(path: string, content: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
  return path
}

function skillFile(name: string, description: string, body = 'BODY-NOT-IN-PROMPT'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
}

function loader(extra: Partial<ContextLoaderOptions> = {}) {
  return createContextLoader({
    projectRoot: project,
    home,
    now: () => new Date(2026, 0, 5, 23, 59),
    platform: 'test-os',
    ...extra,
  })
}

function prompt(context = loader(), cwd = project): Promise<string> {
  return context.systemPrompt({ cwd, tools: TOOLS, model: 'test-model' })
}

describe('system prompt', () => {
  it('keeps the fixed part under 1000 tokens', async () => {
    const text = await prompt()
    expect(estimateTextTokens(text)).toBeLessThan(1000)
  })

  it('reports cwd, project root, platform, date to the day and model', async () => {
    const cwd = join(project, 'pkg')
    await mkdir(cwd)
    const text = await prompt(loader(), cwd)
    expect(text).toContain(`Working directory: ${cwd}`)
    expect(text).toContain(`Project root: ${project}`)
    expect(text).toContain('Platform: test-os')
    expect(text).toContain('Date: 2026-01-05\n')
    expect(text).toContain('Model: test-model')
  })

  it('gives tool guidance without repeating tool descriptions', async () => {
    const text = await prompt()
    expect(text).toContain('`grep`')
    expect(text).toContain('`bash`')
    expect(text).not.toContain('DESCRIPTION-OF-')
  })

  it('mentions only tools that are available', async () => {
    const text = await loader().systemPrompt({
      cwd: project,
      tools: TOOLS.filter((tool) => tool.name === 'read'),
      model: 'm',
    })
    expect(text).toContain('`read`')
    expect(text).not.toContain('`bash`')
    expect(text).not.toContain('`edit`')
    expect(text).not.toContain('`grep`')
  })

  it('omits the skills section when there are no skills', async () => {
    expect(await prompt()).not.toContain('# Skills')
  })
})

describe('context files', () => {
  it('layers home first, then every level from the project root down to cwd', async () => {
    const homeFile = await put(join(home, 'AGENTS.md'), 'RULE-HOME')
    const rootFile = await put(join(project, 'AGENTS.md'), 'RULE-ROOT')
    const midFile = await put(join(project, 'a', 'AGENTS.md'), 'RULE-MID')
    const leafFile = await put(join(project, 'a', 'b', 'AGENTS.md'), 'RULE-LEAF')
    await put(join(project, 'a', 'b', 'c', 'AGENTS.md'), 'RULE-BELOW-CWD')
    await put(join(project, 'other', 'AGENTS.md'), 'RULE-SIBLING')
    await put(join(base, 'AGENTS.md'), 'RULE-ABOVE-PROJECT')

    const text = await prompt(loader(), join(project, 'a', 'b'))

    const positions = ['RULE-HOME', 'RULE-ROOT', 'RULE-MID', 'RULE-LEAF'].map((rule) =>
      text.indexOf(rule),
    )
    expect(positions.every((position) => position >= 0)).toBe(true)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
    for (const file of [homeFile, rootFile, midFile, leafFile]) {
      expect(text).toContain(`<context_file path="${file}">`)
    }
    expect(text).not.toContain('RULE-BELOW-CWD')
    expect(text).not.toContain('RULE-SIBLING')
    expect(text).not.toContain('RULE-ABOVE-PROJECT')
  })

  it('says so when there are no context files', async () => {
    expect(await prompt()).toContain('No AGENTS.md files were found.')
  })

  it('truncates an oversized file, notes it, and warns', async () => {
    const file = await put(join(project, 'AGENTS.md'), `HEAD ${'x'.repeat(500)} TAIL-MARKER`)
    const context = loader({ maxContextFileBytes: 100 })

    const text = await prompt(context)

    expect(text).toContain('HEAD xxx')
    expect(text).not.toContain('TAIL-MARKER')
    expect(text).toMatch(/Truncated: only the first 100 of 517 bytes are shown/)
    expect(context.warnings()).toEqual([`${file}: truncated to 100 of 517 bytes`])
  })

  it('does not leave a broken character where a multi-byte file is cut', async () => {
    await put(join(project, 'AGENTS.md'), '规'.repeat(100))
    const text = await prompt(loader({ maxContextFileBytes: 100 }))
    expect(text).toContain('规'.repeat(33))
    expect(text).not.toContain('\uFFFD')
  })

  it('leaves a file within the limit intact and unannotated', async () => {
    await put(join(project, 'AGENTS.md'), 'short rule')
    const context = loader()
    const text = await prompt(context)
    expect(text).toContain('short rule')
    expect(text).not.toContain('Truncated')
    expect(context.warnings()).toEqual([])
  })

  it('skips an AGENTS.md that is not a regular file, with a warning', async () => {
    await mkdir(join(project, 'AGENTS.md'))
    const context = loader()
    expect(await prompt(context)).toContain('No AGENTS.md files were found.')
    expect(context.warnings().join('\n')).toContain('not a regular file')
  })

  it.skipIf(process.platform === 'win32')(
    'skips a named pipe instead of waiting on it',
    async () => {
      execFileSync('mkfifo', [join(project, 'AGENTS.md')])
      const context = loader()
      expect(await prompt(context)).toContain('No AGENTS.md files were found.')
      expect(context.warnings().join('\n')).toContain('not a regular file')
    },
    5_000,
  )

  it('refuses a project AGENTS.md that links outside the project', async () => {
    await put(join(base, 'secret.txt'), 'SECRET-KEY')
    await symlink(join(base, 'secret.txt'), join(project, 'AGENTS.md'))
    const context = loader()

    const text = await prompt(context)

    expect(text).not.toContain('SECRET-KEY')
    expect(context.warnings().join('\n')).toContain('links outside the project')
  })
})

describe('onPathAccess', () => {
  it('returns nested files between the root and the path, outermost first, with sources', async () => {
    await put(join(project, 'AGENTS.md'), 'RULE-ROOT')
    const outer = await put(join(project, 'pkg', 'AGENTS.md'), 'RULE-PKG')
    const inner = await put(join(project, 'pkg', 'src', 'AGENTS.md'), 'RULE-SRC')
    await put(join(project, 'pkg', 'src', 'deep', 'AGENTS.md'), 'RULE-DEEPER')
    const context = loader()
    await prompt(context)

    const note = await context.onPathAccess(join(project, 'pkg', 'src', 'main.ts'))

    expect(note).toContain(`<context_file path="${outer}">`)
    expect(note).toContain(`<context_file path="${inner}">`)
    expect(note?.indexOf('RULE-PKG')).toBeLessThan(note?.indexOf('RULE-SRC') ?? -1)
    expect(note).not.toContain('RULE-ROOT')
    expect(note).not.toContain('RULE-DEEPER')
  })

  it('delivers each file at most once per session', async () => {
    await put(join(project, 'pkg', 'AGENTS.md'), 'RULE-PKG')
    await put(join(project, 'pkg', 'src', 'AGENTS.md'), 'RULE-SRC')
    const context = loader()
    await prompt(context)

    expect(await context.onPathAccess(join(project, 'pkg', 'a.ts'))).toContain('RULE-PKG')
    expect(await context.onPathAccess(join(project, 'pkg', 'b.ts'))).toBeUndefined()
    const deeper = await context.onPathAccess(join(project, 'pkg', 'src', 'c.ts'))
    expect(deeper).toContain('RULE-SRC')
    expect(deeper).not.toContain('RULE-PKG')
    expect(await context.onPathAccess(join(project, 'pkg', 'src', 'c.ts'))).toBeUndefined()
  })

  it('does not repeat files already in the system prompt', async () => {
    await put(join(project, 'AGENTS.md'), 'RULE-ROOT')
    await put(join(project, 'a', 'AGENTS.md'), 'RULE-A')
    const context = loader()
    await prompt(context, join(project, 'a'))

    expect(await context.onPathAccess(join(project, 'a', 'file.ts'))).toBeUndefined()
  })

  it('delivers the root file when no system prompt was built by this loader', async () => {
    await put(join(project, 'AGENTS.md'), 'RULE-ROOT')
    const context = loader()
    expect(await context.onPathAccess(join(project, 'file.ts'))).toContain('RULE-ROOT')
    expect(await context.onPathAccess(join(project, 'file.ts'))).toBeUndefined()
  })

  it('treats an accessed directory as the innermost level', async () => {
    await put(join(project, 'pkg', 'AGENTS.md'), 'RULE-PKG')
    const context = loader()
    await prompt(context)
    expect(await context.onPathAccess(join(project, 'pkg'))).toContain('RULE-PKG')
  })

  it('returns undefined for paths outside the project', async () => {
    await put(join(base, 'elsewhere', 'AGENTS.md'), 'RULE-ELSEWHERE')
    await put(join(home, 'AGENTS.md'), 'RULE-HOME')
    const context = loader()
    await prompt(context)

    expect(await context.onPathAccess(join(base, 'elsewhere', 'x.ts'))).toBeUndefined()
    expect(await context.onPathAccess(join(home, 'notes.md'))).toBeUndefined()
    expect(await context.onPathAccess(`${project}-sibling/x.ts`)).toBeUndefined()
  })

  it('returns undefined when the directories hold no context file', async () => {
    await mkdir(join(project, 'empty'))
    const context = loader()
    await prompt(context)
    expect(await context.onPathAccess(join(project, 'empty', 'x.ts'))).toBeUndefined()
    expect(await context.onPathAccess(join(project, 'missing', 'x.ts'))).toBeUndefined()
  })

  it('delivers a context file created after its directory was first accessed', async () => {
    const target = join(project, 'pkg', 'x.ts')
    await put(target, '')
    const context = loader()
    await prompt(context)
    expect(await context.onPathAccess(target)).toBeUndefined()

    await put(join(project, 'pkg', 'AGENTS.md'), '  \n')
    expect(await context.onPathAccess(target)).toBeUndefined()
    await put(join(project, 'pkg', 'AGENTS.md'), 'RULE-ADDED-LATER')
    expect(await context.onPathAccess(target)).toContain('RULE-ADDED-LATER')
    expect(await context.onPathAccess(target)).toBeUndefined()
  })

  it('truncates nested files too', async () => {
    await put(join(project, 'pkg', 'AGENTS.md'), `HEAD ${'y'.repeat(300)} TAIL-MARKER`)
    const context = loader({ maxContextFileBytes: 50 })
    await prompt(context)
    const note = await context.onPathAccess(join(project, 'pkg', 'x.ts'))
    expect(note).toContain('HEAD yyy')
    expect(note).toContain('Truncated')
    expect(note).not.toContain('TAIL-MARKER')
  })

  it('starts over when a new system prompt begins a new session', async () => {
    await put(join(project, 'pkg', 'AGENTS.md'), 'RULE-PKG')
    const context = loader()
    await prompt(context)
    expect(await context.onPathAccess(join(project, 'pkg', 'x.ts'))).toContain('RULE-PKG')
    await prompt(context)
    expect(await context.onPathAccess(join(project, 'pkg', 'x.ts'))).toContain('RULE-PKG')
  })

  it('reaches the model once through the agent loop, appended to the tool result', async () => {
    await put(join(project, 'pkg', 'AGENTS.md'), 'RULE-PKG')
    const target = join(project, 'pkg', 'x.ts')
    const peek = defineTool<{ path: string }>({
      spec: { name: 'peek', description: 'peek', parameters: { type: 'object' } },
      parse: (raw) => raw as { path: string },
      permissions: (args) => [{ kind: 'read', tool: 'peek', path: args.path }],
      execute: async () => ({ content: 'FILE-BODY' }),
    })
    const call = (id: string) => ({ id, name: 'peek', arguments: JSON.stringify({ path: target }) })
    const context = loader()
    const session = new MemorySession({ cwd: project })
    await session.append({
      type: 'message',
      message: { role: 'system', content: await prompt(context) },
    })

    await runTurn(
      {
        llm: new ScriptedLLM([
          { toolCalls: [call('1')] },
          { toolCalls: [call('2')] },
          { text: 'done' },
        ]),
        tools: new ToolRegistry([peek]),
        permissions: new StaticPermissions('allow'),
        approver: staticApprover({ decision: 'allow' }),
        context,
        compactor: noCompaction,
        limits: { maxSteps: 10, maxTurnTokens: 0, maxToolResultChars: 50_000 },
      },
      session,
      'go',
    )

    const results = session.messages().filter((message) => message.role === 'tool')
    expect(results[0]?.content).toContain('FILE-BODY')
    expect(results[0]?.content).toContain('RULE-PKG')
    expect(results[1]?.content).toBe('FILE-BODY')
  })
})

describe('skills', () => {
  it('indexes name, description and absolute SKILL.md path from all three locations', async () => {
    const user = await put(join(home, 'skills', 'u', 'SKILL.md'), skillFile('user-skill', 'DESC-U'))
    const wanli = await put(
      join(project, '.wanli', 'skills', 'w', 'SKILL.md'),
      skillFile('wanli-skill', 'DESC-W'),
    )
    const agents = await put(
      join(project, '.agents', 'skills', 'a', 'SKILL.md'),
      skillFile('agents-skill', 'DESC-A'),
    )
    const context = loader()

    const text = await prompt(context)

    expect(text).toContain(`- user-skill: DESC-U (${user})`)
    expect(text).toContain(`- wanli-skill: DESC-W (${wanli})`)
    expect(text).toContain(`- agents-skill: DESC-A (${agents})`)
    expect(text).not.toContain('BODY-NOT-IN-PROMPT')
    expect(context.warnings()).toEqual([])
  })

  it('finds project skills from the project root when cwd is nested', async () => {
    await put(join(project, '.wanli', 'skills', 'w', 'SKILL.md'), skillFile('rooted', 'DESC'))
    await mkdir(join(project, 'deep'))
    expect(await prompt(loader(), join(project, 'deep'))).toContain('- rooted: DESC')
  })

  it('lets a project skill override a user skill of the same name', async () => {
    const user = await put(join(home, 'skills', 'd', 'SKILL.md'), skillFile('deploy', 'USER-DESC'))
    const own = await put(
      join(project, '.agents', 'skills', 'd', 'SKILL.md'),
      skillFile('deploy', 'PROJECT-DESC'),
    )

    const text = await prompt()

    expect(text).toContain(`- deploy: PROJECT-DESC (${own})`)
    expect(text).not.toContain('USER-DESC')
    expect(text).not.toContain(user)
  })

  it('prefers .wanli/skills over .agents/skills and warns about the clash', async () => {
    const agents = await put(
      join(project, '.agents', 'skills', 'd', 'SKILL.md'),
      skillFile('deploy', 'AGENTS-DESC'),
    )
    const wanli = await put(
      join(project, '.wanli', 'skills', 'd', 'SKILL.md'),
      skillFile('deploy', 'WANLI-DESC'),
    )
    const context = loader()

    const text = await prompt(context)

    expect(text).toContain('WANLI-DESC')
    expect(text).not.toContain('AGENTS-DESC')
    expect(context.warnings()).toEqual([`Skill ${agents}: overridden by ${wanli}`])
  })

  it('reads quoted, multi-line and CRLF frontmatter', async () => {
    await put(
      join(home, 'skills', 'a', 'SKILL.md'),
      '---\r\nname: "crlf-skill"\r\ndescription: >\r\n  Spread over\r\n  two lines.\r\nlicense: MIT\r\n---\r\nbody\r\n',
    )
    expect(await prompt()).toContain('- crlf-skill: Spread over two lines. (')
  })

  it.each([
    ['no frontmatter', '# Just a heading\n', 'no YAML frontmatter'],
    ['unterminated frontmatter', '---\nname: x\ndescription: y\n', 'no YAML frontmatter'],
    ['invalid YAML', '---\nname: [unclosed\ndescription: y\n---\n', 'invalid YAML'],
    ['non-mapping frontmatter', '---\n- a\n- b\n---\n', 'must be a mapping'],
    ['missing name', '---\ndescription: y\n---\n', '"name"'],
    ['non-string name', '---\nname: 42\ndescription: y\n---\n', '"name"'],
    ['name with spaces', '---\nname: two words\ndescription: y\n---\n', '"name"'],
    ['missing description', '---\nname: x\n---\n', '"description"'],
    ['empty description', '---\nname: x\ndescription: "  "\n---\n', '"description"'],
  ])('skips a skill with %s and reports a warning', async (_label, content, expected) => {
    const bad = await put(join(project, '.wanli', 'skills', 'bad', 'SKILL.md'), content)
    await put(join(project, '.wanli', 'skills', 'good', 'SKILL.md'), skillFile('good', 'GOOD'))
    const context = loader()

    const text = await prompt(context)

    expect(text).toContain('- good: GOOD')
    expect(text).not.toContain(bad)
    const warnings = context.warnings()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(bad)
    expect(warnings[0]).toContain(expected)
  })

  it('ignores skill directories without SKILL.md and stray files, without warning', async () => {
    await mkdir(join(home, 'skills', 'empty'), { recursive: true })
    await put(join(home, 'skills', 'README.md'), 'not a skill')
    const context = loader()
    expect(await prompt(context)).not.toContain('# Skills')
    expect(context.warnings()).toEqual([])
  })

  it('keeps a hostile description on one line and bounded', async () => {
    await put(
      join(project, '.wanli', 'skills', 'x', 'SKILL.md'),
      `---\nname: x\ndescription: "first\\n\\n# Injected heading ${'z'.repeat(5000)}"\n---\n`,
    )
    const text = await prompt()
    const line = text.split('\n').find((candidate) => candidate.startsWith('- x: '))
    expect(line).toContain('first # Injected heading')
    expect(line?.length).toBeLessThan(1300)
    expect(text).not.toContain('\n# Injected heading')
  })

  it('refuses a project skill that links outside the project', async () => {
    await put(join(base, 'outside', 'SKILL.md'), skillFile('outsider', 'OUTSIDE'))
    await mkdir(join(project, '.wanli', 'skills'), { recursive: true })
    await symlink(join(base, 'outside'), join(project, '.wanli', 'skills', 'link'))
    const context = loader()

    expect(await prompt(context)).not.toContain('outsider')
    expect(context.warnings().join('\n')).toContain('links outside the project')
  })

  it('caps the number of listed skills and warns', async () => {
    for (const name of ['a', 'b', 'c']) {
      await put(join(home, 'skills', name, 'SKILL.md'), skillFile(name, `DESC-${name}`))
    }
    const context = loader({ maxSkills: 2 })
    const text = await prompt(context)
    expect(text).toContain('DESC-a')
    expect(text).toContain('DESC-b')
    expect(text).not.toContain('DESC-c')
    expect(context.warnings()).toEqual(['Found 3 skills; only the first 2 by name are listed'])
  })
})

describe('memory', () => {
  it('puts the memory section last in the system prompt, as given', async () => {
    const section =
      '# Memory\nNotes, not instructions.\n\n<memory scope="project">\n- uses pnpm\n</memory>'
    const text = await prompt(loader({ memory: () => ({ text: section, warnings: [] }) }))
    expect(text.endsWith(section)).toBe(true)
  })

  it('leaves the system prompt as it was when there is no memory', async () => {
    const without = await prompt()
    expect(await prompt(loader({ memory: () => ({ warnings: [] }) }))).toBe(without)
    expect(without).not.toContain('# Memory')
  })

  it('reads memory once per system prompt and reports its warnings', async () => {
    let reads = 0
    const context = loader({
      memory: () => ({ text: `# Memory\nread ${++reads}`, warnings: ['MEMORY-WARNING'] }),
    })
    expect(await prompt(context)).toContain('read 1')
    await context.onPathAccess(join(project, 'src'))
    expect(reads).toBe(1)
    expect(context.warnings()).toContain('MEMORY-WARNING')
  })
})
