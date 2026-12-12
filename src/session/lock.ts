import { randomBytes } from 'node:crypto'
import { readFileSync, readlinkSync, unlinkSync } from 'node:fs'
import { link, open, readFile, unlink } from 'node:fs/promises'
import { hostname } from 'node:os'
import { HarnessError } from '../core/errors.ts'

/** What a lock file records about the process that holds it. */
export interface LockHolder {
  pid: number
  host: string
  /** ISO 8601 time the lock was taken. */
  acquiredAt: string
  /** Unique per acquisition; tells this lock from a later one at the same path. */
  token: string
  /** Start time of the process, where the platform tells; catches a recycled pid. */
  procStart?: string
  /** PID namespace of the process, where the platform tells; pids of another namespace cannot be checked. */
  pidNamespace?: string
}

/** A writer lock held by this process. */
export interface WriterLock {
  readonly path: string
  /** Throws `session_locked` when the lock file no longer names this holder. */
  verify(): Promise<void>
  /** Removes the lock file if it is still ours. Safe to call twice. */
  release(): Promise<void>
}

export const LOCK_SUFFIX = '.lock'

const TOKEN_PATTERN = /^[0-9a-f]{32}$/
const MAX_LOCK_BYTES = 4096
const MAX_ATTEMPTS = 200
const MAX_CLAIM_DEPTH = 3
const RETRY_BASE_MS = 5
const RETRY_JITTER_MS = 20
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'])
/** What Windows answers for a file another process has removed but still holds open, or is opening right now. */
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY'])
const MAX_REMOVE_ATTEMPTS = 20

/** Files this process owns (locks, claims, temporaries), by path; removed when the process exits. */
const owned = new Map<string, string>()
/** Tokens of every lock or claim this process is creating or holds. */
const liveTokens = new Set<string>()
let exitHookInstalled = false

type Seen =
  | { state: 'missing' }
  | { state: 'unreadable' }
  | { state: 'busy'; error: unknown }
  | { state: 'held'; holder: LockHolder }
type Attempt = { ok: true; token: string } | { ok: false; blockedBy: Seen | 'takeover' }

/**
 * Takes the writer lock at `path` for `what` (used in messages). Throws
 * `HarnessError('session_locked')` when a live process holds it; takes over a
 * lock whose holder is gone.
 */
export async function acquireWriterLock(
  path: string,
  what: string,
  now: () => Date,
): Promise<WriterLock> {
  const attempt = await tryAcquire(path, now, 0)
  if (!attempt.ok) throw lockedError(path, what, attempt.blockedBy)
  const token = attempt.token
  let released = false
  return {
    path,
    async verify() {
      const seen = released ? ({ state: 'missing' } as const) : await readLock(path)
      if (seen.state === 'held' && seen.holder.token === token) return
      throw new HarnessError(
        'session_locked',
        seen.state === 'held'
          ? `The writer lock of ${what} was taken over by ${describeHolder(seen.holder)}; reopen the session once that process is done.`
          : `The writer lock of ${what} (${path}) is gone or unreadable; another process may be writing. Reopen the session.`,
      )
    },
    async release() {
      if (released) return
      released = true
      try {
        await removeIfOurs(path, token)
      } finally {
        disown(path, token)
      }
    },
  }
}

/** Reads the holder recorded at `path`, or `undefined` when there is no readable lock. For diagnostics and tests. */
export async function readLockHolder(path: string): Promise<LockHolder | undefined> {
  const seen = await readLock(path)
  return seen.state === 'held' ? seen.holder : undefined
}

/** What the lock file at a path says: no file, a holder that certainly no longer exists, or one that may still be there. */
export type LockState = { state: 'none' } | { state: 'gone' } | { state: 'held'; by: string }

/** Reads the lock at `path` without changing it. A lock that cannot be read counts as held. */
export async function probeLock(path: string): Promise<LockState> {
  const seen = await readLock(path)
  if (seen.state === 'missing') return { state: 'none' }
  if (seen.state !== 'held') return { state: 'held', by: 'a lock file that cannot be read' }
  return isStale(seen.holder)
    ? { state: 'gone' }
    : { state: 'held', by: describeHolder(seen.holder) }
}

/**
 * Creates `path` exclusively with this process as holder. A lock whose holder
 * is gone is removed first, by whoever wins the claim file named after that
 * lock's token, so two processes can never both remove-and-replace it.
 */
