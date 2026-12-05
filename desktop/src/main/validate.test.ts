import { expect, test } from 'vitest'
import { checkRequest } from './validate.ts'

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
