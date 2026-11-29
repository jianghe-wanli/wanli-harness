import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PermissionMode, PermissionRule } from '../core/config.ts'
import type { Decision, PermissionRequest } from '../core/types.ts'
import { createPermissionEngine, type RuleBasedPermissionEngine } from './index.ts'

const MODES: PermissionMode[] = ['default', 'accept-edits', 'read-only', 'yolo']

let root: string
let project: string
let rememberedFile: string

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-perm-fetch-')))
  project = join(root, 'project')
  rememberedFile = join(root, 'user', '.wanli', 'projects', 'abc', 'permissions.yaml')
  mkdirSync(project, { recursive: true })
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

function page(url: string): PermissionRequest {
  return { kind: 'fetch', tool: 'fetch', url, host: new URL(url).hostname }
}

const decide = async (
  rules: PermissionRule[],
  url: string,
  mode: PermissionMode = 'default',
): Promise<Decision> => (await engine(mode, rules)).evaluate(page(url)).decision

describe('fetch mode defaults', () => {
  const expected: Record<PermissionMode, Decision> = {
    default: 'ask',
    'accept-edits': 'ask',
    'read-only': 'ask',
    yolo: 'allow',
  }

  it.each(MODES)('in %s mode', async (mode) => {
    const verdict = (await engine(mode)).evaluate(page('https://docs.python.org/3/'))
    expect(verdict.decision).toBe(expected[mode])
    expect(verdict.reason).toContain('docs.python.org (https://docs.python.org/3/)')
  })
})

describe('fetch rules', () => {
  it('match on the host, not on the URL', async () => {
    const rules: PermissionRule[] = [{ action: 'allow', tool: 'fetch', match: 'docs.python.org' }]
    expect(await decide(rules, 'https://docs.python.org/3/library/os.html?x=1')).toBe('allow')
    expect(await decide(rules, 'http://docs.python.org/')).toBe('allow')
    expect(await decide(rules, 'https://python.org/')).toBe('ask')
    expect(await decide(rules, 'https://docs.python.org.evil.test/')).toBe('ask')
    expect(await decide(rules, 'https://evil.test/docs.python.org')).toBe('ask')
    expect(await decide(rules, 'https://evil.test/?docs.python.org')).toBe('ask')
  })

  it('a wildcard covers every subdomain and not the bare domain', async () => {
    const rules: PermissionRule[] = [{ action: 'allow', kind: 'fetch', match: '*.Python.org' }]
    expect(await decide(rules, 'https://docs.python.org/')).toBe('allow')
    expect(await decide(rules, 'https://a.b.python.org/')).toBe('allow')
    expect(await decide(rules, 'https://python.org/')).toBe('ask')
    expect(await decide(rules, 'https://notpython.org/')).toBe('ask')
    expect(await decide(rules, 'https://x.python.org.evil.test/')).toBe('ask')
  })

  it('the last matching rule wins', async () => {
    const rules: PermissionRule[] = [
      { action: 'allow', tool: 'fetch', match: '*.python.org' },
      { action: 'deny', tool: 'fetch', match: 'bugs.python.org' },
    ]
    expect(await decide(rules, 'https://docs.python.org/')).toBe('allow')
    expect(await decide(rules, 'https://bugs.python.org/')).toBe('deny')
  })

  it('an allow written for something else does not allow fetches', async () => {
    expect(await decide([{ action: 'allow', match: '**' }], 'https://docs.python.org/')).toBe('ask')
    expect(
      await decide([{ action: 'allow', kind: 'exec', match: '**' }], 'https://docs.python.org/'),
    ).toBe('ask')
    expect(
      await decide([{ action: 'allow', tool: 'read', match: '**' }], 'https://docs.python.org/'),
    ).toBe('ask')
  })

  it('--deny-tool fetch denies in every mode', async () => {
    const rules: PermissionRule[] = [
      { action: 'allow', tool: 'fetch', match: '**' },
      { action: 'deny', tool: 'fetch', match: '**' },
    ]
    for (const mode of MODES) {
      expect(await decide(rules, 'https://docs.python.org/3/', mode)).toBe('deny')
    }
  })

  it('a user allow rule applies in read-only mode too', async () => {
    const rules: PermissionRule[] = [{ action: 'allow', tool: 'fetch', match: 'docs.python.org' }]
    expect(await decide(rules, 'https://docs.python.org/', 'read-only')).toBe('allow')
    expect(await decide(rules, 'https://example.org/', 'read-only')).toBe('ask')
  })

  it('an ask rule asks even in yolo mode', async () => {
    const rules: PermissionRule[] = [{ action: 'ask', kind: 'fetch', match: '*.internal.example' }]
    expect(await decide(rules, 'https://wiki.internal.example/', 'yolo')).toBe('ask')
  })

  it('denies a request whose host is not the host of its URL', async () => {
    const subject = await engine('yolo')
    const forged = {
      kind: 'fetch',
      tool: 'fetch',
      url: 'https://evil.test/',
      host: 'docs.python.org',
    } satisfies PermissionRequest
    expect(subject.evaluate(forged).decision).toBe('deny')
    expect(subject.evaluate({ ...forged, url: 'file:///etc/passwd' }).decision).toBe('deny')
    expect(subject.evaluate({ ...forged, url: 'nonsense' }).decision).toBe('deny')
  })
})

