import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { launcherTarget, linuxLauncher } from './launcher.ts'

describe.skipIf(process.platform === 'win32')('linuxLauncher', () => {
  let dir: string
  let launcher: string

  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(launcher, args, { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wanli-launcher-'))
    launcher = join(dir, 'app')
    writeFileSync(launcher, linuxLauncher('app'))
    chmodSync(launcher, 0o755)
    const target = join(dir, launcherTarget('app'))
    writeFileSync(target, '#!/bin/sh\nfor a in "$@"; do echo "arg:$a"; done\n')
    chmodSync(target, 0o755)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('starts the real executable with the arguments unchanged', () => {
    const result = run(['--flag', 'two words'])
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('arg:--flag\narg:two words\n')
  })

  it('finds the real executable when started through a symbolic link', () => {
    const link = join(dir, 'link')
    symlinkSync(launcher, link)
    const result = spawnSync(link, ['x'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
    })
    expect(result.stdout).toBe('arg:x\n')
  })

  it.each(['--no-sandbox', '--disable-sandbox', '--no-sandbox=1'])(
    'refuses to start with %s',
    (flag) => {
      const result = run(['--other', flag])
      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('does not start without the Chromium sandbox')
      expect(result.stderr).toContain(flag)
    },
  )

  it('refuses to start when ELECTRON_DISABLE_SANDBOX is set', () => {
    const result = run([], { ELECTRON_DISABLE_SANDBOX: '1' })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
  })
})

describe('linuxLauncher', () => {
  it('rejects an executable name that would need quoting', () => {
    expect(() => linuxLauncher('a b')).toThrow(/not usable/)
    expect(() => linuxLauncher('$(x)')).toThrow(/not usable/)
  })
})
