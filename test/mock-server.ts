import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface Received {
  headers: IncomingHttpHeaders
  bytes: number
  body: {
    client: { name: string; version: string }
    batchId?: string
    events: Record<string, unknown>[]
  }
}

type Reply = (response: ServerResponse, received: Received) => void

export const RULES = {
  version: 'test',
  ttlSeconds: 3600,
  agentUserAgentTokens: ['gptbot'],
  visitUserAgentTokens: ['geminiios'],
  referrerHosts: ['chatgpt.com'],
  utmSources: ['chatgpt.com'],
}

export const status =
  (code: number, headers: Record<string, string> = {}): Reply =>
  (response) => {
    response.writeHead(code, headers).end('{}')
  }

export const counted =
  (accepted: unknown, dropped: unknown): Reply =>
  (response) => {
    response.writeHead(202).end(JSON.stringify({ accepted, dropped }))
  }

/** Ayzeo as contract v1 describes it. `replies` are used up first, then every valid batch gets a 202. */
export async function startMock(key = 'test-key') {
  const batches: Received[] = []
  const replies: Reply[] = []
  const mock = {
    url: '',
    batches,
    replies,
    fallback: undefined as Reply | undefined,
    rulesRequests: [] as IncomingHttpHeaders[],
    strayRequests: [] as (string | undefined)[],
    rules: ((response) => {
      response.setHeader('content-type', 'application/json').end(JSON.stringify(RULES))
    }) as (response: ServerResponse) => void,
    events: () => batches.flatMap((batch) => batch.body.events),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
        server.closeAllConnections()
      }),
  }
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/ingest/v1/rules') {
      mock.rulesRequests.push(request.headers)
      mock.rules(response)
      return
    }
    if (request.method !== 'POST' || request.url !== '/api/ingest/v1/events') {
      mock.strayRequests.push(request.url)
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const raw = Buffer.concat(chunks)
      const received: Received = {
        headers: request.headers,
        bytes: raw.length,
        body: JSON.parse(raw.toString('utf8')) as Received['body'],
      }
      batches.push(received)
      const reply = replies.shift() ?? mock.fallback
      if (reply) {
        reply(response, received)
      } else if (request.headers.authorization !== `Bearer ${key}`) {
        response.writeHead(401).end()
      } else if (raw.length > 256 * 1024) {
        response.writeHead(413).end()
      } else if (received.body.events.length < 1 || received.body.events.length > 500) {
        response.writeHead(400).end()
      } else {
        response
          .writeHead(202, { 'content-type': 'application/json' })
          .end(JSON.stringify({ accepted: received.body.events.length, dropped: 0 }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  mock.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return mock
}

export type Mock = Awaited<ReturnType<typeof startMock>>
