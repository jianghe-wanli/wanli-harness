import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acquireLock, probeLock } from './index.ts'

type Call = 'link' | 'open' | 'readFile' | 'unlink'

/** How often each call on the lock file still fails, and with what, as Windows does while a removed file is held open. */
const faults = vi.hoisted(() => ({
  left: {} as Record<string, number>,
  code: 'EPERM',
  path: '',
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  const failing = <A extends unknown[], R>(call: string, at: number, run: (...args: A) => R) => {
    return (...args: A): R => {
      if (args[at] === faults.path && (faults.left[call] ?? 0) > 0) {
        faults.left[call] = (faults.left[call] ?? 0) - 1
        throw Object.assign(new Error(`${faults.code}: operation not permitted, ${call}`), {
          code: faults.code,
          syscall: call,
        })
      }
      return run(...args)
    }
  }
  return {
    ...real,
    link: failing('link', 1, real.link),
    open: failing('open', 0, real.open),
    readFile: failing('readFile', 0, real.readFile),
    unlink: failing('unlink', 0, real.unlink),
  }
})

const platform = process.platform
let root: string
let lock: string
let other: ChildProcess | undefined

function fail(calls: Partial<Record<Call, number>>, code = 'EPERM'): void {
  faults.left = { ...calls }
  faults.code = code
}

function setPlatform(value: string): void {
  Object.defineProperty(process, 'platform', { value })
}

/** Leaves the lock of a holder with `pid` at the lock path. */
function plant(pid: number): string {
  const text =
    JSON.stringify({
      pid,
      host: hostname(),
      acquiredAt: '2026-01-01T00:00:00.000Z',
      token: 'ab'.repeat(16),
    }) + '\n'
  writeFileSync(lock, text)
  return text
}

/** The pid of a process that runs until the test ends. */
function livePid(): number {
  other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  if (other.pid === undefined) throw new Error('could not start a process')
  return other.pid
}

/** A pid no process has. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  const pid = child.pid
  await new Promise((done) => child.once('exit', done))
  if (pid === undefined) throw new Error('could not start a process')
  return pid
}

const holder = (): { pid?: number } => JSON.parse(readFileSync(lock, 'utf8')) as { pid?: number }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wanli-lock-busy-'))
  lock = join(root, 'session.jsonl.lock')
  faults.path = lock
  fail({})
  setPlatform('win32')
})

afterEach(() => {
  setPlatform(platform)
  other?.kill('SIGKILL')
  other = undefined
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

describe('a lock file that Windows will not open while another process removes or takes it', () => {
  it.each(['EPERM', 'EACCES', 'EBUSY'])(
    'answers session_locked, not %s, when the lock cannot be created or read',
    async (code) => {
      fail({ link: Infinity, open: Infinity, readFile: Infinity }, code)
      await expect(acquireLock(lock, 'the session')).rejects.toMatchObject({
        code: 'session_locked',
        message: expect.stringContaining('try again'),
      })
      expect(readdirSync(root)).toEqual([])
    },
    30_000,
  )

  it('answers session_locked and leaves the lock of a live process alone when it cannot be read', async () => {
    const text = plant(livePid())
    fail({ readFile: Infinity })
    await expect(acquireLock(lock, 'the session')).rejects.toMatchObject({ code: 'session_locked' })
    expect(readFileSync(lock, 'utf8')).toBe(text)
    expect(await probeLock(lock)).toMatchObject({ state: 'held' })
    expect(readdirSync(root)).toEqual(['session.jsonl.lock'])
  }, 30_000)

  it('names the holder once the lock can be read again', async () => {
    const pid = livePid()
    plant(pid)
    fail({ readFile: 3 })
    await expect(acquireLock(lock, 'the session')).rejects.toMatchObject({
      code: 'session_locked',
      message: expect.stringContaining(`process ${pid}`),
    })
  })

  it('takes the lock once the file that was going away is gone', async () => {
    fail({ link: 3, open: 3, readFile: 2 })
    const taken = await acquireLock(lock, 'the session')
    expect(holder()).toMatchObject({ pid: process.pid })
    await expect(acquireLock(lock, 'the session')).rejects.toMatchObject({ code: 'session_locked' })
    await taken.release()
    expect(readdirSync(root)).toEqual([])
  })

  it('takes over a stale lock whose removal is refused at first', async () => {
    plant(await deadPid())
    fail({ unlink: 2, readFile: 1 })
    const taken = await acquireLock(lock, 'the session')
    expect(holder()).toMatchObject({ pid: process.pid })
    await taken.release()
    expect(readdirSync(root)).toEqual([])
  })

  it('does not take a stale lock that it cannot remove, and says why', async () => {
    const text = plant(await deadPid())
    fail({ unlink: Infinity })
    await expect(acquireLock(lock, 'the session')).rejects.toMatchObject({ code: 'EPERM' })
    expect(readFileSync(lock, 'utf8')).toBe(text)
    expect(readdirSync(root)).toEqual(['session.jsonl.lock'])
  }, 30_000)

  it('gives up on a stale lock after one full wait when the claim on it stays busy', async () => {
    const text = plant(await deadPid())
    faults.path = `${lock}.claim-${'ab'.repeat(16)}`
    fail({ link: Infinity, open: Infinity, readFile: Infinity })
    const started = Date.now()
    await expect(acquireLock(lock, 'the session')).rejects.toMatchObject({
      code: 'session_locked',
      message: expect.stringContaining('try again'),
    })
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(readFileSync(lock, 'utf8')).toBe(text)
    expect(readdirSync(root)).toEqual(['session.jsonl.lock'])
  }, 30_000)

  it('releases a lock whose removal is refused at first', async () => {
    const taken = await acquireLock(lock, 'the session')
    fail({ unlink: 2 })
    await taken.release()
    expect(existsSync(lock)).toBe(false)
  })
})

describe('the same errors where they are not what a file going away looks like', () => {
  it.each(['linux', 'darwin'])('are passed on as they are on %s', async (os) => {
    setPlatform(os)
    fail({ readFile: 1 })
    plant(livePid())
    await expect(acquireLock(lock, 'the session')).rejects.toMatchObject({ code: 'EPERM' })

    fail({ link: 1, open: 1 })
    rmSync(lock)
    await expect(acquireLock(lock, 'the session')).rejects.toMatchObject({ code: 'EPERM' })
    expect(readdirSync(root)).toEqual([])
  })
})
