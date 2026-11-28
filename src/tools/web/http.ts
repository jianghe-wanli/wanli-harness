import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import { connect, type Socket } from 'node:net'
import type { Readable } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'
import { createBrotliDecompress, createGunzip } from 'node:zlib'
import { errorMessage } from '../../core/errors.ts'
import { isBlockedAddress, type Target } from './address.ts'

export interface ResolvedAddress {
  address: string
  family: number
}

/** Where the tool's own network access can be replaced, for tests. */
export interface WebHooks {
  /** Resolves a host name. Defaults to the system resolver. */
  lookup?: (host: string) => Promise<ResolvedAddress[]>
  /** Opens the connection to an address that passed every check. Defaults to a TCP connection. */
  dial?: (address: ResolvedAddress, port: number, signal: AbortSignal) => Promise<Socket>
  /** Certificate authorities to trust instead of the system ones. */
  ca?: string
}

/** An expected failure of one request, worded for the model. */
export class FetchFailure extends Error {}

export interface Reply {
  status: number
  statusText: string
  headers: IncomingHttpHeaders
  /** Reads at most `maxBytes` of the decoded body; `clipped` when there was more. */
  read(maxBytes: number): Promise<{ body: Buffer; clipped: boolean }>
  /** Drops the connection. Safe to call more than once. */
  close(): void
}

const CONNECT_TIMEOUT_MS = 10_000

function defaultLookup(host: string): Promise<ResolvedAddress[]> {
  // The trailing dot makes the name absolute: without it the resolver may append a search
  // domain from resolv.conf and answer for a name other than the one that was approved.
  return dnsLookup(`${host}.`, { all: true })
}

function defaultDial(address: ResolvedAddress, port: number, signal: AbortSignal): Promise<Socket> {
  return new Promise((done, fail) => {
    const socket = connect({ host: address.address, port })
    const abort = (): void => void socket.destroy(new Error('aborted'))
    const timer = setTimeout(
      () => socket.destroy(new Error('connection timed out')),
      CONNECT_TIMEOUT_MS,
    )
    const settle = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort)
    socket.once('connect', () => {
      settle()
      socket.removeAllListeners('error')
      done(socket)
    })
    socket.once('error', (error) => {
      settle()
      fail(error)
    })
  })
}

/** Rejects when `signal` aborts, so a resolver that never answers cannot hold the call. */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, fail) => {
    const abort = (): void => fail(new Error('aborted'))
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    work.then(done, fail).finally(() => signal.removeEventListener('abort', abort))
  })
}

/**
 * The addresses to connect to, every one of them public. One private answer among public ones
 * refuses the host: the name is not one to trust.
 */
async function checkedAddresses(
  target: Target,
  hooks: WebHooks,
  signal: AbortSignal,
): Promise<ResolvedAddress[]> {
  let addresses: ResolvedAddress[]
  if (target.literal !== undefined) {
    addresses = [target.literal]
  } else {
    try {
      addresses = await abortable((hooks.lookup ?? defaultLookup)(target.host), signal)
    } catch (error) {
      if (signal.aborted) throw error
      const code = (error as NodeJS.ErrnoException).code
      throw new FetchFailure(
        `${target.host} could not be resolved${code !== undefined ? ` (${code})` : ''}. Check the host name; do not guess another one.`,
      )
    }
    if (addresses.length === 0) {
      throw new FetchFailure(`${target.host} could not be resolved. Check the host name.`)
    }
  }
  const local = addresses.find((entry) => isBlockedAddress(entry.address))
  if (local !== undefined) {
    throw new FetchFailure(
      `${target.host} resolves to a private, local or reserved address (${local.address}), which fetch never contacts. Do not retry.`,
    )
  }
  return addresses
}

function secure(socket: Socket, target: Target, hooks: WebHooks): Promise<Socket> {
  return new Promise((done, fail) => {
    const name = target.literal?.address ?? target.host
    const secured = tlsConnect({
      socket,
      // Checked against the certificate; the connection itself is the socket above.
      host: name,
      ...(target.literal === undefined ? { servername: name } : {}),
      ALPNProtocols: ['http/1.1'],
      ...(hooks.ca !== undefined ? { ca: hooks.ca } : {}),
    })
    secured.once('secureConnect', () => {
      secured.removeAllListeners('error')
      done(secured)
    })
    secured.once('error', (error) => {
      socket.destroy()
      fail(
        new FetchFailure(`The TLS connection to ${target.host} failed (${errorMessage(error)}).`),
      )
    })
  })
}

