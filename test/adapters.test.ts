import { once } from 'node:events'
import { createServer, request, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import connect from 'connect'
import express from 'express'
// @ts-expect-error Express 4 is installed under a second name, which has no type package
import express4 from 'express4'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ayzeoExpress } from '../src/express.js'
import { ayzeoHttp } from '../src/http.js'
import { ayzeoNext } from '../src/next.js'
import { startMock, type Mock } from './mock-server.js'

let mock: Mock
let servers: Server[]

beforeEach(async () => {
  mock = await startMock()
  servers = []
})

afterEach(async () => {
  for (const server of servers) {
    server.close()
    server.closeAllConnections()
  }
  await mock.close()
  vi.restoreAllMocks()
})

const options = () => ({ key: 'test-key', endpoint: mock.url })

async function listen(app: RequestListener): Promise<number> {
  const server = createServer(app)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

async function get(port: number, path: string, headers: Record<string, string> = {}) {
  const call = request({
    port,
    path,
    host: '127.0.0.1',
    headers: { host: 'site.test', 'user-agent': 'GPTBot/1.2', ...headers },
  }).end()
  const [response] = (await once(call, 'response')) as [import('node:http').IncomingMessage]
  response.resume()
  await once(response, 'end')
  return response.statusCode
}

const FORWARDED = { host: 'internal:3000', 'x-forwarded-host': 'Shop.test, other.test' }

describe.each([
  ['Express 5', express],
  ['Express 4', express4 as unknown as typeof express],
])('%s', (_name, framework) => {
  it('reports the full path and the final status', async () => {
    const ayzeo = ayzeoExpress(options())
    const app = framework()
    const router = framework.Router()
    router.get('/page', (_request, response) => {
      response.status(418).send('x')
    })
    app.use(ayzeo)
    app.use('/shop', router)
    const port = await listen(app)
    expect(await get(port, '/shop/page?token=1')).toBe(418)
    expect(await get(port, '/missing')).toBe(404)
    expect(await get(port, '/shop/page', { 'user-agent': 'Safari' })).toBe(418)
    await ayzeo.shutdown()
    expect(mock.events().map((event) => [event['path'], event['status']])).toEqual([
      ['/shop/page', 418],
      ['/missing', 404],
    ])
  })

  it.each([
    [1, 'shop.test'],
    [false, 'internal'],
  ])('follows the trust proxy setting %s', async (setting, expected) => {
    const ayzeo = ayzeoExpress(options())
    const app = framework()
    app.set('trust proxy', setting)
    app.use(ayzeo)
    await get(await listen(app), '/', FORWARDED)
    await ayzeo.shutdown()
    expect(mock.events()[0]?.['host']).toBe(expected)
  })
})

// What the option covers does not depend on where the adapter sits or on what later code does.
describe('ignorePaths', () => {
  const ignoring = () => ({ ...options(), ignorePaths: ['/shop/api'] })
  const paths = ['/shop/api/x?a=1', '/shop/API', '/shop/api-docs', '/shop/a']
  const expected = ['/shop/api-docs', '/shop/a']
  const reported = () => mock.events().map((event) => event['path'])

  it.each([
    ['Express 5', express],
    ['Express 4', express4 as unknown as typeof express],
  ])('in a sub-app of %s', async (_name, framework) => {
    const ayzeo = ayzeoExpress(ignoring())
    const app = framework()
    const shop = framework()
    app.use((incoming, _response, next) => {
      incoming.url = incoming.url.replace('/shop/a', '/shop/z')
      next()
    })
    shop.use(ayzeo)
    app.use('/shop', shop)
    const port = await listen(app)
    for (const path of paths) await get(port, path)
    await ayzeo.shutdown()
    expect(reported()).toEqual(expected)
  })

  it('in Connect', async () => {
    const ayzeo = ayzeoExpress(ignoring())
    const app = connect()
    app.use('/shop', ayzeo)
    const port = await listen(app)
    for (const path of paths) await get(port, path)
    await ayzeo.shutdown()
    expect(reported()).toEqual(expected)
  })

  it('in node:http', async () => {
    const ayzeo = ayzeoHttp(ignoring())
    const port = await listen((incoming, response) => {
      ayzeo(incoming, response)
      response.end()
    })
    for (const path of paths) await get(port, path)
    await ayzeo.shutdown()
    expect(reported()).toEqual(expected)
  })

  it('in Next.js', async () => {
    const ayzeo = ayzeoNext(ignoring())
    const headers = { 'user-agent': 'GPTBot', host: 'site.test' }
    for (const path of paths) {
      ayzeo(new Request(`http://localhost:3000${path}`, { headers }), {
        waitUntil: () => undefined,
      })
    }
    await ayzeo.shutdown()
    expect(reported()).toEqual(expected)
  })
})

describe('Connect', () => {
  it.each([
    [true, 'shop.test'],
    [undefined, 'internal'],
  ])('reads the host with trustProxy %s', async (trustProxy, expected) => {
    const ayzeo = ayzeoExpress({ ...options(), trustProxy })
    const app = connect()
    app.use(ayzeo)
    await get(await listen(app), '/', FORWARDED)
    await ayzeo.shutdown()
    expect(mock.events()[0]).toMatchObject({ host: expected, status: 404 })
  })
})

// Everything an adapter has to pass on for the filter to recognise a visit.
const VISITS: [string, Record<string, string>, string, boolean][] = [
  ['a referrer', { referer: 'https://chatgpt.com/c/1' }, '/', true],
  ['a tagged link', { accept: 'text/html' }, '/?utm_source=chatgpt.com', true],
  ['a script call', { referer: 'https://chatgpt.com/', 'sec-fetch-dest': 'empty' }, '/', false],
  ['another type', { referer: 'https://chatgpt.com/', accept: 'application/json' }, '/', false],
]

describe('visits', () => {
  it.each(VISITS)('node:http with %s', async (_name, headers, path, reported) => {
    const ayzeo = ayzeoHttp(options())
    const port = await listen((incoming, response) => {
      ayzeo(incoming, response)
      response.end()
    })
    await get(port, path, { 'user-agent': 'Safari', ...headers })
    await ayzeo.shutdown()
    expect(mock.events()).toHaveLength(reported ? 1 : 0)
  })

  it.each(VISITS)('Next.js with %s', async (_name, headers, path, reported) => {
    const ayzeo = ayzeoNext(options())
    const event = { waitUntil: () => undefined }
    const all = { 'user-agent': 'Safari', host: 'site.test', ...headers }
    ayzeo(new Request(`http://localhost:3000${path}`, { headers: all }), event)
    await ayzeo.shutdown()
    expect(mock.events()).toHaveLength(reported ? 1 : 0)
  })
})

describe('node:http', () => {
  it('reads the host of an HTTP/2 request', async () => {
    const ayzeo = ayzeoHttp(options())
    const response = {
      statusCode: 200,
      headersSent: true,
      once: (_: string, end: () => void) => {
        end()
      },
    }
    ayzeo({ url: '/', headers: { ':authority': 'site.test', 'user-agent': 'GPTBot' } }, response)
    await ayzeo.shutdown()
    expect(mock.events()).toMatchObject([{ host: 'site.test' }])
  })

  it('works in the handler', async () => {
    const ayzeo = ayzeoHttp(options())
    const port = await listen((incoming, response) => {
      ayzeo(incoming, response)
      incoming.url = '/changed'
      response.writeHead(204).end()
    })
    await get(port, '/a?b')
    await ayzeo.shutdown()
    expect(mock.events()).toMatchObject([{ path: '/a', status: 204, host: 'site.test' }])
  })

  it('reports status 0 when the visitor leaves before there is an answer', async () => {
    const ayzeo = ayzeoHttp(options())
    let arrived = (): void => undefined
    const arrival = new Promise<void>((resolve) => (arrived = resolve))
    let closed = (): void => undefined
    const closing = new Promise<void>((resolve) => (closed = resolve))
    const port = await listen((incoming, response) => {
      ayzeo(incoming, response)
      response.once('close', closed)
      arrived()
    })
    const call = request({ port, host: '127.0.0.1', headers: { 'user-agent': 'GPTBot' } }).end()
    call.on('error', () => undefined)
    await arrival
    call.destroy()
    await closing
    await ayzeo.shutdown()
    expect(mock.events()).toMatchObject([{ status: 0 }])
  })

  it('never throws, whatever it is given', () => {
    const ayzeo = ayzeoHttp(options())
    expect(() => {
      ayzeo(undefined as never, undefined as never)
      ayzeo({ headers: { host: 'a.test', 'user-agent': 'gptbot' } }, {} as never)
    }).not.toThrow()
  })
})

describe('Next.js', () => {
  const call = (headers: Record<string, string>, url = 'http://localhost:3000/docs/a?x=1') =>
    new Request(url, { headers })

  it('sends in waitUntil, with the public host and no status', async () => {
    const ayzeo = ayzeoNext(options())
    const pending: Promise<unknown>[] = []
    const event = { waitUntil: (promise: Promise<unknown>) => void pending.push(promise) }
    const forwarded = { 'x-forwarded-host': 'site.test, proxy.test', host: 'x' }
    ayzeo(call({ 'user-agent': 'GPTBot', ...forwarded }), event)
    // An ordinary visitor is not kept waiting for the report of somebody else.
    ayzeo(call({ 'user-agent': 'Safari', host: 'site.test' }), event)
    expect(pending).toHaveLength(1)
    await Promise.all(pending)
    expect(mock.events()).toMatchObject([{ host: 'site.test', path: '/docs/a', status: 0 }])
    pending.length = 0
    ayzeo(call({ 'user-agent': 'Safari', host: 'site.test' }), event)
    expect(pending).toHaveLength(0)
    await ayzeo.shutdown()
  })

  it('does not throw without the second argument', async () => {
    const ayzeo = ayzeoNext(options())
    expect(() => {
      ayzeo(call({ 'user-agent': 'GPTBot', host: 'site.test' }), undefined as never)
    }).not.toThrow()
    await ayzeo.shutdown()
    expect(mock.events()).toHaveLength(1)
  })
})
