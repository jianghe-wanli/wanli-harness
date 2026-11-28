import { describe, expect, it } from 'vitest'
import { checkUrl, isBlockedAddress } from './address.ts'

describe('isBlockedAddress', () => {
  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '100.100.100.200',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '192.0.0.8',
    '192.0.2.1',
    '198.18.0.1',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:169.254.169.254',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    '2001:0:1::',
    '2001:db8::1',
    'fd00:ec2::254',
    'fe80::1',
    'fe80::1%eth0',
    'fec0::1',
    'ff02::1',
    'not an address',
    '',
  ])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true)
  })

  it.each([
    '1.1.1.1',
    '8.8.8.8',
    '93.184.216.34',
    '100.63.255.255',
    '172.32.0.1',
    '::ffff:8.8.8.8',
    '2606:4700:4700::1111',
    '2a00:1450:4001::200e',
  ])('lets the public address %s through', (address) => {
    expect(isBlockedAddress(address)).toBe(false)
  })
})

describe('checkUrl', () => {
  const reason = (url: string): string => {
    const checked = checkUrl(url)
    return checked.ok ? 'ok' : checked.reason
  }

  it('accepts http and https on their default ports and normalises the host', () => {
    const checked = checkUrl('https://Docs.Python.ORG./3/library/re.html?x=1#top')
    expect(checked).toMatchObject({ ok: true, target: { host: 'docs.python.org', port: 443 } })
    if (checked.ok)
      expect(checked.target.url.href).toBe('https://docs.python.org/3/library/re.html?x=1')
    expect(checkUrl('http://example.com')).toMatchObject({ ok: true, target: { port: 80 } })
    expect(checkUrl('http://example.com:443/')).toMatchObject({ ok: true, target: { port: 443 } })
  })

  it('refuses other schemes', () => {
    for (const url of [
      'file:///etc/passwd',
      'ftp://example.com/',
      'data:text/plain,hi',
      'javascript:1',
    ]) {
      expect(reason(url)).toMatch(/only http:\/\/ and https:\/\//)
    }
    expect(reason('example.com/page')).toMatch(/not an absolute URL/)
  })

  it('refuses other ports', () => {
    expect(reason('http://example.com:8080/')).toMatch(/only ports 80 and 443/)
    expect(reason('https://example.com:22/')).toMatch(/only ports 80 and 443/)
  })

  it('refuses credentials in the URL', () => {
    expect(reason('https://user:secret@example.com/')).toMatch(/user name or password/)
    expect(reason('https://token@example.com/')).toMatch(/user name or password/)
  })

  it.each([
    'http://127.0.0.1/',
    'http://127.1/',
    'http://0x7f.1/',
    'http://2130706433/',
    'http://017700000001/',
    'http://0/',
    'http://10.0.0.5/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.200/',
    'http://192.168.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[fd00:ec2::254]/',
    'http://[fe80::1]/',
    'http://[64:ff9b::a00:1]/',
  ])('refuses the blocked IP literal in %s', (url) => {
    expect(reason(url)).toMatch(/private, local or reserved address/)
  })

  it('accepts a public IP literal and reports the address', () => {
    expect(checkUrl('http://1.1.1.1/')).toMatchObject({
      ok: true,
      target: { host: '1.1.1.1', literal: { address: '1.1.1.1', family: 4 } },
    })
    expect(checkUrl('https://[2606:4700:4700::1111]/')).toMatchObject({
      ok: true,
      target: {
        host: '[2606:4700:4700::1111]',
        literal: { address: '2606:4700:4700::1111', family: 6 },
      },
    })
  })

  it('refuses a URL that is too long', () => {
    expect(reason(`https://example.com/${'a'.repeat(3000)}`)).toMatch(/longer than/)
  })
})
