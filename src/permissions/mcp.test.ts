import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PermissionMode, PermissionRule } from '../core/config.ts'
import type { Decision, PermissionRequest } from '../core/types.ts'
import { createPermissionEngine, type RuleBasedPermissionEngine } from './index.ts'

const MODES: PermissionMode[] = ['default', 'accept-edits', 'read-only', 'yolo']

let root: string
let project: string
let rememberedFile: string

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-perm-mcp-')))
  project = join(root, 'project')
  rememberedFile = join(root, 'user', '.wanli', 'projects', 'abc', 'permissions.yaml')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(join(root, 'user', '.wanli'), { recursive: true })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function engine(
  mode: PermissionMode = 'default',
  rules: PermissionRule[] = [],
): Promise<RuleBasedPermissionEngine> {
  return createPermissionEngine({
    config: { mode, rules },
    projectRoot: project,
    home: join(root, 'user', '.wanli'),
    rememberedRulesFile: rememberedFile,
    userHome: join(root, 'user'),
  })
}

/** The call of a tool of an MCP server, written `<server>/<tool name>`. */
function mcp(target: string, args = '{}'): PermissionRequest {
  const [server = '', name = ''] = target.split('/')
  return { kind: 'mcp', tool: `mcp__${server}__${name}`, server, name, arguments: args }
}

describe('mcp mode defaults', () => {
  const expected: Record<PermissionMode, Decision> = {
    default: 'ask',
    'accept-edits': 'ask',
    'read-only': 'deny',
    yolo: 'allow',
  }

  it.each(MODES)('in %s mode', async (mode) => {
    const verdict = (await engine(mode)).evaluate(mcp('github/create_issue'))
    expect(verdict.decision).toBe(expected[mode])
    expect(verdict.hardFloor).toBeUndefined()
    expect(verdict.answered).toBeUndefined()
  })

  it('says which tool of which server, and which mode decided', async () => {
    const { reason } = (await engine()).evaluate(mcp('github/create_issue'))
    expect(reason).toContain('"create_issue"')
    expect(reason).toContain('"github"')
    expect(reason).toContain('"default" mode')
  })

  it('decides the same whatever the arguments are', async () => {
    const subject = await engine('default', [{ action: 'allow', kind: 'mcp', match: 'fs/read' }])
    expect(subject.evaluate(mcp('fs/read', '{"path":"/etc/passwd"}')).decision).toBe('allow')
    expect(subject.evaluate(mcp('fs/read', 'not json')).decision).toBe('allow')
  })
})

