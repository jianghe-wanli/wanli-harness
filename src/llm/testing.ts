import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface ReceivedRequest {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: Record<string, any>
}

export type Reply = (response: ServerResponse, request: ReceivedRequest) => void | Promise<void>

export interface FakeServer {
  url: string
  requests: ReceivedRequest[]
  close(): Promise<void>
}

/** A local HTTP server for tests that answers each request with the next reply in the list. */
export async function startFakeServer(replies: Reply[]): Promise<FakeServer> {
  const queue = [...replies]
  const requests: ReceivedRequest[] = []
  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = []
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
    incoming.on('end', () => {
      const request: ReceivedRequest = {
        method: incoming.method ?? '',
        url: incoming.url ?? '',
        headers: incoming.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
      }
      requests.push(request)
      const reply = queue.shift()
      if (reply === undefined) {
        response.writeHead(500).end('test: no reply left')
        return
      }
      void reply(response, request)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

/** Replies with an event stream made of the given pieces, each written on its own. */
export function stream(pieces: string[], tail: 'end' | 'hang' | 'reset' = 'end'): Reply {
  return async (response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const piece of pieces) {
      response.write(piece)
      await new Promise((resolve) => setImmediate(resolve))
    }
    if (tail === 'end') response.end()
    if (tail === 'reset') response.destroy()
  }
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Reply {
  return (response) => {
    response.writeHead(status, { 'content-type': 'application/json', ...headers })
    response.end(JSON.stringify(body))
  }
}

/** Cuts text into pieces of `size` characters, to put event boundaries in awkward places. */
export function pieces(text: string, size: number): string[] {
  const out: string[] = []
  for (let at = 0; at < text.length; at += size) out.push(text.slice(at, at + size))
  return out
}
