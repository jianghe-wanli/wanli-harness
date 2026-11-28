import { describe, expect, it } from 'vitest'
import { networkText } from './format.ts'

const base = { active: true, backend: 'bubblewrap', mode: 'workspace-write' as const }

describe('networkText', () => {
  it('names the allowlist and its size', () => {
    const text = networkText({ ...base, network: false, allowedDomains: 2 })
    expect(text.chip).toBe('白名单 · 2')
    expect(text.short).toBe('白名单（2 个域名）')
    expect(text.long).toContain('2 个域名')
  })

  it('gives the reason when the allowlist fell back to no network', () => {
    const text = networkText({ ...base, network: false, networkUnavailable: 'probe failed' })
    expect(text.short).toBe('断网')
    expect(text.long).toContain('probe failed')
  })

  it('keeps full network and no network as they were', () => {
    expect(networkText({ ...base, network: true })).toMatchObject({
      chip: '联网',
      long: '可以联网',
    })
    expect(networkText({ ...base, network: false })).toMatchObject({
      chip: '断网',
      long: '不能联网',
    })
  })
})
