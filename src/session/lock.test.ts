import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Session, SessionEventBody, SessionStore } from '../core/types.ts'
import { acquireLock, createSessionStore, probeLock } from './index.ts'

let root: string
let sessionsDir: string
let store: SessionStore
const children: Writer[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wanli-lock-'))
  sessionsDir = join(root, 'home', 'sessions')
  store = createSessionStore({ sessionsDir })
})

afterEach(async () => {
  for (const child of children.splice(0)) await child.kill()
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const user = (content: string): SessionEventBody => ({
  type: 'message',
  message: { role: 'user', content },
})
const lockOf = (session: Session): string => join(sessionsDir, `${session.meta.id}.jsonl.lock`)

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}

async function holderOf(session: Session): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(lockOf(session), 'utf8')) as Record<string, unknown>
}

/** Writes a lock file as some other holder would have left it. */
async function plantLock(session: Session, holder: Record<string, unknown>): Promise<string> {
  const text =
    JSON.stringify({
      pid: 1,
      host: hostname(),
      acquiredAt: '2026-01-01T00:00:00.000Z',
      token: 'ab'.repeat(16),
      ...holder,
    }) + '\n'
  await writeFile(lockOf(session), text)
  return text
}

/** A pid that belonged to a process of this machine and no longer does. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  const pid = child.pid
  await once(child, 'exit')
  if (pid === undefined) throw new Error('could not start a process')
  return pid
}

const WRITER_SCRIPT = `
import { createInterface } from 'node:readline'
const [storeUrl, sessionsDir, id] = process.argv.slice(2)
const { createSessionStore } = await import(storeUrl)
const session = await createSessionStore({ sessionsDir }).open(id)
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
const append = async () => {
  try {
    const event = await session.append({
      type: 'message',
      message: { role: 'user', content: 'from ' + process.pid },
    })
    say({ event: 'appended', seq: event.seq })
  } catch (error) {
    say({ event: 'failed', code: error.code, message: error.message })
  }
}
say({ event: 'opened', pid: process.pid })
for await (const line of createInterface({ input: process.stdin })) {
  if (line === 'append') await append()
  else if (line.startsWith('append-at ')) {
    const at = Number(line.slice(10))
    await new Promise((done) => setTimeout(done, Math.max(0, at - Date.now() - 20)))
    while (Date.now() < at);
    await append()
  } else if (line === 'close') {
    await session.close()
    say({ event: 'closed' })
  } else if (line === 'exit') process.exit(0)
}
`

interface Reply {
  event: string
  pid?: number
  seq?: number
  code?: string
  message?: string
}

/** A separate node process that opened the session and appends to it on request. */
class Writer {
  readonly pid: number
  readonly #process: ChildProcess
  readonly #replies: Reply[] = []
  readonly #waiting: Array<(reply: Reply) => void> = []
  readonly exited: Promise<unknown>

  private constructor(child: ChildProcess, pid: number) {
    this.#process = child
    this.pid = pid
    this.exited = once(child, 'exit')
    if (child.stdout === null) throw new Error('writer has no stdout')
    createInterface({ input: child.stdout }).on('line', (line) => {
      const reply = JSON.parse(line) as Reply
      const waiter = this.#waiting.shift()
      if (waiter !== undefined) waiter(reply)
      else this.#replies.push(reply)
    })
  }

