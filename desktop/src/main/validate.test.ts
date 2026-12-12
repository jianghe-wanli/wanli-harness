import { expect, test } from 'vitest'
import { checkBackground, checkRequest, checkLsp } from './validate.ts'

test('session/fork from the interface carries only a fork point and the restore flag', () => {
  expect(checkRequest('session/fork', {})).toEqual({ method: 'session/fork', params: {} })
  expect(checkRequest('session/fork', { uptoSeq: 4, restoreFiles: true })).toEqual({
    method: 'session/fork',
    params: { uptoSeq: 4, restoreFiles: true },
  })
  for (const params of [
    { uptoSeq: -1 },
    { uptoSeq: 1.5 },
    { uptoSeq: '4' },
    { restoreFiles: 1 },
    { restoreFiles: true },
    { uptoSeq: 4, id: 'other-session' },
  ]) {
    expect(() => checkRequest('session/fork', params)).toThrow()
  }
})

test('mcp/reconnect from the interface names at most one server', () => {
  expect(checkRequest('mcp/reconnect', {})).toEqual({ method: 'mcp/reconnect', params: {} })
  expect(checkRequest('mcp/reconnect', { server: 'files' })).toEqual({
    method: 'mcp/reconnect',
    params: { server: 'files' },
  })
  for (const params of [
    { server: '' },
    { server: 7 },
    { server: 'x'.repeat(201) },
    { server: 'files', command: 'other' },
  ]) {
    expect(() => checkRequest('mcp/reconnect', params)).toThrow()
  }
})

test('lsp/restart from the interface names at most one server', () => {
  expect(checkRequest('lsp/restart', {})).toEqual({ method: 'lsp/restart', params: {} })
  expect(checkRequest('lsp/restart', { server: 'typescript' })).toEqual({
    method: 'lsp/restart',
    params: { server: 'typescript' },
  })
  for (const params of [{ server: '' }, { server: 7 }, { server: 'ts', command: 'other' }]) {
    expect(() => checkRequest('lsp/restart', params)).toThrow()
  }
})

test('a language server list is rebuilt from checked fields or dropped', () => {
  expect(
    checkLsp([
      {
        name: 'ts',
        state: 'failed',
        extensions: ['.ts'],
        error: 'gone',
        sandbox: 'sandboxed',
        x: 1,
      },
    ]),
  ).toEqual([
    { name: 'ts', state: 'failed', extensions: ['.ts'], error: 'gone', sandbox: 'sandboxed' },
  ])
  for (const bad of [
    undefined,
    [{ name: 'ts', state: 'odd', extensions: [], sandbox: 'sandboxed' }],
    [{ name: 'ts', state: 'ready', extensions: [1], sandbox: 'sandboxed' }],
    [{ name: 'ts', state: 'ready', extensions: [], sandbox: 'none' }],
  ]) {
    expect(checkLsp(bad)).toBeUndefined()
  }
})

test('skill requests from the interface name a skill, never a path', () => {
  expect(checkRequest('skill/list', undefined)).toEqual({ method: 'skill/list', params: {} })
  expect(checkRequest('skill/expand', { name: 'review-pr', arguments: 'PR 7' })).toEqual({
    method: 'skill/expand',
    params: { name: 'review-pr', arguments: 'PR 7' },
  })
  expect(checkRequest('skill/expand', { name: 'deploy' })).toEqual({
    method: 'skill/expand',
    params: { name: 'deploy' },
  })
  for (const params of [
    {},
    { name: '../x' },
    { name: 'a/b' },
    { name: 'x'.repeat(65) },
    { name: 'deploy', arguments: 3 },
    { name: 'deploy', arguments: 'x'.repeat(100_001) },
    { name: 'deploy', path: '/etc/passwd' },
  ]) {
    expect(() => checkRequest('skill/expand', params)).toThrow()
  }
  expect(() => checkRequest('skill/list', { all: true })).toThrow()
})

test('background/stop from the interface names one command by its id', () => {
  expect(checkRequest('background/stop', { id: 'bg-3' })).toEqual({
    method: 'background/stop',
    params: { id: 'bg-3' },
  })
  for (const params of [{}, { id: '' }, { id: 7 }, { id: '../x' }, { id: 'bg-1', all: true }]) {
    expect(() => checkRequest('background/stop', params)).toThrow()
  }
})

test('a background list is rebuilt from known fields, or refused whole', () => {
  const job = {
    id: 'bg-1',
    sessionId: 's',
    command: 'npm run dev',
    state: 'running',
    startedAt: 'T',
  }
  expect(checkBackground([{ ...job, extra: 1, stoppedBy: 'nobody' }])).toEqual([job])
  expect(
    checkBackground([
      { ...job, state: 'exited', exitCode: 1, endedAt: 'U', command: 'x'.repeat(5000) },
    ]),
  ).toEqual([{ ...job, state: 'exited', exitCode: 1, endedAt: 'U', command: 'x'.repeat(2000) }])
  for (const bad of [
    undefined,
    {},
    [{ ...job, state: 'odd' }],
    [{ ...job, id: '../x' }],
    ['bg-1'],
  ]) {
    expect(checkBackground(bad)).toBeUndefined()
  }
})