describe('mcp config rules', () => {
  type Case = [rules: PermissionRule[], target: string, decision: Decision, mode?: PermissionMode]
  const allow = (match: string, extra: Partial<PermissionRule> = {}): PermissionRule => ({
    action: 'allow',
    kind: 'mcp',
    match,
    ...extra,
  })
  const deny = (match: string, extra: Partial<PermissionRule> = {}): PermissionRule => ({
    action: 'deny',
    kind: 'mcp',
    match,
    ...extra,
  })

  it.each<Case>([
    // The glob is over `<server>/<tool name>`.
    [[allow('github/get_issue')], 'github/get_issue', 'allow'],
    [[allow('github/get_issue')], 'github/get_issues', 'ask'],
    [[allow('github/get_issue')], 'gitlab/get_issue', 'ask'],
    [[allow('github/*')], 'github/create_issue', 'allow'],
    [[allow('github/*')], 'github-enterprise/create_issue', 'ask'],
    [[allow('github/get_*')], 'github/get_issue', 'allow'],
    [[allow('github/get_*')], 'github/create_issue', 'ask'],
    [[allow('*/search')], 'docs/search', 'allow'],
    [[allow('*/search')], 'docs/research', 'ask'],
    [[allow('**')], 'anything/at_all', 'allow'],
    // A single `*` stays within the server name: it is not "every tool of every server".
    [[allow('*')], 'github/get_issue', 'ask'],
    [[allow('github')], 'github/get_issue', 'ask'],
    [[allow('GitHub/*')], 'github/get_issue', 'ask'],
    // The last matching rule wins, in both directions.
    [[allow('github/*'), deny('github/delete_*')], 'github/delete_repo', 'deny'],
    [[allow('github/*'), deny('github/delete_*')], 'github/get_repo', 'allow'],
    [[deny('github/*'), allow('github/get_repo')], 'github/get_repo', 'allow'],
    [[deny('github/*'), allow('github/get_repo')], 'github/delete_repo', 'deny'],
    [[allow('github/*'), { action: 'ask', kind: 'mcp', match: '**' }], 'github/x', 'ask', 'yolo'],
    // Rules override the mode default.
    [[deny('github/*')], 'github/get_issue', 'deny', 'yolo'],
    // Except what read-only denies: no rule loosens that.
    [[allow('github/*')], 'github/get_issue', 'deny', 'read-only'],
    [[{ action: 'ask', kind: 'mcp', match: 'github/*' }], 'github/get_issue', 'deny', 'read-only'],
    [[allow('github/*')], 'other/get_issue', 'deny', 'read-only'],
    // The `tool` filter is the name the model calls the tool by.
    [[allow('**', { tool: 'mcp__github__get_issue' })], 'github/get_issue', 'allow'],
    [[allow('**', { tool: 'mcp__github__get_issue' })], 'github/create_issue', 'ask'],
    [[allow('**', { tool: 'get_issue' })], 'github/get_issue', 'ask'],
    [[allow('**', { tool: 'bash' })], 'github/get_issue', 'ask'],
    [[deny('**', { tool: 'mcp__github__get_issue' })], 'github/get_issue', 'deny', 'yolo'],
    // Rules of other kinds never apply.
    [[{ action: 'allow', kind: 'exec', match: '**' }], 'github/get_issue', 'ask'],
    [[{ action: 'allow', kind: 'read', match: '**' }], 'github/get_issue', 'ask'],
    [[{ action: 'deny', kind: 'write', match: '**' }], 'github/get_issue', 'allow', 'yolo'],
    // A rule without a kind can tighten, and can allow only when it names the tool.
    [[{ action: 'allow', match: '**' }], 'github/get_issue', 'ask'],
    [[{ action: 'allow', match: 'github/*' }], 'github/get_issue', 'ask'],
    [[{ action: 'deny', match: '**' }], 'github/get_issue', 'deny', 'yolo'],
    [[{ action: 'ask', match: 'github/*' }], 'github/get_issue', 'ask', 'yolo'],
    [
      [{ action: 'allow', tool: 'mcp__github__get_issue', match: '**' }],
      'github/get_issue',
      'allow',
    ],
  ])('%j on %s: %s', async (rules, target, decision, mode = 'default') => {
    expect((await engine(mode, rules)).evaluate(mcp(target)).decision).toBe(decision)
  })

  it('names the deciding rule and the tool in the reason', async () => {
    const subject = await engine('default', [{ action: 'deny', kind: 'mcp', match: 'github/*' }])
    const { reason } = subject.evaluate(mcp('github/delete_repo'))
    expect(reason).toContain('Config rule #1 (deny mcp "github/*")')
    expect(reason).toContain('tool "delete_repo" of MCP server "github"')
  })

  it('leaves the other kinds as they were', async () => {
    const subject = await engine('default', [{ action: 'allow', kind: 'mcp', match: '**' }])
    expect(
      subject.evaluate({ kind: 'write', tool: 'write', path: join(project, 'a') }).decision,
    ).toBe('ask')
    expect(
      subject.evaluate({ kind: 'exec', tool: 'bash', command: 'npm test', cwd: project }).decision,
    ).toBe('ask')
    expect(
      subject.evaluate({ kind: 'read', tool: 'read', path: join(root, 'elsewhere') }).decision,
    ).toBe('ask')
  })
})

