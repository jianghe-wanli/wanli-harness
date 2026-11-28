import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '../core/types.ts'
import { main } from './index.ts'
import { createMarkdownStream } from './markdown.ts'
import { Printer } from './printer.ts'
import { createRenderer } from './render.ts'
import { createStyle } from './style.ts'
import { call, cli, fakeWorld, tempDir } from './testkit.test.ts'

const ESC = '\u001b'
const SGR_RE = /\u001b\[\d+m/g

function stripAnsi(text: string): string {
  return text.replace(SGR_RE, '')
}

function renderEvents(events: AgentEvent[], styled: boolean): string {
  let text = ''
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      text += chunk.toString('utf8')
      done()
    },
  })
  const draw = createRenderer({
    out: new Printer(stream),
    style: createStyle(styled),
    showText: true,
    transient: false,
  })
  for (const event of events) draw(event)
  return text
}

function streamText(chunks: string[], styled = true): string {
  const events: AgentEvent[] = chunks.map((text) => ({ type: 'text_delta', text }))
  events.push({
    type: 'assistant_message',
    message: { role: 'assistant', content: chunks.join('') },
    usage: { inputTokens: 1, outputTokens: 1 },
  })
  return renderEvents(events, styled)
}

describe('CLI Markdown rendering (TTY / style.enabled)', () => {
  it('renders headings # through ###### with level styling and strips markers', () => {
    const out = streamText([
      '# Heading 1\n',
      '## Heading 2 ##\n',
      '### Heading 3\n',
      '#### Heading 4\n',
      '###### Heading 6\n',
      'Not #1 heading\n',
    ])

    expect(out).toContain(`${ESC}[1m${ESC}[4m${ESC}[36mHeading 1${ESC}[39m${ESC}[24m${ESC}[22m\n`)
    expect(out).toContain(`${ESC}[1m${ESC}[36mHeading 2${ESC}[39m${ESC}[22m\n`)
    expect(out).toContain(`${ESC}[1mHeading 3${ESC}[22m\n`)
    expect(out).toContain(`${ESC}[36mHeading 4${ESC}[39m\n`)
    expect(out).toContain(`${ESC}[36mHeading 6${ESC}[39m\n`)
    expect(stripAnsi(out)).toContain('Not #1 heading\n')
    expect(stripAnsi(out)).not.toContain('## Heading 2 ##')
  })

  it('renders inline formatting inside headings without losing heading styles', () => {
    const out = streamText(['## Using `render` safely\n'])
    expect(out).toBe(
      `${ESC}[1m${ESC}[36mUsing ${ESC}[39m${ESC}[22m` +
        `${ESC}[1m${ESC}[33mrender${ESC}[39m${ESC}[22m` +
        `${ESC}[1m${ESC}[36m safely${ESC}[39m${ESC}[22m\n`,
    )
  })

  it('renders **bold** text and nested inline code inside bold', () => {
    const out = streamText(['This is **bold** and **`boldCode`** and 2 * 3.\n'])
    expect(out).toContain(`${ESC}[1mbold${ESC}[22m`)
    expect(out).toContain(`${ESC}[1m${ESC}[33mboldCode${ESC}[39m${ESC}[22m`)
    expect(stripAnsi(out)).toBe('This is bold and boldCode and 2 * 3.\n')
  })

  it('renders inline `code` with single and multi-backtick delimiters', () => {
    const out = streamText(['Run `npm test` or `` echo `hi` `` now.\n'])
    expect(out).toContain(`${ESC}[33mnpm test${ESC}[39m`)
    expect(out).toContain(`${ESC}[33mecho \`hi\`${ESC}[39m`)
    expect(stripAnsi(out)).toBe('Run npm test or echo `hi` now.\n')
  })

  it('renders fenced code blocks with language badge and ignores markdown inside them', () => {
    const out = streamText(['```ts\n', '# not a heading\n', 'const x = `**literal**`\n', '```\n'])
    const plain = stripAnsi(out)
    expect(out).toContain(`${ESC}[36mts${ESC}[39m`)
    expect(plain).toContain('─── ts ─')
    expect(plain).toContain('  # not a heading\n')
    expect(plain).toContain('  const x = `**literal**`\n')
    expect(plain).toContain('─'.repeat(40))
    expect(plain).not.toContain('```')
  })

  it('supports tilde fences, 4-backtick nested fences, and single-line ```inline``` code', () => {
    const out = streamText([
      '~~~~md\n',
      '```js\n',
      'ok()\n',
      '```\n',
      '~~~~\n',
      'Inline ```code``` on one line.\n',
    ])
    const plain = stripAnsi(out)
    expect(plain).toContain('─── md ─')
    expect(plain).toContain('  ```js\n')
    expect(plain).toContain('  ok()\n')
    expect(plain).toContain('  ```\n')
    expect(out).toContain(`${ESC}[33mcode${ESC}[39m`)
  })

  it('renders unordered (- / * / +) and ordered (1. ) lists including nested items', () => {
    const out = streamText([
      '- first **bold**\n',
      '  * nested `code`\n',
      '+ plus item\n',
      '1. step one\n',
      '  2. nested step\n',
    ])
    expect(out).toContain(`${ESC}[36m•${ESC}[39m first ${ESC}[1mbold${ESC}[22m\n`)
    expect(out).toContain(`  ${ESC}[36m•${ESC}[39m nested ${ESC}[33mcode${ESC}[39m\n`)
    expect(out).toContain(`${ESC}[36m•${ESC}[39m plus item\n`)
    expect(out).toContain(`${ESC}[36m1.${ESC}[39m step one\n`)
    expect(out).toContain(`  ${ESC}[36m2.${ESC}[39m nested step\n`)
  })
})

