import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG } from '../../core/config.ts'
import { runTurn } from '../../core/loop.ts'
import { ToolRegistry } from '../../core/tool.ts'
import {
  MemorySession,
  ScriptedLLM,
  StaticPermissions,
  noCompaction,
  noContext,
  staticApprover,
} from '../../testing/fakes.ts'
import { isInside } from './paths.ts'
import { createSandbox, type Sandbox } from './testkit.ts'

let box: Sandbox
beforeEach(() => {
  box = createSandbox()
})
afterEach(() => box.cleanup())

const sampleArgs: Record<string, (path: string) => unknown> = {
  read: (path) => ({ path }),
  write: (path) => ({ path, content: 'x' }),
  edit: (path) => ({ path, old_string: 'a', new_string: 'b' }),
  grep: (path) => ({ pattern: 'x', path }),
  glob: (path) => ({ pattern: '*', path }),
}

describe('createFsTools', () => {
  it('returns the five file tools with object parameter schemas', () => {
    expect(box.tools.map((tool) => tool.spec.name)).toEqual([
      'read',
      'write',
      'edit',
      'grep',
      'glob',
    ])
    for (const tool of box.tools) {
      expect(tool.spec.parameters.type).toBe('object')
      expect(tool.spec.description.length).toBeGreaterThan(20)
    }
  })

  it('rejects arguments of the wrong shape', () => {
    for (const tool of box.tools) {
      expect(() => tool.parse('nope')).toThrow(/JSON object/)
      expect(() => tool.parse({})).toThrow(/must be a string/)
    }
  })
})

describe('permission paths', () => {
  it.each(Object.keys(sampleArgs))('%s resolves relative paths against the cwd', (name) => {
    const [request] = box.requests(name, sampleArgs[name]!('sub/../dir/target'))
    expect(request).toMatchObject({
      kind: name === 'write' || name === 'edit' ? 'write' : 'read',
      tool: name,
      path: join(box.project, 'dir/target'),
    })
  })

  it('expands ~ to the home directory', () => {
    expect(box.requests('read', { path: '~/notes.txt' })[0]).toMatchObject({
      path: join(box.home, 'notes.txt'),
    })
    expect(box.requests('glob', { pattern: '*', path: '~' })[0]).toMatchObject({ path: box.home })
  })

  it('keeps absolute paths', () => {
    const path = join(box.outside, 'a.txt')
    expect(box.requests('read', { path })[0]).toMatchObject({ path })
  })

  it.each(Object.keys(sampleArgs))('%s reports the target of a symlinked file', (name) => {
    const secret = join(box.outside, 'secret.txt')
    writeFileSync(secret, 'a')
    symlinkSync(secret, join(box.project, 'link.txt'))
    const [request] = box.requests(name, sampleArgs[name]!('link.txt'))
    expect(request).toMatchObject({ path: secret })
  })

  it('resolves a symlinked directory even when the file does not exist yet', () => {
    symlinkSync(box.outside, join(box.project, 'out'))
    const [request] = box.requests('write', { path: 'out/new/file.txt', content: 'x' })
    expect(request).toMatchObject({ path: join(box.outside, 'new/file.txt') })
  })

  it('resolves a dangling symlink to the file a write would create', () => {
    symlinkSync(join(box.outside, 'not-yet.txt'), join(box.project, 'dangling'))
    const [request] = box.requests('write', { path: 'dangling', content: 'x' })
    expect(request).toMatchObject({ path: join(box.outside, 'not-yet.txt') })
  })

  it('follows chains of symlinks', () => {
    symlinkSync(box.outside, join(box.project, 'hop2'))
    symlinkSync('hop2', join(box.project, 'hop1'))
    const [request] = box.requests('read', { path: 'hop1/x.txt' })
    expect(request).toMatchObject({ path: join(box.outside, 'x.txt') })
  })

  it('refuses symlink loops', () => {
    symlinkSync('loop-b', join(box.project, 'loop-a'))
    symlinkSync('loop-a', join(box.project, 'loop-b'))
    expect(() => box.requests('write', { path: 'loop-a/x', content: 'x' })).toThrow(
      /symbolic links/,
    )
  })

  it('rejects empty paths', () => {
    expect(() => box.requests('read', { path: ' ' })).toThrow(/must not be empty/)
  })
})

describe('inside the agent loop', () => {
  it('cannot write outside the project through a symlink when outside writes are denied', async () => {
    const victim = join(box.outside, 'victim.txt')
    writeFileSync(victim, 'original')
    mkdirSync(join(box.project, 'src'))
    symlinkSync(victim, join(box.project, 'src/innocent.txt'))

    const permissions = new StaticPermissions((request) =>
      request.kind !== 'exec' && isInside(box.project, request.path)
        ? { decision: 'allow', reason: 'inside project' }
        : { decision: 'deny', reason: 'outside project' },
    )
    const session = new MemorySession({ cwd: box.project })
    const call = (id: string, name: string, args: unknown) => ({
      id,
      name,
      arguments: JSON.stringify(args),
    })
    const llm = new ScriptedLLM([
      {
        toolCalls: [
          call('1', 'read', { path: 'src/innocent.txt' }),
          call('2', 'write', { path: 'src/innocent.txt', content: 'hacked' }),
          call('3', 'write', { path: 'src/ok.txt', content: 'fine' }),
        ],
      },
      { text: 'done' },
    ])
    await runTurn(
      {
        llm,
        tools: new ToolRegistry(box.tools),
        permissions,
        approver: staticApprover({ decision: 'deny' }),
        context: noContext,
        compactor: noCompaction,
        limits: DEFAULT_CONFIG.limits,
      },
      session,
      'go',
    )

    const results = session.messages().filter((message) => message.role === 'tool')
    expect(results.map((message) => message.isError ?? false)).toEqual([true, true, false])
    expect(results[1]!.content).toContain('Permission denied')
    expect(readFileSync(victim, 'utf8')).toBe('original')
    expect(readFileSync(join(box.project, 'src/ok.txt'), 'utf8')).toBe('fine')
  })
})
