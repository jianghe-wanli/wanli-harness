import { expect, it } from 'vitest'
import { LineSplitter, type InputLine } from './lines.ts'

function collect(maxBytes: number): { splitter: LineSplitter; lines: InputLine[] } {
  const lines: InputLine[] = []
  return { splitter: new LineSplitter(maxBytes, (line) => lines.push(line)), lines }
}

it('joins lines split across chunks and splits chunks holding several', () => {
  const { splitter, lines } = collect(100)
  splitter.push('{"a"')
  splitter.push(':1}\n{"b":2}\r\n\n{"c"')
  splitter.push(Buffer.from(':3}\n'))
  expect(lines).toEqual([
    { ok: true, text: '{"a":1}' },
    { ok: true, text: '{"b":2}' },
    { ok: true, text: '{"c":3}' },
  ])
})

it('keeps a multi-byte character split between chunks intact', () => {
  const { splitter, lines } = collect(100)
  const bytes = Buffer.from('"里"\n', 'utf8')
  splitter.push(bytes.subarray(0, 2))
  splitter.push(bytes.subarray(2))
  expect(lines).toEqual([{ ok: true, text: '"里"' }])
})

it('reports a line over the limit once and resumes at the next line', () => {
  const { splitter, lines } = collect(10)
  splitter.push('0123456789')
  splitter.push('abc')
  splitter.push('def\nok\n')
  splitter.push('0123456789\n')
  expect(lines).toEqual([
    { ok: false, reason: 'line longer than 10 bytes' },
    { ok: true, text: 'ok' },
    { ok: true, text: '0123456789' },
  ])
})

it('reports bytes that are not UTF-8', () => {
  const { splitter, lines } = collect(100)
  splitter.push(Buffer.from([0xff, 0x0a]))
  expect(lines).toEqual([{ ok: false, reason: 'line is not valid UTF-8' }])
})

it('hands over an unterminated last line only at the end', () => {
  const { splitter, lines } = collect(100)
  splitter.push('tail')
  expect(lines).toEqual([])
  splitter.end()
  splitter.end()
  expect(lines).toEqual([{ ok: true, text: 'tail' }])
})