describe('streaming chunk splits and flushing', () => {
  it('handles markers split across arbitrary deltas (* + *bold* + *, `co + de`, `` + `ts)', () => {
    const splitBold = streamText(['*', '*bold*', '*'])
    expect(splitBold).toBe(`${ESC}[1mbold${ESC}[22m\n`)

    const splitCode = streamText(['Use `co', 'de` here'])
    expect(splitCode).toBe(`Use ${ESC}[33mcode${ESC}[39m here\n`)

    const splitFence = streamText(['``', '`ts\n', 'const a = 1\n', '`', '``'])
    const plainFence = stripAnsi(splitFence)
    expect(splitFence).toContain(`${ESC}[36mts${ESC}[39m`)
    expect(plainFence).toContain('─── ts ─')
    expect(plainFence).toContain('  const a = 1\n')
    expect(plainFence).not.toContain('```')

    const splitHeading = streamText(['#', '# Split ', 'Title\n'])
    expect(splitHeading).toBe(`${ESC}[1m${ESC}[36mSplit Title${ESC}[39m${ESC}[22m\n`)

    const splitLists = streamText(['-', ' bullet\n', '1', '. ordered\n'])
    expect(splitLists).toBe(`${ESC}[36m•${ESC}[39m bullet\n${ESC}[36m1.${ESC}[39m ordered\n`)
  })

  it('produces identical output whether streamed 1 char at a time or all at once', () => {
    const doc = [
      '# Title\n\n',
      'Intro with **bold**, `inline code`, and \\*escaped\\*.\n\n',
      '- item **one**\n',
      '  1. sub `two`\n',
      '  2. sub **three**\n\n',
      '```json\n{"ok": true}\n```\n\n',
      'Tail without trailing newline and **bold**',
    ].join('')

    const whole = streamText([doc])
    const charByChar = streamText([...doc])
    expect(charByChar).toBe(whole)
  })

  it('flushes unclosed markers at assistant_message without losing any characters', () => {
    expect(stripAnsi(streamText(['hello **unclosed']))).toBe('hello **unclosed\n')
    expect(stripAnsi(streamText(['hello `unclosed']))).toBe('hello `unclosed\n')
    expect(stripAnsi(streamText(['trailing *']))).toBe('trailing *\n')
    expect(stripAnsi(streamText(['trailing \\']))).toBe('trailing \\\n')
    expect(stripAnsi(streamText(['```ts']))).toBe('```ts\n')

    const unclosedFence = streamText(['```ts\nconst x = 1'])
    expect(stripAnsi(unclosedFence)).toContain('  const x = 1\n')
    expect(stripAnsi(unclosedFence)).toContain('─'.repeat(40))
  })

  it('renders non-streamed assistant_message markdown content when no text_delta arrived', () => {
    const out = renderEvents(
      [
        { type: 'reasoning_delta', text: 'checking' },
        {
          type: 'assistant_message',
          message: { role: 'assistant', content: '## Summary\n- **done** with `task`' },
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ],
      true,
    )

    expect(stripAnsi(out)).toBe(
      ['┌─ thinking', '│ checking', '└─', '', 'Summary', '• done with task', ''].join('\n'),
    )
    expect(out).toContain(`${ESC}[1m${ESC}[36mSummary${ESC}[39m${ESC}[22m`)
    expect(out).toContain(`${ESC}[1mdone${ESC}[22m`)
    expect(out).toContain(`${ESC}[33mtask${ESC}[39m`)
  })

  it('flushes buffered Markdown before tool calls, turn_end, and explicit renderer.flush()', () => {
    let text = ''
    const stream = new Writable({
      write(chunk: Buffer, _encoding, done) {
        text += chunk.toString('utf8')
        done()
      },
    })
    const renderer = createRenderer({
      out: new Printer(stream),
      style: createStyle(true),
      showText: true,
      transient: true,
    })

    renderer({ type: 'text_delta', text: 'Checking **unclosed' })
    renderer({ type: 'tool_start', call: call('c1', 'read', { path: '/a.ts' }) })
    renderer({
      type: 'tool_end',
      call: call('c1', 'read', { path: '/a.ts' }),
      result: { content: 'ok' },
      durationMs: 3,
    })
    renderer({ type: 'text_delta', text: 'Next `part' })
    renderer.flush()

    const plain = stripAnsi(text)
    expect(plain).toContain('Checking **unclosed\n')
    expect(plain).toContain('✓ read /a.ts (3ms)\n')
    expect(plain).toContain('Next `part\n')
  })
})

describe('reasoning separation', () => {
  it('draws thinking with clear start, dim bar prefix, end marker and gap before reply', () => {
    const out = renderEvents(
      [
        { type: 'reasoning_delta', text: '\nFirst ' },
        { type: 'reasoning_delta', text: 'line.\n\nSecond line.' },
        { type: 'text_delta', text: '\n\n# Answer\nHere is **42**.' },
        {
          type: 'assistant_message',
          message: { role: 'assistant', content: '# Answer\nHere is **42**.' },
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ],
      true,
    )

    expect(stripAnsi(out)).toBe(
      [
        '┌─ thinking',
        '│ First line.',
        '│',
        '│ Second line.',
        '└─',
        '',
        'Answer',
        'Here is 42.',
        '',
      ].join('\n'),
    )
    expect(out).toContain(`${ESC}[2m┌─ thinking${ESC}[22m`)
    expect(out).toContain(`${ESC}[2m│ ${ESC}[22m`)
    expect(out).toContain(`${ESC}[2m└─${ESC}[22m`)
    expect(out).toContain(`${ESC}[1m${ESC}[4m${ESC}[36mAnswer${ESC}[39m${ESC}[24m${ESC}[22m`)
    expect(out).toContain(`${ESC}[1m42${ESC}[22m`)
  })

  it('closes reasoning cleanly when transitioning to a tool call, subagent, or turn_end', () => {
    const out = renderEvents(
      [
        { type: 'reasoning_delta', text: 'Need to inspect.' },
        {
          type: 'assistant_message',
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [call('c1', 'read', { path: '/x.ts' })],
          },
          usage: { inputTokens: 1, outputTokens: 1 },
        },
        { type: 'tool_start', call: call('c1', 'read', { path: '/x.ts' }) },
        {
          type: 'tool_end',
          call: call('c1', 'read', { path: '/x.ts' }),
          result: { content: 'ok' },
          durationMs: 2,
        },
        { type: 'reasoning_delta', text: 'Done thinking' },
        { type: 'turn_end', reason: 'aborted' },
      ],
      true,
    )

    const plain = stripAnsi(out)
      .replace(/\r\u001b\[2K/g, '')
      .replace(/\r/g, '')
    expect(plain).toContain('┌─ thinking\n│ Need to inspect.\n└─\n')
    expect(plain).toContain('✓ read /x.ts (2ms)\n')
    expect(plain).toContain('┌─ thinking\n│ Done thinking\n└─\n[interrupted]\n')
  })

  it('flushes reasoning cleanly on mid-turn error in interactive TTY mode', async () => {
    const world = fakeWorld()
    const stdin: PassThrough & { isTTY?: boolean } = new PassThrough()
    stdin.isTTY = true
    let outText = ''
    const stdout: Writable & { isTTY?: boolean } = new Writable({
      write(chunk: Buffer, _enc, done) {
        outText += chunk.toString('utf8')
        done()
      },
    })
    stdout.isTTY = true
    const stderr: Writable & { isTTY?: boolean } = new Writable({
      write(_chunk: Buffer, _enc, done) {
        done()
      },
    })
    stderr.isTTY = true

    stdin.end('go\r/exit\r')
    const exit = await main([], {
      cwd: tempDir(),
      stdin,
      stdout,
      stderr,
      env: {},
      createApp: async (opts) => {
        const app = await world.createApp(opts)
        return {
          ...app,
          async run(_session, _input, runOpts) {
            runOpts?.onEvent?.({ type: 'reasoning_delta', text: 'partial thought' })
            throw new Error('stream dropped')
          },
        }
      },
    })

    expect(exit).toBe(0)
    const plain = stripAnsi(outText)
    expect(plain).toContain('┌─ thinking\n│ partial thought\n└─\nerror: stream dropped\n')
  })
})

describe('non-TTY / NO_COLOR / headless preservation and sanitization', () => {
  it('keeps style.enabled === false output verbatim unchanged with zero ANSI escapes', () => {
    const markdown = '# Heading\n\n- **bold** and `code`\n1. ordered\n```ts\nconst x = 1\n```\n'
    const out = renderEvents(
      [
        { type: 'reasoning_delta', text: 'thinking line 1\nline 2' },
        { type: 'text_delta', text: markdown },
        {
          type: 'assistant_message',
          message: { role: 'assistant', content: markdown },
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ],
      false,
    )

    expect(out).toBe(`thinking line 1\nline 2\n${markdown}`)
    expect(out).not.toContain(ESC)
  })

  it('keeps non-TTY interactive, NO_COLOR TTY, and headless -p stdout verbatim with zero ANSI', async () => {
    const markdown = '# Heading\n\n- **bold** and `code`\n```ts\nconst a = 1\n```'

    const piped = cli({ steps: [{ text: markdown }] })
    expect(await piped.run([], 'go\n/exit\n')).toBe(0)
    expect(piped.out()).toContain(`${markdown}\n`)
    expect(piped.out()).not.toContain(ESC)

    const noColor = cli({ steps: [{ text: markdown }] }, { tty: true, env: { NO_COLOR: '1' } })
    expect(await noColor.run([], 'go\r/exit\r')).toBe(0)
    expect(noColor.out()).toContain(`${markdown}\n`)
    expect(noColor.out()).not.toMatch(SGR_RE)

    const dumb = cli({ steps: [{ text: markdown }] }, { tty: true, env: { TERM: 'dumb' } })
    expect(await dumb.run([], 'go\r/exit\r')).toBe(0)
    expect(dumb.out()).toContain(`${markdown}\n`)
    expect(dumb.out()).not.toMatch(SGR_RE)

    const headless = cli({ steps: [{ text: markdown }] }, { tty: true })
    expect(await headless.run(['-p', 'go'])).toBe(0)
    expect(headless.out()).toBe(`${markdown}\n`)
    expect(headless.out()).not.toContain(ESC)
  })

  it('strips untrusted ESC and control sequences inside Markdown, code blocks, and reasoning', () => {
    const events: AgentEvent[] = [
      { type: 'reasoning_delta', text: `think ${ESC}]0;owned\u0007\u009b2Jhere` },
      {
        type: 'text_delta',
        text: [
          `# Title ${ESC}[31mbad\n`,
          `- **bold${ESC}[2J** and \`code${ESC}[1A\`\n`,
          '```sh\n',
          `echo ${ESC}]0;pwn\u0007\n`,
          '```\n',
        ].join(''),
      },
      {
        type: 'assistant_message',
        message: { role: 'assistant', content: 'done' },
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ]

    const ttyOut = renderEvents(events, true)
    expect(ttyOut).not.toContain('\u0007')
    expect(ttyOut).not.toContain('\u009b')
    expect(ttyOut).not.toContain(`${ESC}]0;`)
    expect(ttyOut).not.toContain(`${ESC}[2J`)
    expect(ttyOut).not.toContain(`${ESC}[31m`)
    expect(ttyOut).not.toContain(`${ESC}[1A`)
    const plain = stripAnsi(ttyOut)
    expect(plain).toContain('│ think ]0;owned2Jhere')
    expect(plain).toContain('Title [31mbad')
    expect(plain).toContain('bold[2J')
    expect(plain).toContain('code[1A')
    expect(plain).toContain('  echo ]0;pwn')

    const plainOut = renderEvents(events, false)
    expect(plainOut).not.toContain(ESC)
    expect(plainOut).not.toContain('\u0007')
    expect(plainOut).not.toContain('\u009b')
  })

  it('createMarkdownStream works independently when flushed mid-fence', () => {
    let out = ''
    const md = createMarkdownStream((chunk) => {
      out += chunk
    }, createStyle(true))
    md.push('```py\nprint("hi")')
    md.flush()
    expect(stripAnsi(out)).toContain('─── py ─')
    expect(stripAnsi(out)).toContain('  print("hi")\n')
    expect(stripAnsi(out)).toContain('─'.repeat(40))
  })
})