  static async start(session: Session): Promise<Writer> {
    const script = join(root, 'writer.mjs')
    if (!(await exists(script))) await writeFile(script, WRITER_SCRIPT)
    const storeUrl = pathToFileURL(join(import.meta.dirname, 'index.ts')).href
    const child = spawn(process.execPath, [script, storeUrl, sessionsDir, session.meta.id], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    })
    if (child.pid === undefined) throw new Error('could not start a writer process')
    const writer = new Writer(child, child.pid)
    children.push(writer)
    expect(await writer.reply()).toMatchObject({ event: 'opened', pid: child.pid })
    return writer
  }

  reply(): Promise<Reply> {
    const ready = this.#replies.shift()
    if (ready !== undefined) return Promise.resolve(ready)
    return new Promise((done, fail) => {
      this.#waiting.push(done)
      void this.exited.then(() => fail(new Error('the writer process exited without replying')))
    })
  }

  send(line: string): void {
    this.#process.stdin?.write(line + '\n')
  }

  async ask(line: string): Promise<Reply> {
    this.send(line)
    return this.reply()
  }

  /** Lets the process run out of work, so it ends without calling exit or close. */
  async finish(): Promise<void> {
    this.#process.stdin?.end()
    await this.exited
  }

  async kill(): Promise<void> {
    if (this.#process.exitCode === null && this.#process.signalCode === null) {
      this.#process.kill('SIGKILL')
    }
    await this.exited
  }
}

