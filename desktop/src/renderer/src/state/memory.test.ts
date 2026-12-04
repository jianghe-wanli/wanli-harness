import { expect, test } from 'vitest'
import { isTopicName, memoryAsk } from './memory.ts'

const verdict = (reason: string) => ({ decision: 'ask' as const, reason })
const HOME = '/home/me/.wanli'

test('names the file and takes the scope from the verdict of the permission engine', () => {
  expect(
    memoryAsk(
      { kind: 'write', tool: 'memory', path: `${HOME}/memory/MEMORY.md` },
      verdict(
        `Changing long-term memory asks in "default" mode: user memory (${HOME}/memory/MEMORY.md)`,
      ),
    ),
  ).toEqual({ scope: 'user', file: 'MEMORY.md' })
  expect(
    memoryAsk(
      { kind: 'write', tool: 'memory', path: `${HOME}/projects/cart-1a2b/memory/topics/build.md` },
      verdict('Changing long-term memory asks in "default" mode: project memory (/x)'),
    ),
  ).toEqual({ scope: 'project', file: 'topics/build.md' })
})

test('does not guess the scope from a path, and ignores other tools', () => {
  // A harness home below a directory called "projects" must not make user memory look like project memory.
  expect(
    memoryAsk(
      { kind: 'write', tool: 'memory', path: '/home/me/projects/x/memory/MEMORY.md' },
      verdict('asks'),
    ),
  ).toEqual({ file: 'MEMORY.md' })
  expect(
    memoryAsk({ kind: 'write', tool: 'write', path: `${HOME}/memory/MEMORY.md` }, verdict('x')),
  ).toBeUndefined()
  expect(
    memoryAsk({ kind: 'exec', tool: 'memory', command: 'x', cwd: '/' }, verdict('x')),
  ).toBeUndefined()
})

test('topic names are the ones the kernel accepts', () => {
  expect(['build', 'a', 'api-v2', '0day'].every(isTopicName)).toBe(true)
  expect(['', 'Build', '-x', 'a/b', '../x', 'x.md', 'a'.repeat(65), '构建'].some(isTopicName)).toBe(
    false,
  )
})