describe('malformed mcp requests', () => {
  const base = { kind: 'mcp', tool: 'mcp__github__get_issue', server: 'github', name: 'get_issue' }
  const malformed: Array<[string, Record<string, unknown>]> = [
    ['a tool name that is not the one of that server tool', { ...base, tool: 'bash' }],
    ['another server in the tool name', { ...base, tool: 'mcp__gitlab__get_issue' }],
    ['a server name with a slash', { ...base, server: 'git/hub', tool: 'mcp__git/hub__get_issue' }],
    ['a server name with a glob', { ...base, server: '*', tool: 'mcp__*__get_issue' }],
    ['a tool name with a slash', { ...base, name: 'a/b', tool: 'mcp__github__a/b' }],
    ['a tool name with a space', { ...base, name: 'a b', tool: 'mcp__github__a b' }],
    ['an empty tool name', { ...base, name: '', tool: 'mcp__github__' }],
    ['an empty server name', { ...base, server: '', tool: 'mcp____get_issue' }],
    ['a server name that is not a string', { ...base, server: 7 }],
    ['a missing tool name', { kind: 'mcp', tool: 'mcp__github__get_issue', server: 'github' }],
  ]

  it.each(malformed.flatMap(([what, request]) => MODES.map((mode) => ({ what, request, mode }))))(
    'denies $what in $mode mode',
    async ({ request, mode }) => {
      const subject = await engine(mode, [{ action: 'allow', kind: 'mcp', match: '**' }])
      const verdict = subject.evaluate(request as unknown as PermissionRequest)
      expect(verdict.decision).toBe('deny')
      expect(verdict.reason).toContain('malformed')
    },
  )

  it('does not remember an answer about one', async () => {
    const subject = await engine()
    for (const [, request] of malformed) {
      await subject.remember(request as unknown as PermissionRequest, 'allow', 'project')
    }
    expect(subject.rememberedAnswers()).toEqual([])
    expect(existsSync(rememberedFile)).toBe(false)
  })

  it('still denies a request of a kind it does not know', async () => {
    const unknown = { kind: 'network', tool: 'fetch', url: 'https://example.com' }
    for (const mode of MODES) {
      const verdict = (await engine(mode)).evaluate(unknown as unknown as PermissionRequest)
      expect(verdict.decision).toBe('deny')
    }
  })
})

