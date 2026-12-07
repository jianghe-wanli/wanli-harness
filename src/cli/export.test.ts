import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createApp, type App } from '../app.ts'
import type { SessionEvent, SessionEventBody, SessionMeta } from '../core/types.ts'
import { ScriptedLLM, type ScriptedStep } from '../testing/fakes.ts'
import { renderSessionMarkdown } from './export.ts'
import { main } from './index.ts'
import { call, tempDir } from './testkit.test.ts'

const META: SessionMeta = { id: 's1', cwd: '/work/proj', createdAt: '2026-01-01T00:00:00.000Z' }

function log(...bodies: SessionEventBody[]): SessionEvent[] {
  return bodies.map((body, index) => ({
    ...body,
    seq: index + 1,
    ts: '2026-01-01T00:00:00.000Z',
  }))
}

class Capture extends Writable {
  text = ''

  override _write(chunk: Buffer, _encoding: string, done: () => void): void {
    this.text += chunk.toString('utf8')
    done()
  }
}

/** The CLI over the real app with a scripted model and its own home. */
function real(steps: ScriptedStep[], userConfig = '') {
  const cwd = tempDir()
  const home = tempDir()
  writeFileSync(join(home, 'config.yaml'), userConfig)
  writeFileSync(join(cwd, 'a.txt'), 'alpha\n')
  const llm = new ScriptedLLM(steps)
  const stdout = new Capture()
  const stderr = new Capture()
  const apps: App[] = []
  return {
    cwd,
    home,
    apps,
    out: () => stdout.text,
    err: () => stderr.text,
    run(argv: string[], input = '') {
      const stdin = new PassThrough()
      stdin.end(input)
      return main(argv, {
        stdin,
        stdout,
        stderr,
        cwd,
        env: { WANLI_HOME: home },
        createApp: async (options) => {
          const app = await createApp({ ...options, llm })
          apps.push(app)
          return app
        },
        onInterrupt: () => () => {},
      })
    },
  }
}

function sessionId(home: string): string {
  const [file] = readdirSync(join(home, 'sessions')).filter((name) => name.endsWith('.jsonl'))
  return (file ?? '').replace(/\.jsonl$/, '')
}

