import { expect, test } from 'vitest'
import { parseInline, parseMarkdown, safeHref } from './parse.ts'

test('only http, https and mailto addresses are links', () => {
  expect(safeHref('https://example.com/a?b=1')).toBe('https://example.com/a?b=1')
  expect(safeHref('mailto:a@example.com')).toBe('mailto:a@example.com')
  for (const bad of [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,x',
    'file:///etc/passwd',
    'vbscript:x',
    '//evil.example',
    '/relative',
    'wanli://x',
  ]) {
    expect(safeHref(bad), bad).toBeUndefined()
  }
})

test('a link to an unsafe address stays text', () => {
  const nodes = parseInline('[click](javascript:alert(1)) and [ok](https://example.com)')
  expect(JSON.stringify(nodes)).not.toContain('"href":"javascript')
  expect(nodes.some((n) => n.t === 'link' && n.href === 'https://example.com')).toBe(true)
})

test('HTML in model output is text, never markup', () => {
  const blocks = parseMarkdown('<img src=x onerror="alert(1)">\n\n<script>alert(1)</script>')
  const kinds = new Set<string>()
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk)
    else if (value && typeof value === 'object') {
      const node = value as { t?: string }
      if (node.t) kinds.add(node.t)
      Object.values(value).forEach(walk)
    }
  }
  walk(blocks)
  expect([...kinds].sort()).toEqual(['p', 'text'])
  expect(JSON.stringify(blocks)).toContain('<script>')
})

test('an image is kept as data, with nothing that loads it', () => {
  const [p] = parseMarkdown('![cat](https://tracker.example/pixel.png)')
  expect(p).toEqual({
    t: 'p',
    children: [{ t: 'image', alt: 'cat', src: 'https://tracker.example/pixel.png' }],
  })
})

test('blocks: heading, fenced code, lists, table', () => {
  const blocks = parseMarkdown(
    [
      '# Title',
      '',
      '```js a.js',
      'let a = 1',
      '```',
      '',
      '- one',
      '- two',
      '',
      '1. x',
      '',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
    ].join('\n'),
  )
  expect(blocks.map((b) => b.t)).toEqual(['h', 'code', 'list', 'list', 'table'])
  expect(blocks[1]).toEqual({ t: 'code', info: 'js a.js', text: 'let a = 1' })
  expect(blocks[2]).toMatchObject({ ordered: false })
  expect(blocks[3]).toMatchObject({ ordered: true })
})

test('an unclosed fence while streaming is still a code block', () => {
  expect(parseMarkdown('```ts\nconst a')).toEqual([{ t: 'code', info: 'ts', text: 'const a' }])
})

test('deep nesting and long hostile input end', () => {
  expect(() => parseMarkdown('>'.repeat(5000) + ' x')).not.toThrow()
  expect(() => parseInline('*'.repeat(20_000))).not.toThrow()
  expect(() => parseInline('['.repeat(20_000))).not.toThrow()
})

test('a bare link keeps balanced parentheses and code keeps its tabs', () => {
  const link = JSON.stringify(
    parseMarkdown('见 https://a.example/wiki/Foo_(bar)。 (https://a.example/x)'),
  )
  expect(link).toContain('"href":"https://a.example/wiki/Foo_(bar)"')
  expect(link).toContain('"href":"https://a.example/x"')
  const code = JSON.stringify(parseMarkdown('```make\nall:\n\tcc a.c\n```\n\tafter'))
  expect(code).toContain('all:\\n\\tcc a.c')
})

test('tabs indent lists and survive in code that is nested, quoted or indented', () => {
  const nested = parseMarkdown('```` ```inline``` ````\n- a\n\t- b')
  expect(nested.at(-1)).toMatchObject({ t: 'list', items: [[{}, { t: 'list' }]] })
  const inList = JSON.stringify(parseMarkdown('- step\n\n  ```py\n  if x:\n  \treturn 1\n  ```'))
  expect(inList).toContain('if x:\\n\\treturn 1')
  const quoted = JSON.stringify(parseMarkdown('> ```make\n> all:\n> \tcc a.c\n> ```'))
  expect(quoted).toContain('all:\\n\\tcc a.c')
  const tabQuoted = JSON.stringify(parseMarkdown('>\t```make\n>\tall:\n>\t\tcc a.c\n>\t```'))
  expect(tabQuoted).toContain('"t":"code"')
  expect(tabQuoted).toContain('all:\\n\\tcc a.c')
  const indented = JSON.stringify(parseMarkdown('  ```py\n  if x:\n  \treturn 1\n  ```'))
  expect(indented).toContain('if x:\\n\\treturn 1')
})
