import { describe, expect, it } from 'vitest'
import type { PermissionRequest } from '../core/types.ts'
import { describeRequest, summarizeRequest } from './approval.ts'
import { createStyle } from './style.ts'

const plain = createStyle(false)
const verdict = { decision: 'ask' as const, reason: 'Fetching a web page asks in "default" mode' }
const request = {
  kind: 'fetch',
  tool: 'fetch',
  url: 'https://docs.python.org/3/library/os.html?q=walk',
  host: 'docs.python.org',
} satisfies PermissionRequest

describe('fetch approval prompt', () => {
  it('shows the host and the whole URL on their own lines', () => {
    const lines = describeRequest(request, verdict, plain)
    expect(lines).toContain('  host  docs.python.org')
    expect(lines).toContain('  url   https://docs.python.org/3/library/os.html?q=walk')
    expect(lines.join('\n')).toMatch(/whole URL is sent to that host/)
  })

  it('summarises the request by its URL', () => {
    expect(summarizeRequest(request)).toBe('fetch https://docs.python.org/3/library/os.html?q=walk')
  })
})