describe('writer lock in one process', () => {
  it('is taken by the first append, records the holder, and is released by close', async () => {
    const session = await store.create({ cwd: root })
    expect(await exists(lockOf(session))).toBe(false)

    const before = Date.now()
    await session.append(user('one'))
    const holder = await holderOf(session)
    expect(holder).toMatchObject({ pid: process.pid, host: hostname() })
    const taken = Date.parse(String(holder.acquiredAt))
    expect(taken).toBeGreaterThanOrEqual(before)
    expect(taken).toBeLessThanOrEqual(Date.now())
    if (process.platform !== 'win32') {
      expect((await stat(lockOf(session))).mode & 0o777).toBe(0o600)
    }

    await session.append(user('two'))
    expect(await holderOf(session)).toEqual(holder)

    await session.close()
    expect(await readdir(sessionsDir)).toEqual([`${session.meta.id}.jsonl`])
  })

  it('refuses appends after close, finishes the ones made before it, and closes twice', async () => {
    const session = await store.create({ cwd: root })
    const pending = [session.append(user('one')), session.append(user('two'))]
    const closing = session.close()

    await expect(session.append(user('late'))).rejects.toMatchObject({ code: 'session_closed' })
    expect((await Promise.all(pending)).map((event) => event.seq)).toEqual([1, 2])
    await closing
    await session.close()
    await expect(session.append(user('later'))).rejects.toMatchObject({ code: 'session_closed' })

    expect((await store.open(session.meta.id)).events()).toHaveLength(2)
    expect(await exists(lockOf(session))).toBe(false)
  })

  it('closes a session that never appended without touching any lock', async () => {
    const session = await store.create({ cwd: root })
    const other = await store.open(session.meta.id)
    await other.append(user('one'))
    const holder = await holderOf(other)

    await session.close()
    await session.close()

    expect(await holderOf(other)).toEqual(holder)
    await other.close()
  })

  it('claim takes the lock without writing, and refuses like an append would', async () => {
    const first = await store.create({ cwd: root })
    const second = await store.open(first.meta.id)
    await first.claim()

    await expect(second.claim()).rejects.toMatchObject({ code: 'session_locked' })
    expect(first.events()).toHaveLength(0)
    expect((await first.append(user('one'))).seq).toBe(1)

    await first.close()
    await expect(first.claim()).rejects.toMatchObject({ code: 'session_closed' })
    // `second` was opened before the append: its view of the log is out of date.
    await expect(second.claim()).rejects.toMatchObject({ code: 'session_conflict' })
    const third = await store.open(first.meta.id)
    await third.claim()
    expect((await third.append(user('two'))).seq).toBe(2)
    await third.close()
  })

  it('lets only one handle of a session write, until that handle is closed', async () => {
    const first = await store.create({ cwd: root })
    await first.append(user('one'))
    const second = await store.open(first.meta.id)

    await expect(second.append(user('two'))).rejects.toMatchObject({
      code: 'session_locked',
      message: expect.stringContaining(String(process.pid)),
    })
    expect((await first.append(user('still mine'))).seq).toBe(2)

    await first.close()
    const third = await store.open(first.meta.id)
    expect((await third.append(user('three'))).seq).toBe(3)
    await third.close()
  })

  it('takes over a lock whose holder no longer exists on this host', async () => {
    const session = await store.create({ cwd: root })
    await plantLock(session, { pid: await deadPid() })

    expect((await session.append(user('one'))).seq).toBe(1)
    expect(await holderOf(session)).toMatchObject({ pid: process.pid })
    await session.close()
    expect(await readdir(sessionsDir)).toEqual([`${session.meta.id}.jsonl`])
  })

  it('takes over a lock left by an earlier process that had the pid of this one', async () => {
    const session = await store.create({ cwd: root })
    await plantLock(session, { pid: process.pid })

    expect((await session.append(user('one'))).seq).toBe(1)
    await session.close()
  })

  it.runIf(process.platform === 'linux')(
    'takes over a lock whose pid now belongs to a process started later',
    async () => {
      const session = await store.create({ cwd: root })
      await plantLock(session, { pid: process.ppid, procStart: '1' })

      expect((await session.append(user('one'))).seq).toBe(1)
      await session.close()
    },
  )

  it('leaves alone a lock it cannot prove stale', async () => {
    const cases: Array<[Record<string, unknown> | string, RegExp]> = [
      [{ pid: process.ppid }, new RegExp(`process ${process.ppid}\\b`)],
      [{ pid: await deadPid(), host: 'some-other-host' }, /some-other-host/],
      [{ pid: await deadPid(), pidNamespace: 'pid:[1]' }, /process \d+/],
      ['', /cannot be read/],
      ['{"pid":"1"}\n', /cannot be read/],
      [{ token: '../../escape' }, /cannot be read/],
    ]
    for (const [holder, message] of cases) {
      const session = await store.create({ cwd: root })
      let planted: string
      if (typeof holder === 'string') {
        planted = holder
        await writeFile(lockOf(session), holder)
      } else {
        planted = await plantLock(session, holder)
      }

      await expect(session.append(user('one'))).rejects.toMatchObject({
        code: 'session_locked',
        message: expect.stringMatching(message),
      })
      await session.close()

      expect(await readFile(lockOf(session), 'utf8')).toBe(planted)
      expect((await store.open(session.meta.id)).events()).toEqual([])
      const names = await readdir(sessionsDir)
      expect(names.filter((name) => name.startsWith(session.meta.id)).sort()).toEqual([
        `${session.meta.id}.jsonl`,
        `${session.meta.id}.jsonl.lock`,
      ])
    }
  })

  it('never takes the lock to read: open, events, list and the source of a fork', async () => {
    const session = await store.create({ cwd: root })
    await session.append(user('one'))
    await session.close()
    const planted = await plantLock(session, { host: 'some-other-host' })

    const opened = await store.open(session.meta.id)
    expect(opened.events()).toHaveLength(1)
    expect(opened.messages()).toEqual([{ role: 'user', content: 'one' }])
    expect((await store.list()).map((meta) => meta.id)).toEqual([session.meta.id])
    const fork = await store.fork(session.meta.id)
    expect(fork.events()).toEqual(opened.events())
    await opened.close()

    expect(await readFile(lockOf(session), 'utf8')).toBe(planted)
    expect((await readdir(sessionsDir)).sort()).toEqual(
      [`${session.meta.id}.jsonl`, `${session.meta.id}.jsonl.lock`, `${fork.meta.id}.jsonl`].sort(),
    )

    expect((await fork.append(user('two'))).seq).toBe(2)
    expect((await store.list()).map((meta) => meta.id).sort()).toEqual(
      [session.meta.id, fork.meta.id].sort(),
    )
    await fork.close()
  })

  it('stops writing when its lock was removed or replaced, and leaves the new lock alone', async () => {
    const removed = await store.create({ cwd: root })
    await removed.append(user('one'))
    await unlink(lockOf(removed))
    await expect(removed.append(user('two'))).rejects.toMatchObject({ code: 'session_locked' })
    await removed.close()
    expect((await store.open(removed.meta.id)).events()).toHaveLength(1)

    const replaced = await store.create({ cwd: root })
    await replaced.append(user('one'))
    const planted = await plantLock(replaced, { pid: process.ppid })
    await expect(replaced.append(user('two'))).rejects.toMatchObject({
      code: 'session_locked',
      message: expect.stringContaining(String(process.ppid)),
    })
    await replaced.close()
    expect(await readFile(lockOf(replaced), 'utf8')).toBe(planted)
  })

  it('keeps the file size check as a second defence and frees the lock when it fires', async () => {
    const stale = await store.create({ cwd: root })
    const other = await store.open(stale.meta.id)
    await other.append(user('written elsewhere'))
    await other.close()

    await expect(stale.append(user('stale view'))).rejects.toMatchObject({
      code: 'session_conflict',
    })
    expect(await exists(lockOf(stale))).toBe(false)

    const fresh = await store.open(stale.meta.id)
    expect((await fresh.append(user('two'))).seq).toBe(2)
    await fresh.close()
  })

  it('gives every session its own lock', async () => {
    const a = await store.create({ cwd: root })
    const b = await store.create({ cwd: root })
    await a.append(user('a'))
    await b.append(user('b'))
    expect(await holderOf(a)).not.toEqual(await holderOf(b))
    await a.close()
    expect(await exists(lockOf(b))).toBe(true)
    await b.close()
  })
})