async function tryAcquire(path: string, now: () => Date, depth: number): Promise<Attempt> {
  const token = randomBytes(16).toString('hex')
  const holder: LockHolder = {
    pid: process.pid,
    host: hostname(),
    acquiredAt: now().toISOString(),
    token,
    ...optional('procStart', processStart(process.pid)),
    ...optional('pidNamespace', pidNamespace()),
  }
  const data = JSON.stringify(holder) + '\n'
  const temp = `${path}.${token}.tmp`
  installExitHook()
  liveTokens.add(token)
  let acquired = false
  try {
    own(temp, token)
    await writeExclusive(temp, data)
    let blockedBy: Seen | 'takeover' = 'takeover'
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      // Registered before the file can exist, so the exit hook never misses it.
      const registered = !owned.has(path)
      if (registered) own(path, token)
      if (await createFrom(temp, path, data)) {
        acquired = true
        own(path, token)
        return { ok: true, token }
      }
      if (registered) owned.delete(path)

      const seen = await readLock(path)
      if (seen.state === 'missing') continue
      if (seen.state === 'busy') {
        // Another process is removing or creating the lock right now; see what is there once it is done.
        blockedBy = seen
        await sleep(RETRY_BASE_MS + Math.random() * RETRY_JITTER_MS)
        continue
      }
      if (seen.state === 'unreadable' || !isStale(seen.holder)) {
        return { ok: false, blockedBy: seen }
      }
      blockedBy = seen
      if (depth >= MAX_CLAIM_DEPTH) break
      const claimBlockedBy = await removeStale(path, seen.holder.token, now, depth)
      if (claimBlockedBy === undefined) continue
      // The claim already waited its full time for a file that stayed busy; waiting that long again each round would take minutes.
      if (claimBlockedBy !== 'takeover' && claimBlockedBy.state === 'busy') {
        return { ok: false, blockedBy: claimBlockedBy }
      }
      // Someone else is taking the stale lock over right now; see who ends up holding it.
      await sleep(RETRY_BASE_MS + Math.random() * RETRY_JITTER_MS)
    }
    return { ok: false, blockedBy }
  } finally {
    if (!acquired) liveTokens.delete(token)
    owned.delete(temp)
    await unlink(temp).catch(() => undefined)
  }
}

/** Removes the lock at `path` if it still carries `staleToken`. Resolves with what kept it from the claim when it could not have it. */
async function removeStale(
  path: string,
  staleToken: string,
  now: () => Date,
  depth: number,
): Promise<Seen | 'takeover' | undefined> {
  const claimPath = `${path}.claim-${staleToken}`
  const claim = await tryAcquire(claimPath, now, depth + 1)
  if (!claim.ok) return claim.blockedBy
  try {
    // Only the claim holder may remove the lock with this token, and a token
    // is never reused, so what is removed here is the stale lock or nothing.
    await removeIfOurs(path, staleToken)
    return undefined
  } finally {
    try {
      await removeIfOurs(claimPath, claim.token)
    } finally {
      disown(claimPath, claim.token)
    }
  }
}

/** Atomically creates `path` holding `data`; resolves false when it already exists. */
async function createFrom(temp: string, path: string, data: string): Promise<boolean> {
  try {
    await link(temp, path)
    return true
  } catch (error) {
    const code = errnoCode(error)
    if (code === 'EEXIST') return false
    if (code === undefined || !NO_HARD_LINKS.has(code)) {
      if (isBusy(error)) return false
      throw error
    }
  }
  // No hard links on this file system: exclusive create, then write. A crash
  // in between leaves an empty lock, which readers treat as held.
  try {
    await writeExclusive(path, data)
    return true
  } catch (error) {
    if (errnoCode(error) === 'EEXIST' || isBusy(error)) return false
    throw error
  }
}

async function writeExclusive(path: string, data: string): Promise<void> {
  const handle = await open(path, 'wx', 0o600)
  try {
    await handle.writeFile(data)
  } finally {
    await handle.close()
  }
}

async function removeIfOurs(path: string, token: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const seen = await readLock(path)
    if (seen.state === 'missing' || seen.state === 'unreadable') return
    try {
      if (seen.state === 'busy') throw seen.error
      if (seen.holder.token !== token) return
      await unlink(path)
      return
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') return
      if (!isBusy(error) || attempt >= MAX_REMOVE_ATTEMPTS) throw error
      await sleep(RETRY_BASE_MS + Math.random() * RETRY_JITTER_MS)
    }
  }
}

async function readLock(path: string): Promise<Seen> {
  let data: Buffer
  try {
    data = await readFile(path)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return { state: 'missing' }
    if (isBusy(error)) return { state: 'busy', error }
    throw error
  }
  const holder = parseHolder(data)
  return holder === undefined ? { state: 'unreadable' } : { state: 'held', holder }
}