function readBody(
  response: IncomingMessage,
  maxBytes: number,
): Promise<{ body: Buffer; clipped: boolean }> {
  const encoding = String(response.headers['content-encoding'] ?? '')
    .trim()
    .toLowerCase()
  let stream: Readable = response
  if (encoding === 'gzip' || encoding === 'x-gzip' || encoding === 'br') {
    const decoder = encoding === 'br' ? createBrotliDecompress() : createGunzip()
    response.on('error', (error) => decoder.destroy(error))
    response.pipe(decoder)
    stream = decoder
  } else if (encoding !== '' && encoding !== 'identity') {
    response.destroy()
    return Promise.reject(
      new FetchFailure(
        `The response uses the content encoding "${encoding.slice(0, 40)}", which fetch cannot read.`,
      ),
    )
  }
  return new Promise((done, fail) => {
    const chunks: Buffer[] = []
    let size = 0
    let raw = 0
    let settled = false
    const finish = (clipped: boolean): void => {
      if (settled) return
      settled = true
      response.destroy()
      if (stream !== response) stream.destroy()
      done({ body: Buffer.concat(chunks), clipped })
    }
    // What arrives is capped as well as what it expands to.
    response.on('data', (chunk: Buffer) => {
      if (stream === response) return
      raw += chunk.length
      if (raw > maxBytes) finish(true)
    })
    stream.on('data', (chunk: Buffer) => {
      if (settled) return
      const room = maxBytes - size
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room))
        size = maxBytes
        finish(true)
        return
      }
      chunks.push(chunk)
      size += chunk.length
    })
    stream.on('end', () => finish(false))
    stream.on('error', (error) => {
      if (settled) return
      settled = true
      response.destroy()
      fail(new FetchFailure(`The response body could not be read (${errorMessage(error)}).`))
    })
  })
}

/**
 * One GET, no redirects followed. The host is resolved here, every answer is checked, and the
 * connection goes to a checked address: the name is not resolved a second time, so a DNS answer
 * that changes between check and connect cannot move the request somewhere else.
 */
export async function get(
  target: Target,
  options: { hooks: WebHooks; signal: AbortSignal; userAgent: string },
): Promise<Reply> {
  const { hooks, signal } = options
  const addresses = await checkedAddresses(target, hooks, signal)
  const dial = hooks.dial ?? defaultDial
  let socket: Socket | undefined
  let failure = 'no address'
  for (const address of addresses) {
    try {
      socket = await dial(address, target.port, signal)
      break
    } catch (error) {
      if (signal.aborted) throw error
      failure = errorMessage(error)
    }
  }
  if (socket === undefined) {
    throw new FetchFailure(`Could not connect to ${target.host}:${target.port} (${failure}).`)
  }
  const raw = socket
  const abort = (): void => void raw.destroy(new Error('aborted'))
  signal.addEventListener('abort', abort, { once: true })
  raw.once('close', () => signal.removeEventListener('abort', abort))
  if (signal.aborted) abort()

  const stream = target.url.protocol === 'https:' ? await secure(raw, target, hooks) : raw
  return new Promise((done, fail) => {
    const request = httpRequest({
      createConnection: () => stream,
      method: 'GET',
      path: `${target.url.pathname}${target.url.search}`,
      setHost: false,
      headers: {
        Host: target.url.host,
        'User-Agent': options.userAgent,
        Accept:
          'text/markdown, text/html;q=0.9, text/plain;q=0.8, application/json;q=0.8, */*;q=0.1',
        'Accept-Encoding': 'gzip, br',
        Connection: 'close',
      },
    })
    request.once('response', (response) => {
      done({
        status: response.statusCode ?? 0,
        statusText: response.statusMessage ?? '',
        headers: response.headers,
        read: (maxBytes) => readBody(response, maxBytes),
        close: () => {
          response.destroy()
          raw.destroy()
        },
      })
    })
    // Without a listener Node drops a 101 reply and the request never settles.
    request.once('upgrade', () => {
      raw.destroy()
      fail(
        new FetchFailure(
          `${target.host} tried to switch protocols (HTTP 101), which fetch does not support. Do not retry.`,
        ),
      )
    })
    signal.addEventListener('abort', () => fail(new Error('aborted')), { once: true })
    request.once('error', (error) => {
      raw.destroy()
      if (signal.aborted) return fail(error)
      fail(new FetchFailure(`The request to ${target.host} failed (${errorMessage(error)}).`))
    })
    request.end()
  })
}
