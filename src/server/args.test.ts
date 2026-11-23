import { expect, it } from 'vitest'
import { ServeUsageError, parseServeArgs, serveOverrides } from './args.ts'

it('parses the three options in both spellings', () => {
  const options = parseServeArgs(['--mode', 'read-only', '--model=m1', '--sandbox', 'read-only'])
  expect(options).toEqual({ help: false, mode: 'read-only', model: 'm1', sandbox: 'read-only' })
  expect(serveOverrides(options)).toEqual({
    provider: { model: 'm1' },
    permissions: { mode: 'read-only' },
    sandbox: { mode: 'read-only' },
  })
  expect(serveOverrides(parseServeArgs([]))).toEqual({})
})

it('rejects what it does not know', () => {
  for (const argv of [
    ['--mode'],
    ['--mode', 'x'],
    ['--sandbox=on'],
    ['-p', 'hi'],
    ['--cwd', '/'],
  ]) {
    expect(() => parseServeArgs(argv)).toThrow(ServeUsageError)
  }
})