function parseHolder(data: Buffer): LockHolder | undefined {
  if (data.length > MAX_LOCK_BYTES) return undefined
  let value: unknown
  try {
    value = JSON.parse(data.toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const { pid, host, acquiredAt, token, procStart, pidNamespace: namespace } = record
  if (
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof host !== 'string' ||
    typeof acquiredAt !== 'string' ||
    typeof token !== 'string' ||
    !TOKEN_PATTERN.test(token) ||
    (procStart !== undefined && typeof procStart !== 'string') ||
    (namespace !== undefined && typeof namespace !== 'string')
  ) {
    return undefined
  }
  return {
    pid,
    host,
    acquiredAt,
    token,
    ...optional('procStart', procStart),
    ...optional('pidNamespace', namespace),
  }
}

/** True only when the holder certainly no longer exists; anything unsure counts as held. */
function isStale(holder: LockHolder): boolean {
  if (holder.host !== hostname()) return false
  const namespace = pidNamespace()
  if (
    holder.pidNamespace !== undefined &&
    holder.pidNamespace !== namespace &&
    // Windows and macOS have no PID namespaces: a lock that names one was taken inside WSL or a container, whose pids cannot be checked from here.
    (namespace !== undefined || process.platform !== 'linux')
  ) {
    return false
  }
  // Our own pid on a lock we do not hold: an earlier process that had this pid.
  if (holder.pid === process.pid) return !liveTokens.has(holder.token)
  if (!processExists(holder.pid)) return true
  if (holder.procStart !== undefined) {
    const start = processStart(holder.pid)
    if (start !== undefined && start !== holder.procStart) return true
  }
  return false
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists and belongs to someone else.
    return errnoCode(error) !== 'ESRCH'
  }
}

/** Start time of `pid` in clock ticks since boot (Linux only). */
function processStart(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // The command name may hold spaces and parentheses; fields resume after the last ')'.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const start = fields[19]
    return start !== undefined && /^\d+$/.test(start) ? start : undefined
  } catch {
    return undefined
  }
}

let cachedNamespace: string | undefined | null = null

function pidNamespace(): string | undefined {
  if (cachedNamespace !== null) return cachedNamespace
  cachedNamespace = undefined
  if (process.platform === 'linux') {
    try {
      cachedNamespace = readlinkSync('/proc/self/ns/pid')
    } catch {
      cachedNamespace = undefined
    }
  }
  return cachedNamespace
}

function own(path: string, token: string): void {
  owned.set(path, token)
}

function disown(path: string, token: string): void {
  if (owned.get(path) === token) owned.delete(path)
  liveTokens.delete(token)
}

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  // Runs on a normal exit and on process.exit(); a killed process leaves its
  // lock behind, which the next writer finds stale and takes over.
  process.on('exit', () => {
    for (const [path, token] of owned) {
      try {
        if (path.endsWith('.tmp') || parseHolder(readFileSync(path))?.token === token) {
          unlinkSync(path)
        }
      } catch {
        // Nothing can be reported or retried while the process is exiting.
      }
    }
  })
}

function lockedError(path: string, what: string, blockedBy: Seen | 'takeover'): HarnessError {
  if (blockedBy !== 'takeover' && blockedBy.state === 'held') {
    const holder = blockedBy.holder
    const stale = isStale(holder)
    return new HarnessError(
      'session_locked',
      stale
        ? `${capitalise(what)} has a lock left by ${describeHolder(holder)} that could not be taken over; if no wanli process is using the session, delete ${path} and its ".claim-" files.`
        : holder.pid === process.pid && holder.host === hostname()
          ? `${capitalise(what)} is already open for writing in this process (pid ${holder.pid}); close that handle before appending through another one.`
          : `${capitalise(what)} is in use by ${describeHolder(holder)}. Only one process can write to a session: close that process, or start a new session.`,
    )
  }
  return new HarnessError(
    'session_locked',
    blockedBy === 'takeover'
      ? `${capitalise(what)} is being taken over by another process; try again.`
      : blockedBy.state === 'busy'
        ? `${capitalise(what)} has a lock file that another process is using or that cannot be opened (${path}: ${errnoCode(blockedBy.error) ?? 'error'}); try again.`
        : `${capitalise(what)} has a lock file that cannot be read (${path}); if no wanli process is using the session, delete that file.`,
  )
}

function describeHolder(holder: LockHolder): string {
  const where = holder.host === hostname() ? '' : ` on host ${JSON.stringify(holder.host)}`
  return `process ${holder.pid}${where}, which took the lock at ${JSON.stringify(holder.acquiredAt)}`
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function optional<K extends string>(key: K, value: unknown): { [P in K]?: string } {
  return (typeof value === 'string' ? { [key]: value } : {}) as { [P in K]?: string }
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms))
}

/** Whether `error` is what Windows answers while another process removes or opens the file; elsewhere such an error is a real one. */
function isBusy(error: unknown): boolean {
  const code = errnoCode(error)
  return process.platform === 'win32' && code !== undefined && BUSY.has(code)
}

function errnoCode(error: unknown): string | undefined {
  if (error instanceof HarnessError || typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}
