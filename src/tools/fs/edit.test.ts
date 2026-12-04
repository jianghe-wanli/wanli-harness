import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Decision } from '../../core/types.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSandbox, type Sandbox } from './testkit.ts'

let box: Sandbox
beforeEach(() => {
  box = createSandbox()
})
afterEach(() => box.cleanup())

const text = (relPath: string): string => readFileSync(join(box.project, relPath), 'utf8')

/** Creates a file and reads it, so edits are allowed. */
async function seeded(relPath: string, content: string): Promise<string> {
  const path = box.file(relPath, content)
  await box.run('read', { path: relPath })
  return path
}

const edit = (path: string, oldString: string, newString: string, replaceAll?: boolean) =>
  box.run('edit', {
    path,
    old_string: oldString,
    new_string: newString,
    ...(replaceAll === undefined ? {} : { replace_all: replaceAll }),
  })

describe('edit', () => {
  it('replaces a unique exact match and returns a short diff', async () => {
    await seeded('a.ts', 'const a = 1\nconst b = 2\nconst c = 3\n')
    const result = await edit('a.ts', 'const b = 2', 'const b = 20')
    expect(result.isError).toBeUndefined()
    expect(result.content).toBe(
      'Edited a.ts (1 replacement).\n' +
        '--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,3 @@\n const a = 1\n-const b = 2\n+const b = 20\n const c = 3',
    )
    expect(text('a.ts')).toBe('const a = 1\nconst b = 20\nconst c = 3\n')
  })

  it('matches substrings inside a line', async () => {
    await seeded('a.ts', 'call(foo, bar)\n')
    await edit('a.ts', 'foo, bar', 'bar, foo')
    expect(text('a.ts')).toBe('call(bar, foo)\n')
  })

  it('treats special replacement patterns in new_string literally', async () => {
    await seeded('a.txt', 'price\n')
    await edit('a.txt', 'price', "$& $1 $$ $'")
    expect(text('a.txt')).toBe("$& $1 $$ $'\n")
  })

  it('reports the number and lines of matches when old_string is not unique', async () => {
    await seeded('a.txt', 'x = 1\ny = 2\nx = 1\nz\nx = 1\n')
    const result = await edit('a.txt', 'x = 1', 'x = 9')
    expect(result.isError).toBe(true)
    expect(result.content).toContain('matches 3 places in a.txt')
    expect(result.content).toContain('lines 1, 3, 5')
    expect(result.content).toContain('replace_all')
    expect(text('a.txt')).toBe('x = 1\ny = 2\nx = 1\nz\nx = 1\n')
  })

  it('replaces every match with replace_all', async () => {
    await seeded('a.txt', 'x = 1\ny = 2\nx = 1\n')
    const result = await edit('a.txt', 'x = 1', 'x = 9', true)
    expect(result.content).toContain('2 replacements')
    expect(text('a.txt')).toBe('x = 9\ny = 2\nx = 9\n')
  })

  it('requires the file to have been read in this session', async () => {
    box.file('a.txt', 'hello\n')
    const result = await edit('a.txt', 'hello', 'bye')
    expect(result.isError).toBe(true)
    expect(result.content).toBe(
      'a.txt has not been read in this session. Read it first, then edit it.',
    )
    expect(text('a.txt')).toBe('hello\n')
  })

  it('tells before running that an unread file is bound to be refused, unless permissions speak first', () => {
    box.file('a.txt', 'old')
    const tool = box.tools.find((candidate) => candidate.spec.name === 'edit')!
    const args = tool.parse({ path: 'a.txt', old_string: 'old', new_string: 'new' })
    const deciding = (write: Decision, read: Decision) => ({
      ...box.ctx(),
      decide: (request: { kind: string }) => (request.kind === 'read' ? read : write),
    })
    const refusal = 'a.txt has not been read in this session. Read it first, then edit it.'

    expect(tool.refusal?.(args, deciding('allow', 'allow'))).toBe(refusal)
    expect(tool.refusal?.(args, deciding('ask', 'allow'))).toBe(refusal)
    // A denial is reported first, and nothing is said of a file the session may not read.
    expect(tool.refusal?.(args, deciding('allow', 'ask'))).toBeUndefined()
    expect(tool.refusal?.(args, deciding('allow', 'deny'))).toBeUndefined()
    expect(tool.refusal?.(args, deciding('deny', 'allow'))).toBeUndefined()
    expect(tool.refusal?.(args, deciding('ask', 'ask'))).toBeUndefined()

    const fresh = tool.parse({ path: 'missing.txt', old_string: 'old', new_string: 'new' })
    expect(tool.refusal?.(fresh, deciding('allow', 'allow'))).toBeUndefined()
  })

  it('does not ask a person about an edit that the unread file is bound to refuse', async () => {
    box.file('a.txt', 'hello\n')
    const tool = box.tools.find((candidate) => candidate.spec.name === 'edit')!
    const args = tool.parse({ path: 'a.txt', old_string: 'hello', new_string: 'bye' })
    const asking = {
      ...box.ctx(),
      decide: (request: { kind: string }) =>
        (request.kind === 'read' ? 'allow' : 'ask') as Decision,
    }
    const granted = tool.permissions(args, asking)
    expect(granted).toEqual([])
    const result = await tool.execute(args, { ...asking, granted })
    expect(result.content).toBe(
      'a.txt has not been read in this session. Read it first, then edit it.',
    )
    expect(text('a.txt')).toBe('hello\n')

    // Nothing is said about a file the session may not read without asking.
    expect(tool.permissions(args, { ...box.ctx(), decide: () => 'ask' })).toHaveLength(1)

    // A denial is reported before anything about the file.
    expect(tool.permissions(args, { ...box.ctx(), decide: () => 'deny' })).toHaveLength(1)

    await box.run('read', { path: 'a.txt' })
    expect(tool.permissions(args, asking)).toHaveLength(1)
    // Read after the question was skipped: nobody authorised the write.
    const unauthorised = await tool.execute(args, { ...asking, granted })
    expect(unauthorised.isError).toBe(true)
    expect(text('a.txt')).toBe('hello\n')
  })

  it('remembers what a session read when the tools are created again', async () => {
    await seeded('a.txt', 'hello\n')
    const again = createSandbox()
    try {
      const tool = again.tools.find((candidate) => candidate.spec.name === 'edit')!
      const args = tool.parse({
        path: join(box.project, 'a.txt'),
        old_string: 'hello',
        new_string: 'bye',
      })
      const result = await tool.execute(args, box.ctx())
      expect(result.isError).toBeUndefined()
      expect(text('a.txt')).toBe('bye\n')
    } finally {
      again.cleanup()
    }
  })

  it('refuses a file changed on disk since it was read', async () => {
    const path = await seeded('a.txt', 'hello\n')
    writeFileSync(path, 'hello there\n')
    const result = await edit('a.txt', 'hello', 'bye')
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/changed on disk since you last read it/)
    expect(text('a.txt')).toBe('hello there\n')
  })

  it('allows consecutive edits without reading again', async () => {
    await seeded('a.txt', 'one two three\n')
    await edit('a.txt', 'one', '1')
    const result = await edit('a.txt', 'two', '2')
    expect(result.isError).toBeUndefined()
    expect(text('a.txt')).toBe('1 2 three\n')
  })

  it.skipIf(process.platform === 'win32')(
    'keeps permission bits, CRLF line endings and the byte order mark',
    async () => {
      const path = await seeded('win.txt', '\uFEFFone\r\ntwo\r\nthree\r\n')
      chmodSync(path, 0o640)
      const result = await edit('win.txt', 'one\ntwo', 'uno\ndos\ntres')
      expect(result.isError).toBeUndefined()
      expect(readFileSync(path)).toEqual(Buffer.from('\uFEFFuno\r\ndos\r\ntres\r\nthree\r\n'))
      expect(statSync(path).mode & 0o777).toBe(0o640)
    },
  )

  describe('fuzzy fallback', () => {
    it('ignores trailing whitespace differences', async () => {
      await seeded('a.py', 'def f():   \n    return 1\t\nprint(f())\n')
      const result = await edit('a.py', 'def f():\n    return 1\n', 'def f():\n    return 2\n')
      expect(result.isError).toBeUndefined()
      expect(result.content).toContain('did not match exactly')
      expect(text('a.py')).toBe('def f():\n    return 2\nprint(f())\n')
    })

    it('ignores indentation differences and re-indents the replacement', async () => {
      await seeded('a.ts', 'class A {\n\tfoo() {\n\t\treturn 1\n\t}\n}\n')
      const result = await edit(
        'a.ts',
        '  foo() {\n    return 1\n  }',
        '  foo() {\n    return 2\n  }\n  bar() {}',
      )
      expect(result.isError).toBeUndefined()
      expect(result.content).toContain('indentation')
      expect(text('a.ts')).toBe('class A {\n\tfoo() {\n\t\treturn 2\n\t}\n\tbar() {}\n}\n')
    })

    it('adds the file indentation when old_string has none', async () => {
      await seeded('a.ts', 'if (x) {\n    a()\n    b()\n}\n')
      await edit('a.ts', 'a()\n  b()', 'a()\nc()')
      expect(text('a.ts')).toBe('if (x) {\n    a()\n    c()\n}\n')
    })

    it('matches straight quotes against curly quotes in the file', async () => {
      await seeded('a.md', 'She said \u201Chello\u201D and it\u2019s fine.\n')
      const result = await edit('a.md', '"hello" and it\'s', '"bye" and it is')
      expect(result.isError).toBeUndefined()
      expect(text('a.md')).toBe('She said "bye" and it is fine.\n')
    })

    it('does not mention fuzzy matching when only line endings differ', async () => {
      await seeded('a.txt', 'a\r\nb\r\nc\r\n')
      const result = await edit('a.txt', 'a\nb\n', 'x\n')
      expect(result.content).not.toContain('did not match exactly')
      expect(text('a.txt')).toBe('x\r\nc\r\n')
    })

    it('refuses when normalisation leaves more than one candidate', async () => {
      await seeded('a.txt', 'if a:\n  go()  \nif b:\n    go()  \n')
      const result = await edit('a.txt', 'go()\n', 'stop()\n', true)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('no exact match')
      expect(result.content).toContain('matches 2 places')
      expect(text('a.txt')).toBe('if a:\n  go()  \nif b:\n    go()  \n')
    })

    it('prefers an exact match over looser candidates', async () => {
      await seeded('a.txt', '  go()\n    go()  \n')
      await edit('a.txt', '\n    go()', '\n    stop()')
      expect(text('a.txt')).toBe('  go()\n    stop()  \n')
    })
  })

  describe('when nothing matches', () => {
    it('shows the closest text with line numbers and says what to do', async () => {
      await seeded(
        'a.ts',
        'import x from "x"\n\nfunction total(items) {\n  return items.length\n}\n\nexport default total\n',
      )
      const result = await edit(
        'a.ts',
        'function total(list) {\n  return list.size\n}',
        'function total() {}',
      )
      expect(result.isError).toBe(true)
      expect(result.content).toContain('old_string was not found in a.ts')
      expect(result.content).toContain('3\tfunction total(items) {\n4\t  return items.length\n5\t}')
      expect(result.content).toContain('without the line-number prefixes')
      expect(text('a.ts')).toContain('items.length')
    })

    it('says so when nothing similar exists', async () => {
      await seeded('a.txt', 'alpha\nbeta\n')
      const result = await edit('a.txt', 'zzzzqqqq 12345', 'x')
      expect(result.isError).toBe(true)
      expect(result.content).toContain('nothing similar was found')
      expect(result.content).toContain('Read the file again')
    })
  })

  it('reports a missing file and points at write', async () => {
    const result = await edit('nope.txt', 'a', 'b')
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/does not exist\. Use write to create it/)
  })

  it('refuses binary files and directories', async () => {
    box.file('bin.dat', Buffer.from([1, 0, 2]))
    box.file('dir/a.txt', 'a')
    expect((await edit('bin.dat', 'a', 'b')).content).toMatch(/binary file/)
    expect((await edit('dir', 'a', 'b')).content).toMatch(/is a directory/)
  })

  it('refuses files that are not valid UTF-8 instead of corrupting them', async () => {
    const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])
    const path = await seeded('latin1.txt', bytes as unknown as string)
    const result = await edit('latin1.txt', 'caf', 'tea')
    expect(result.isError).toBe(true)
    expect(result.content).toMatch(/not valid UTF-8/)
    expect(readFileSync(path)).toEqual(bytes)
  })

  it('rejects an empty or unchanged old_string', () => {
    expect(() => box.requests('edit', { path: 'a', old_string: '', new_string: 'x' })).toThrow(
      /must not be empty/,
    )
    expect(() => box.requests('edit', { path: 'a', old_string: 'x', new_string: 'x' })).toThrow(
      /identical/,
    )
  })

  it('takes no line-number arguments', () => {
    const edit = box.tools.find((tool) => tool.spec.name === 'edit')!
    expect(Object.keys(edit.spec.parameters.properties as object).sort()).toEqual([
      'new_string',
      'old_string',
      'path',
      'replace_all',
    ])
  })

  it('does not double the carriage return when old_string starts with a line feed', async () => {
    await seeded('a.txt', 'a\r\nb\r\nc\r\n')
    await edit('a.txt', '\nb', '\nB')
    expect(text('a.txt')).toBe('a\r\nB\r\nc\r\n')
  })

  it('keeps relative indentation when re-indenting a nested block', async () => {
    await seeded('a.py', 'def f():\n    if x:\n        go()\n        done()\n')
    await edit('a.py', '    go()\n    done()\n', '    if y:\n        go()\n    done()\n')
    expect(text('a.py')).toBe(
      'def f():\n    if x:\n        if y:\n            go()\n        done()\n',
    )
  })

  it('converts nested tabs to spaces when the file is indented with spaces', async () => {
    await seeded('a.py', 'def f():\n    go()\n    done()\n')
    await edit('a.py', '\tgo()\n\tdone()\n', '\tif y:\n\t\tgo()\n\tdone()\n')
    expect(text('a.py')).toBe('def f():\n    if y:\n        go()\n    done()\n')
  })

  describe('permission preview', () => {
    it('does not include content the session has not read', () => {
      box.file('a.txt', 'secret two\n')
      const [request] = box.requests('edit', { path: 'a.txt', old_string: 'two', new_string: '2' })
      expect(request).toMatchObject({ kind: 'write', tool: 'edit' })
      expect(request).not.toHaveProperty('preview')
    })

    it('is the diff the edit would produce', async () => {
      box.file('a.txt', 'one\ntwo\nthree\n')
      await box.run('read', { path: 'a.txt' })
      const [request] = box.requests('edit', { path: 'a.txt', old_string: 'two', new_string: '2' })
      expect(request).toMatchObject({ kind: 'write', tool: 'edit' })
      expect(request).toHaveProperty(
        'preview',
        '--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+2\n three',
      )
      expect(text('a.txt')).toBe('one\ntwo\nthree\n')
    })

    it('is omitted when the edit cannot be applied', () => {
      box.file('a.txt', 'one\n')
      const [request] = box.requests('edit', { path: 'a.txt', old_string: 'zzz', new_string: '2' })
      expect(request).toMatchObject({ kind: 'write', tool: 'edit' })
      expect(request).not.toHaveProperty('preview')
    })
  })
})