describe('writer lock across processes', () => {
  it('refuses to append while another process holds the lock, and reads anyway', async () => {
    const session = await store.create({ cwd: root })
    const writer = await Writer.start(session)
    expect(await writer.ask('append')).toMatchObject({ event: 'appended', seq: 1 })
    expect(await holderOf(session)).toMatchObject({ pid: writer.pid, host: hostname() })

    const mine = await store.open(session.meta.id)
    await expect(mine.append(user('me too'))).rejects.toMatchObject({
      code: 'session_locked',
      message: expect.stringContaining(`process ${writer.pid}`),
    })
    expect(mine.events()).toHaveLength(1)
    expect(await store.list()).toHaveLength(1)
    expect((await store.fork(session.meta.id)).events()).toHaveLength(1)
    expect(await holderOf(session)).toMatchObject({ pid: writer.pid })

    expect(await writer.ask('append')).toMatchObject({ event: 'appended', seq: 2 })
    expect(await writer.ask('close')).toEqual({ event: 'closed' })
    expect(await exists(lockOf(session))).toBe(false)

    const reopened = await store.open(session.meta.id)
    expect((await reopened.append(user('my turn'))).seq).toBe(3)
    await reopened.close()
  })

  it('is refused in the other direction too', async () => {
    const session = await store.create({ cwd: root })
    await session.append(user('one'))
    const writer = await Writer.start(session)

    expect(await writer.ask('append')).toMatchObject({
      event: 'failed',
      code: 'session_locked',
      message: expect.stringContaining(`process ${process.pid}`),
    })
    expect(await holderOf(session)).toMatchObject({ pid: process.pid })
    await session.close()
  })

  it('leaves no lock behind when the holder exits without closing', async () => {
    for (const leave of ['exit', 'finish'] as const) {
      const session = await store.create({ cwd: root })
      const writer = await Writer.start(session)
      expect(await writer.ask('append')).toMatchObject({ event: 'appended' })
      expect(await exists(lockOf(session))).toBe(true)

      if (leave === 'exit') writer.send('exit')
      else await writer.finish()
      await writer.exited

      expect(await exists(lockOf(session))).toBe(false)
    }
  })

  it('takes over the lock of a process that was killed', async () => {
    const session = await store.create({ cwd: root })
    const victim = await Writer.start(session)
    expect(await victim.ask('append')).toMatchObject({ event: 'appended', seq: 1 })
    await victim.kill()
    expect(await holderOf(session)).toMatchObject({ pid: victim.pid })

    const next = await Writer.start(session)
    expect(await next.ask('append')).toMatchObject({ event: 'appended', seq: 2 })
    expect(await holderOf(session)).toMatchObject({ pid: next.pid })
    expect(await next.ask('close')).toEqual({ event: 'closed' })
    expect(await readdir(sessionsDir)).toEqual([`${session.meta.id}.jsonl`])
  })

  const RACERS = 6

  async function race(session: Session, expectedSeq: number): Promise<void> {
    const racers = await Promise.all(Array.from({ length: RACERS }, () => Writer.start(session)))
    const at = Date.now() + 300
    const replies = await Promise.all(racers.map((racer) => racer.ask(`append-at ${at}`)))

    const winners = replies.filter((reply) => reply.event === 'appended')
    expect(winners).toEqual([{ event: 'appended', seq: expectedSeq }])
    const losers = replies.filter((reply) => reply.event === 'failed')
    expect(losers).toHaveLength(RACERS - 1)
    for (const loser of losers) expect(loser.code).toBe('session_locked')

    const winner = racers[replies.findIndex((reply) => reply.event === 'appended')]
    expect(await holderOf(session)).toMatchObject({ pid: winner?.pid })
    expect((await store.open(session.meta.id)).events()).toHaveLength(expectedSeq)
    // The winner can still write: nobody took its lock away.
    expect(await winner?.ask('append')).toMatchObject({ event: 'appended', seq: expectedSeq + 1 })

    await Promise.all(racers.map((racer) => racer.ask('close')))
    expect(await readdir(sessionsDir)).toEqual([`${session.meta.id}.jsonl`])
    await Promise.all(racers.map((racer) => racer.finish()))
  }

  it('lets exactly one of several processes create the lock at the same moment', async () => {
    const session = await store.create({ cwd: root })
    await race(session, 1)
    await race(await store.open(session.meta.id), 3)
  }, 60_000)

  it('lets exactly one of several processes take over a stale lock at the same moment', async () => {
    const session = await store.create({ cwd: root })
    const victim = await Writer.start(session)
    expect(await victim.ask('append')).toMatchObject({ event: 'appended', seq: 1 })
    await victim.kill()

    await race(session, 2)

    await plantLock(session, { pid: await deadPid() })
    await race(session, 4)
  }, 60_000)
})