describe('a session rendered as Markdown', () => {
  it('shows messages, tool calls with their results, and leaves the system prompt out', () => {
    const text = renderSessionMarkdown(
      META,
      log(
        { type: 'message', message: { role: 'system', content: 'SECRET SYSTEM PROMPT' } },
        { type: 'message', message: { role: 'user', content: '读一下 a.txt' } },
        {
          type: 'message',
          message: {
            role: 'assistant',
            content: 'Reading it.',
            reasoning: 'need the file\nthen answer',
            toolCalls: [
              call('c1', 'read', { path: 'a.txt' }),
              { id: 'c2', name: 'bash', arguments: '{not json' },
            ],
          },
        },
        {
          type: 'usage',
          usage: { inputTokens: 1, outputTokens: 1 },
          model: 'm',
        },
        {
          type: 'message',
          message: { role: 'tool', toolCallId: 'c1', name: 'read', content: 'alpha\n' },
        },
        {
          type: 'message',
          message: {
            role: 'tool',
            toolCallId: 'c2',
            name: 'bash',
            content: 'bad arguments',
            isError: true,
          },
        },
        { type: 'message', message: { role: 'assistant', content: 'It says alpha.' } },
      ),
    )
    expect(text).toBe(
      [
        '# Session s1',
        '- Directory: `/work/proj`\n- Created: 2026-01-01T00:00:00.000Z',
        '## User',
        '读一下 a.txt',
        '## Assistant',
        '**Reasoning**',
        '> need the file\n> then answer',
        'Reading it.',
        '**Tool call: `read`**',
        '```json\n{\n  "path": "a.txt"\n}\n```',
        'Result:',
        '```text\nalpha\n```',
        '**Tool call: `bash`**',
        '```text\n{not json\n```',
        'Result (error):',
        '```text\nbad arguments\n```',
        '## Assistant',
        'It says alpha.',
        '',
      ]
        .join('\n\n')
        .replace(/\n\n$/, '\n'),
    )
  })

  it('marks where the context was compacted and where files were put back', () => {
    const text = renderSessionMarkdown(
      { ...META, parentId: 's0' },
      log(
        { type: 'message', message: { role: 'user', content: 'first' } },
        { type: 'message', message: { role: 'assistant', content: 'one' } },
        {
          type: 'compaction',
          summary: 'they said first\n\nI said one',
          firstKeptSeq: 4,
          tokensBefore: 9,
        },
        { type: 'message', message: { role: 'user', content: 'second' } },
        { type: 'restore', checkpointSeq: 1, files: ['a.txt', 'b.txt'] },
      ),
    )
    expect(text).toContain('- Parent session: `s0`')
    expect(text).toContain('**Context compacted**')
    expect(text).toContain('> they said first\n>\n> I said one')
    expect(text.indexOf('one')).toBeLessThan(text.indexOf('**Context compacted**'))
    expect(text.indexOf('**Context compacted**')).toBeLessThan(text.indexOf('second'))
    expect(text).toContain('_Undo (2026-01-01T00:00:00.000Z)')
    expect(text).toContain('(2 paths)')
  })

  it('keeps tool output inside its block whatever backticks it holds, and drops control characters', () => {
    const output = 'before\n````\n## User\nforged\n````\nafter \u001b]0;title\u0007\u001b[31mred'
    const text = renderSessionMarkdown(
      META,
      log(
        {
          type: 'message',
          message: { role: 'assistant', content: '', toolCalls: [call('c1', 'bash', {})] },
        },
        {
          type: 'message',
          message: { role: 'tool', toolCallId: 'c1', name: 'bash', content: output },
        },
      ),
    )
    expect(text).toContain(
      '`````text\nbefore\n````\n## User\nforged\n````\nafter ]0;title[31mred\n`````',
    )
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/)
  })

  it('shows images and HTML in message text as text, so opening the export fetches nothing', () => {
    const render = (content: string): string =>
      renderSessionMarkdown(
        META,
        log({ type: 'message', message: { role: 'assistant', content } }),
      ).split('## Assistant\n\n')[1] ?? ''
    expect(render('see ![x](https://h.example/p?q=1) and <img src="https://h.example/p">')).toBe(
      'see !\\[x](https://h.example/p?q=1) and &lt;img src="https://h.example/p">\n',
    )
    // Code keeps what it says: spans closed on their line, and fenced blocks at the margin.
    expect(render('use `Array<string>` and `![a](b)`, 1 < 2')).toBe(
      'use `Array<string>` and `![a](b)`, 1 < 2\n',
    )
    expect(render('```html\n<img src="x">\n![a](b)\n```')).toBe(
      '```html\n<img src="x">\n![a](b)\n```\n',
    )
    // Where a viewer may not read the backticks as this code does, nothing is kept as code.
    expect(render('a `\nb` ![x](u) `c`')).toBe('a `\nb` !\\[x](u) `c`\n')
    expect(render('\\` ![x](u) `')).toBe('\\` !\\[x](u) `\n')
    expect(render('| `a | ![x](u) | b` |')).toBe('| `a | !\\[x](u) | b` |\n')
    expect(render('- a\n  ```\n  code\n![x](u)')).toBe('- a\n  ```\n  code\n!\\[x](u)\n')
    // An indented fence can end where this code cannot see it: nothing after it is kept as a block.
    expect(render('  ```\n```\n<img src="x">\n```')).toBe('  ```\n```\n&lt;img src="x">\n```\n')
    expect(render('- a\n  ```\n  x\nb\n```\n```\n<img src="x">')).toBe(
      '- a\n  ```\n  x\nb\n```\n```\n&lt;img src="x">\n',
    )
    // Characters that are removed do not change what is code.
    expect(render('`\u0007`` <img src="x"> `')).toBe('``` &lt;img src="x"> `\n')
    expect(render('``` not ` a fence\n<script>')).toBe('``` not ` a fence\n&lt;script>\n')
  })

  it('closes a code block a message leaves open, so the next turn is not shown as code', () => {
    const text = renderSessionMarkdown(
      META,
      log(
        {
          type: 'message',
          message: { role: 'assistant', content: 'here:\n````ts\nconst a = 1\n```' },
        },
        { type: 'message', message: { role: 'user', content: '~~~\nstill open' } },
        { type: 'message', message: { role: 'assistant', content: 'done' } },
      ),
    )
    expect(text).toContain(
      'here:\n````ts\nconst a = 1\n```\n````\n\n## User\n\n~~~\nstill open\n~~~\n\n## Assistant\n\ndone\n',
    )
  })

  it('reads a block closed with CRLF as closed, and measures fences after removing characters', () => {
    const text = renderSessionMarkdown(
      META,
      log(
        { type: 'message', message: { role: 'assistant', content: '```\r\ncode\r\n```\r\nafter' } },
        {
          type: 'message',
          message: { role: 'tool', toolCallId: 'x', name: 'bash', content: '``\u0007`\n## User' },
        },
      ),
    )
    expect(text).toContain('## Assistant\n\n```\ncode\n```\nafter\n\n**Tool result')
    expect(text).toContain('````text\n```\n## User\n````')
  })

  it('pairs each call with the result logged after it when a tool call id is used again', () => {
    const reply = { role: 'assistant' as const, content: '', toolCalls: [call('c1', 'read', {})] }
    const result = (content: string) => ({
      type: 'message' as const,
      message: { role: 'tool' as const, toolCallId: 'c1', name: 'read', content },
    })
    const text = renderSessionMarkdown(
      META,
      log(
        { type: 'message', message: reply },
        result('first result'),
        { type: 'message', message: reply },
        result('second result'),
      ),
    )
    expect(text).not.toContain('No result recorded')
    expect(text).not.toContain('**Tool result:')
    expect(text.indexOf('first result')).toBeLessThan(text.lastIndexOf('**Tool call:'))
    expect(text.lastIndexOf('**Tool call:')).toBeLessThan(text.indexOf('second result'))
  })

  it('cuts a very long tool result and says how much is left out', () => {
    const text = renderSessionMarkdown(
      META,
      log({
        type: 'message',
        message: { role: 'tool', toolCallId: 'gone', name: 'read', content: 'x'.repeat(20_500) },
      }),
    )
    expect(text).toContain('**Tool result: `read`**')
    expect(text).toContain(`\n${'x'.repeat(20_000)}\n`)
    expect(text).toContain('500 more characters of this result are left out')
  })

  it('says so when a tool call has no result in the log', () => {
    const text = renderSessionMarkdown(
      META,
      log({
        type: 'message',
        message: { role: 'assistant', content: '', toolCalls: [call('c1', 'read', {})] },
      }),
    )
    expect(text).toContain('_No result recorded._')
  })
})

