import { describe, expect, it } from 'vitest'
import { decodeEntities, htmlToMarkdown } from './html.ts'

const md = (html: string, base?: string): string =>
  htmlToMarkdown(html, base === undefined ? undefined : new URL(base)).text

describe('htmlToMarkdown', () => {
  it('keeps headings, paragraphs and inline marks', () => {
    expect(
      md('<h1>Title</h1><p>One <b>bold</b> and <em>soft</em> and <code>x()</code>.</p><p>Two</p>'),
    ).toBe('# Title\n\nOne **bold** and *soft* and `x()`.\n\nTwo')
  })

  it('reads the title and drops scripts, styles and comments', () => {
    const page = htmlToMarkdown(
      '<html><head><title> My &amp; Page </title><style>p{}</style></head><body><!-- <p>hidden</p> --><script>if (a < b) { alert("</p>") }</script><noscript>no</noscript><p>shown</p></body></html>',
    )
    expect(page.title).toBe('My & Page')
    expect(page.text).toBe('shown')
  })

  it('resolves links against the page and keeps only web and mail links', () => {
    expect(md('<a href="../b?x=1&amp;y=2">B</a>', 'https://example.test/a/c/')).toBe(
      '[B](https://example.test/a/b?x=1&y=2)',
    )
    expect(md('<a href="javascript:alert(1)">J</a> <a href="data:text/html,x">D</a>')).toBe('J D')
    expect(md('<a href="#top">same page</a>', 'https://example.test/')).toBe('same page')
  })

  it('writes lists, nested lists and numbered lists', () => {
    expect(md('<ul><li>one</li><li>two<ul><li>inner</li></ul></li></ul>')).toBe(
      '- one\n- two\n  - inner',
    )
    expect(md('<ol start="3"><li>c</li><li>d</li></ol>')).toBe('3. c\n4. d')
  })

  it('keeps code blocks as they are', () => {
    expect(md('<pre><code>def f(x):\n    return x &lt; 1\n</code></pre>')).toBe(
      '```\ndef f(x):\n    return x < 1\n```',
    )
  })

  it('leaves trailing spaces and blank lines inside code alone', () => {
    expect(md('<p>a   </p><pre>s = """x  \n\n\n\ny"""</pre>')).toBe(
      'a\n\n```\ns = """x  \n\n\n\ny"""\n```',
    )
  })

  it('resolves links against the first base element', () => {
    const html =
      '<base href="/v2/docs/"><base href="https://other.example.test/"><a href="api.html">API</a>'
    const at = 'https://docs.example.test/guide/index.html'
    expect(md(html, at)).toBe('[API](https://docs.example.test/v2/docs/api.html)')
    expect(md('<base href="javascript:1"><a href="b.html">B</a>', at)).toBe(
      '[B](https://docs.example.test/guide/b.html)',
    )
  })

  it('points fragment links at the base page and ignores an oversized base', () => {
    const at = 'https://docs.example.test/guide/index.html'
    expect(md('<base href="/other.html"><a href="#s">S</a>', at)).toBe(
      '[S](https://docs.example.test/other.html#s)',
    )
    expect(md('<a href="#s">S</a>', at)).toBe('S')
    expect(md(`<base href="/${'a'.repeat(5000)}/"><a href="b.html">B</a>`, at)).toBe(
      '[B](https://docs.example.test/guide/b.html)',
    )
  })

  it('handles long runs of spaces inside code quickly', () => {
    const started = Date.now()
    const { text } = htmlToMarkdown(`<pre>${' '.repeat(300_000)}x</pre>`)
    expect(text.length).toBeGreaterThan(300_000)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('writes simple tables and quotes', () => {
    expect(md('<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>')).toBe(
      '| A | B |\n| --- | --- |\n| 1 | 2 |',
    )
    expect(md('<blockquote><p>said</p></blockquote>')).toBe('> said')
  })

  it('shows the alt text of an image and never its source', () => {
    expect(md('<img src="https://tracker.test/p.gif" alt="A cat">')).toBe('[image: A cat]')
    expect(md('<img src="https://tracker.test/p.gif">')).toBe('')
  })

  it('collapses whitespace and survives broken markup', () => {
    expect(md('  <p>a\n\n   b</p>\n\n\n<div>c</div> ')).toBe('a b\n\nc')
    expect(md('<p>open <b>never closed')).toBe('open **never closed')
    expect(md('a < b and <')).toBe('a < b and <')
    expect(md('<div title="a > b">text</div>')).toBe('text')
    expect(md('</p></div>stray')).toBe('stray')
  })

  it('stays fast on hostile input', () => {
    const cases = [
      '<'.repeat(300_000),
      '<div>'.repeat(200_000),
      '<a href="'.repeat(100_000),
      '<!--'.repeat(200_000),
      '<blockquote><ul><li>'.repeat(100_000) + 'x',
      '&'.repeat(300_000),
      '<script>'.repeat(100_000),
    ]
    const started = Date.now()
    for (const html of cases) htmlToMarkdown(html)
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

describe('decodeEntities', () => {
  it('decodes named and numeric entities and leaves the rest', () => {
    expect(decodeEntities('&lt;a&gt; &amp;amp; &quot;q&quot; &#39;s&#x27; &nbsp;|&copy;')).toBe(
      '<a> &amp; "q" \'s\'  |©',
    )
    expect(decodeEntities('&unknown; &#xD800; &#99999999; & alone')).toBe(
      '&unknown; \ufffd \ufffd & alone',
    )
  })
})
