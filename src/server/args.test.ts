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

it('takes the provider address and the name of the key variable', () => {
  const options = parseServeArgs([
    '--base-url',
    'https://api.example.com/v1',
    '--api-key-env=MY_KEY',
  ])
  expect(serveOverrides(options)).toEqual({
    provider: { baseUrl: 'https://api.example.com/v1', apiKeyEnv: 'MY_KEY' },
  })
})

it('takes the native Windows engine as the user config would', () => {
  expect(serveOverrides(parseServeArgs(['--windows-sandbox', 'mxc']))).toEqual({
    sandbox: { windows: 'mxc' },
  })
  expect(
    serveOverrides(parseServeArgs(['--sandbox=read-only', '--windows-sandbox=wsl2'])),
  ).toEqual({ sandbox: { mode: 'read-only', windows: 'wsl2' } })
})

it('rejects what it does not know', () => {
  for (const argv of [
    ['--base-url', 'file:///etc/passwd'],
    ['--base-url', 'https://a b'],
    ['--api-key-env', 'sk-not-a-name'],
    ['--mode'],
    ['--mode', 'x'],
    ['--sandbox=on'],
    ['--windows-sandbox'],
    ['--windows-sandbox', 'native'],
    ['-p', 'hi'],
    ['--cwd', '/'],
  ]) {
    expect(() => parseServeArgs(argv)).toThrow(ServeUsageError)
  }
})