describe('remembered mcp answers', () => {
  it('remembers an allow for exactly that tool of that server, whatever the arguments', async () => {
    const subject = await engine()
    await subject.remember(mcp('github/get_issue', '{"id":1}'), 'allow', 'session')

    const verdict = subject.evaluate(mcp('github/get_issue', '{"id":2}'))
    expect(verdict).toMatchObject({ decision: 'allow', answered: true })
    expect(verdict.reason).toContain('Remembered answer')
    expect(verdict.reason).toContain('tool "get_issue" of MCP server "github"')

    expect(subject.evaluate(mcp('github/get_issues')).decision).toBe('ask')
    expect(subject.evaluate(mcp('github/create_issue')).decision).toBe('ask')
    expect(subject.evaluate(mcp('gitlab/get_issue')).decision).toBe('ask')
    expect(subject.rememberedAnswers()).toEqual([
      { action: 'allow', kind: 'mcp', server: 'github', name: 'get_issue' },
    ])
  })

  it('keeps a session answer in memory only', async () => {
    const subject = await engine()
    await subject.remember(mcp('github/get_issue'), 'allow', 'session')
    expect(existsSync(rememberedFile)).toBe(false)
    expect((await engine()).evaluate(mcp('github/get_issue')).decision).toBe('ask')
  })

  it('persists project answers across engines without the arguments', async () => {
    const first = await engine()
    await first.remember(mcp('github/get_issue', '{"token":"s3cr3t-value"}'), 'allow', 'project')
    await first.remember(mcp('github/delete_repo'), 'deny', 'project')

    const text = readFileSync(rememberedFile, 'utf8')
    expect(text).toContain('version: 1')
    expect(text).not.toContain('s3cr3t-value')

    const second = await engine()
    expect(second.rememberedAnswers()).toEqual(first.rememberedAnswers())
    expect(second.evaluate(mcp('github/get_issue')).decision).toBe('allow')
    expect(second.evaluate(mcp('github/delete_repo')).decision).toBe('deny')
    expect(second.evaluate(mcp('github/create_issue')).decision).toBe('ask')
  })

  it('remembers a denial, which also holds in yolo mode', async () => {
    const subject = await engine('yolo')
    await subject.remember(mcp('github/delete_repo'), 'deny', 'session')
    expect(subject.evaluate(mcp('github/delete_repo')).decision).toBe('deny')
    expect(subject.evaluate(mcp('github/get_repo')).decision).toBe('allow')
  })

  it('lets the latest answer about the same tool win', async () => {
    const subject = await engine()
    await subject.remember(mcp('github/get_issue'), 'allow', 'session')
    await subject.remember(mcp('github/get_issue'), 'deny', 'session')
    expect(subject.evaluate(mcp('github/get_issue')).decision).toBe('deny')
    expect(subject.rememberedAnswers()).toHaveLength(1)
  })

  it('answers an ask only: an allow never lifts a deny of the mode or of a rule', async () => {
    const asking = await engine()
    await asking.remember(mcp('github/get_issue'), 'allow', 'project')
    await asking.remember(mcp('github/delete_repo'), 'allow', 'project')

    expect((await engine('read-only')).evaluate(mcp('github/get_issue')).decision).toBe('deny')
    const ruled = await engine('default', [{ action: 'deny', kind: 'mcp', match: '*/delete_*' }])
    expect(ruled.evaluate(mcp('github/delete_repo')).decision).toBe('deny')
    expect(ruled.evaluate(mcp('github/get_issue')).decision).toBe('allow')
  })

  it('does not let an mcp answer and answers of other kinds stand in for each other', async () => {
    const subject = await engine()
    await subject.remember(mcp('npm/test'), 'allow', 'session')
    await subject.remember(
      { kind: 'exec', tool: 'bash', command: 'make deploy', cwd: project },
      'allow',
      'session',
    )
    expect(
      subject.evaluate({ kind: 'exec', tool: 'bash', command: 'npm test', cwd: project }).decision,
    ).toBe('ask')
    expect(subject.evaluate(mcp('make/deploy')).decision).toBe('ask')
  })

  it('reads a file written before mcp answers existed, and keeps its answers when adding one', async () => {
    mkdirSync(join(rememberedFile, '..'), { recursive: true })
    writeFileSync(
      rememberedFile,
      [
        'version: 1',
        'answers:',
        `  - { action: allow, kind: write, path: ${join(project, 'a.ts')} }`,
        '  - { action: allow, kind: exec, prefix: [npm, test] }',
        '  - { action: deny, kind: exec, exact: make deploy }',
        '',
      ].join('\n'),
    )
    const subject = await engine()
    expect(subject.rememberedAnswers()).toHaveLength(3)
    await subject.remember(mcp('github/get_issue'), 'allow', 'project')

    const reopened = await engine()
    expect(reopened.rememberedAnswers()).toEqual([
      { action: 'allow', kind: 'write', path: join(project, 'a.ts') },
      { action: 'allow', kind: 'exec', prefix: ['npm', 'test'] },
      { action: 'deny', kind: 'exec', exact: 'make deploy' },
      { action: 'allow', kind: 'mcp', server: 'github', name: 'get_issue' },
    ])
    expect(readFileSync(rememberedFile, 'utf8')).toContain('version: 1')
  })

  it.each([
    '{ action: allow, kind: mcp, server: github }',
    '{ action: allow, kind: mcp, name: get_issue }',
    '{ action: allow, kind: mcp, server: "*", name: get_issue }',
    '{ action: allow, kind: mcp, server: github, name: "*" }',
    '{ action: allow, kind: mcp, server: github, name: a/b }',
    '{ action: allow, kind: mcp, server: github, name: get_issue, path: /tmp/a }',
    '{ action: allow, kind: mcp, server: github, name: get_issue, extra: 1 }',
    '{ action: allow, kind: exec, exact: ls, server: github }',
    '{ action: maybe, kind: mcp, server: github, name: get_issue }',
  ])('refuses to start on a malformed mcp answer: %s', async (entry) => {
    mkdirSync(join(rememberedFile, '..'), { recursive: true })
    writeFileSync(rememberedFile, `version: 1\nanswers:\n  - ${entry}\n`)
    await expect(engine()).rejects.toMatchObject({ code: 'permissions_invalid' })
  })
})