describe('a lock file on its own', () => {
  const holder = (fields: Record<string, unknown>): string =>
    JSON.stringify({
      pid: process.ppid,
      host: hostname(),
      acquiredAt: new Date().toISOString(),
      token: 'a'.repeat(32),
      ...fields,
    })

  it('is held from acquire to release, and probing changes nothing', async () => {
    const path = join(root, 'thing.lock')
    expect(await probeLock(path)).toEqual({ state: 'none' })
    const lock = await acquireLock(path, 'the thing')
    expect(await probeLock(path)).toEqual({
      state: 'held',
      by: expect.stringContaining(String(process.pid)),
    })
    await expect(acquireLock(path, 'the thing')).rejects.toMatchObject({ code: 'session_locked' })
    await lock.release()
    expect(await probeLock(path)).toEqual({ state: 'none' })
  })

  it('says gone only for a holder that certainly no longer exists', async () => {
    const path = join(root, 'thing.lock')
    await writeFile(path, holder({ pid: await deadPid() }))
    expect(await probeLock(path)).toEqual({ state: 'gone' })
    expect(await readFile(path, 'utf8')).toContain('"pid"')

    for (const content of [
      holder({}),
      holder({ pid: await deadPid(), host: 'some-other-host' }),
      '',
      'not json',
    ]) {
      await writeFile(path, content)
      expect(await probeLock(path)).toMatchObject({ state: 'held' })
    }
  })
})