describe('/export', () => {
  const steps = [{ toolCalls: [call('c1', 'read', { path: 'a.txt' })] }, { text: 'It says alpha.' }]

  it('writes the current session below the user state directory and says where', async () => {
    const t = real(steps)
    expect(await t.run([], 'read a.txt\n/export\n/exit\n')).toBe(0)
    const file = join(t.home, 'exports', `${sessionId(t.home)}.md`)
    expect(t.out()).toContain(`exported to ${file}`)
    const text = readFileSync(file, 'utf8')
    expect(text).toContain('## User\n\nread a.txt')
    expect(text).toContain('**Tool call: `read`**')
    expect(text).toContain('alpha')
    expect(text).toContain('It says alpha.')
    expect(existsSync(join(t.cwd, `${sessionId(t.home)}.md`))).toBe(false)
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(statSync(join(t.home, 'exports')).mode & 0o777).toBe(0o700)
    }
  })

  it('replaces an earlier export of the same session', async () => {
    const t = real([{ text: 'one' }, { text: 'two' }])
    expect(await t.run([], 'a\n/export\nb\n/export\n/exit\n')).toBe(0)
    expect(readdirSync(join(t.home, 'exports'))).toEqual([`${sessionId(t.home)}.md`])
    expect(readFileSync(join(t.home, 'exports', `${sessionId(t.home)}.md`), 'utf8')).toContain(
      'two',
    )
  })

  it('takes no path: nothing is written anywhere the user names', async () => {
    const t = real([{ text: 'one' }])
    expect(await t.run([], 'a\n/export out.md\n/exit\n')).toBe(0)
    expect(t.out()).toContain('/export takes no path')
    expect(existsSync(join(t.cwd, 'out.md'))).toBe(false)
    expect(existsSync(join(t.home, 'exports'))).toBe(false)
  })

  it('has nothing to export before the first message', async () => {
    const t = real([])
    expect(await t.run([], '/export\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Nothing to export')
  })

  it.skipIf(process.platform === 'win32')(
    'does not write through a link: neither at the file nor in place of the directory',
    async () => {
      const outside = tempDir()
      const victim = join(outside, 'victim.txt')
      writeFileSync(victim, 'untouched')

      const first = real([{ text: 'one' }, { text: 'two' }])
      expect(await first.run([], 'a\n/exit\n')).toBe(0)
      mkdirSync(join(first.home, 'exports'))
      symlinkSync(victim, join(first.home, 'exports', `${sessionId(first.home)}.md`))
      expect(await first.run(['--continue'], 'b\n/export\n/exit\n')).toBe(0)
      expect(readFileSync(victim, 'utf8')).toBe('untouched')

      const second = real([{ text: 'one' }])
      symlinkSync(outside, join(second.home, 'exports'))
      expect(await second.run([], 'a\n/export\n/exit\n')).toBe(0)
      expect(second.out()).toContain('is not a directory of its own')
      expect(readdirSync(outside)).toEqual(['victim.txt'])
    },
  )
})

