import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { main } from './index.ts'

function setup(userConfig?: string) {
  const root = mkdtempSync(join(tmpdir(), 'wanli-native-cli-'))
  const home = join(root, 'home')
  const cwd = join(root, 'project')
  mkdirSync(home)
  mkdirSync(cwd)
  if (userConfig !== undefined) writeFileSync(join(home, 'config.yaml'), userConfig)
  const ack = join(home, 'native-sandbox.json')
  const call = async (argv: string[], input?: { tty: boolean; text: string }) => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const stdin = Object.assign(new PassThrough(), { isTTY: input?.tty === true })
    stdin.end(input?.text ?? '')
    const code = await main(['native-sandbox', ...argv], {
      stdin,
      stdout,
      stderr,
      env: { WANLI_HOME: home },
      cwd,
    })
    return { code, out: String(stdout.read() ?? ''), err: String(stderr.read() ?? '') }
  }
  const acknowledged = (): boolean => {
    try {
      return JSON.parse(readFileSync(ack, 'utf8')).mxc.notice === 1
    } catch {
      return false
    }
  }
  return { call, acknowledged }
}

describe('wanli native-sandbox', () => {
  it('prints the notice with every exposure and how to accept it', async () => {
    const { call, acknowledged } = setup()
    const { code, out } = await call(['notice'])
    expect(code).toBe(0)
    expect(out).toMatch(/capture the screen/)
    expect(out).toMatch(/clear the clipboard/)
    expect(out).toMatch(/window with a given title/)
    expect(out).toMatch(/diagnostic data to Microsoft/)
    expect(out).toMatch(/wanli native-sandbox acknowledge/)
    expect(acknowledged()).toBe(false)
  })

  it('records the acknowledgement only after a typed yes on a terminal', async () => {
    const { call, acknowledged } = setup()
    const refused = await call(['acknowledge'], { tty: true, text: 'y\n' })
    expect(refused.code).toBe(1)
    expect(refused.out).toMatch(/capture the screen/)
    expect(refused.out).toMatch(/Not acknowledged/)
    expect(acknowledged()).toBe(false)

    const accepted = await call(['acknowledge'], { tty: true, text: 'yes\n' })
    expect(accepted.code).toBe(0)
    expect(accepted.out).toMatch(/windows: mxc/)
    expect(acknowledged()).toBe(true)
  })

  it('needs --yes where there is no terminal to ask on', async () => {
    const { call, acknowledged } = setup()
    const piped = await call(['acknowledge'], { tty: false, text: 'yes\n' })
    expect(piped.code).toBe(2)
    expect(piped.err).toMatch(/--yes/)
    expect(acknowledged()).toBe(false)

    expect((await call(['acknowledge', '--yes'])).code).toBe(0)
    expect(acknowledged()).toBe(true)
  })

  it('reports the setting and the acknowledgement, and withdraws it on revoke', async () => {
    const { call, acknowledged } = setup('sandbox:\n  windows: mxc\n')
    expect(JSON.parse((await call(['status', '--json'])).out)).toMatchObject({
      requested: true,
      acknowledged: false,
      fallback: 'wsl2',
    })
    await call(['acknowledge', '--yes'])
    expect(JSON.parse((await call(['status', '--json'])).out)).toMatchObject({
      requested: true,
      acknowledged: true,
    })
    expect((await call(['status'])).out).toMatch(/acknowledged {2}yes/)
    expect((await call(['revoke'])).out).toMatch(/withdrawn/)
    expect(acknowledged()).toBe(false)
  })

  it('rejects unknown commands and flags as usage errors', async () => {
    const { call } = setup()
    expect((await call(['enable'])).code).toBe(2)
    expect((await call(['notice', '--yes'])).code).toBe(2)
    expect((await call([])).out).toMatch(/Usage: wanli native-sandbox/)
  })
})