describe('remembered fetch answers', () => {
  it('cover the host, whatever the page, and nothing else', async () => {
    const subject = await engine()
    await subject.remember(page('https://docs.python.org/3/'), 'allow', 'project')
    expect(subject.evaluate(page('https://docs.python.org/other?q=1')).decision).toBe('allow')
    expect(subject.evaluate(page('https://docs.python.org/other')).answered).toBe(true)
    expect(subject.evaluate(page('https://pypi.org/')).decision).toBe('ask')
    expect(subject.evaluate(page('https://sub.docs.python.org/')).decision).toBe('ask')

    expect(readFileSync(rememberedFile, 'utf8')).toContain('host: docs.python.org')
    const reloaded = await engine('read-only')
    expect(reloaded.evaluate(page('https://docs.python.org/x')).decision).toBe('allow')
  })

  it('never lift a deny rule', async () => {
    const subject = await engine('default', [{ action: 'deny', tool: 'fetch', match: '**' }])
    await subject.remember(page('https://docs.python.org/'), 'allow', 'session')
    expect(subject.evaluate(page('https://docs.python.org/')).decision).toBe('deny')
  })

  it('refuses a file with a host that is not a host', async () => {
    mkdirSync(dirname(rememberedFile), { recursive: true })
    writeFileSync(
      rememberedFile,
      'version: 1\nanswers:\n  - { action: allow, kind: fetch, host: "*" }\n',
    )
    await expect(engine()).rejects.toThrow(/host/)
  })
})

describe('fetch rules from the project file', () => {
  const deny: PermissionRule = { action: 'deny', tool: 'fetch', match: 'internal.example.com' }
  const url = 'https://internal.example.com/'

  it("does not let a project ask replace the user's deny", async () => {
    const ask: PermissionRule = { action: 'ask', kind: 'fetch', match: '*', fromProject: true }
    expect(await decide([deny, ask], url)).toBe('deny')
    expect(await decide([deny, ask], 'https://docs.python.org/')).toBe('ask')
  })

  it("still lets the user's own later ask replace a deny", async () => {
    expect(await decide([deny, { action: 'ask', kind: 'fetch', match: '*' }], url)).toBe('ask')
  })

  it('lets a project ask tighten an allow', async () => {
    const allow: PermissionRule = { action: 'allow', kind: 'fetch', match: '*' }
    const ask: PermissionRule = { action: 'ask', kind: 'fetch', match: '*', fromProject: true }
    expect(await decide([allow, ask], url)).toBe('ask')
  })
})