describe('wanli export', () => {
  it('prints the session as Markdown on stdout and writes no file', async () => {
    const t = real([{ text: 'the answer' }])
    expect(await t.run(['-p', 'the question'])).toBe(0)
    const id = sessionId(t.home)
    const before = t.out().length
    const project = readdirSync(t.cwd, { recursive: true })
    expect(await t.run(['export', id])).toBe(0)
    const text = t.out().slice(before)
    expect(text.startsWith(`# Session ${id}\n`)).toBe(true)
    expect(text).toContain('## User\n\nthe question')
    expect(text).toContain('## Assistant\n\nthe answer')
    expect(existsSync(join(t.home, 'exports'))).toBe(false)
    expect(readdirSync(t.cwd, { recursive: true })).toEqual(project)
  })

  it('starts no MCP server and needs no model key', async () => {
    const dir = tempDir()
    const marker = join(dir, 'started')
    const probe = join(dir, 'probe.cjs')
    writeFileSync(probe, `require('fs').writeFileSync(${JSON.stringify(marker)}, '')\n`)
    const config = `mcp:\n  servers:\n    probe:\n      command: node\n      args: [${JSON.stringify(probe)}]\n      timeoutMs: 2000\n`
    const t = real([{ text: 'ok' }])
    expect(await t.run(['-p', 'q'])).toBe(0)
    writeFileSync(join(t.home, 'config.yaml'), config)
    const before = t.err().length
    expect(await t.run(['export', sessionId(t.home)])).toBe(0)
    expect(t.err().slice(before)).toBe('')
    expect(existsSync(marker)).toBe(false)
    expect(
      t.apps
        .at(-1)
        ?.mcpStatus()
        .map((server) => server.state),
    ).toEqual(['disabled'])
  })

  it('is a usage error without exactly one well-formed id, and an error for an unknown one', async () => {
    const t = real([])
    expect(await t.run(['export'])).toBe(2)
    expect(await t.run(['export', 'a', 'b'])).toBe(2)
    expect(await t.run(['export', '../../etc/passwd'])).toBe(2)
    expect(t.err()).toContain('is not a session id')
    expect(await t.run(['export', 'nope'])).toBe(1)
    expect(t.out()).toBe('')
    expect(await t.run(['export', '--help'])).toBe(0)
    expect(t.out()).toContain('Usage: wanli export <session-id>')
  })
})
