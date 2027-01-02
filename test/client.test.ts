import { readFileSync } from 'node:fs'
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { Client, createClient, type AyzeoOptions, type Timing } from '../src/client.js'
import { CLIENT_NAME, CLIENT_VERSION } from '../src/version.js'
import { counted, RULES, startMock, status, type Mock } from './mock-server.js'

const KEY = 'test-key'
const hit = (url = '/') => ({
  url,
  method: 'GET',
  host: 'example.com',
  userAgent: 'GPTBot/1.2',
})

let mock: Mock
let clients: Client[]
let log: { message: string; details?: Record<string, unknown> | undefined }[]
let warnings: MockInstance<typeof process.emitWarning>

const messages = () => log.map((entry) => entry.message)
const until = (check: () => unknown) =>
  vi.waitFor(
    () => {
      if (!check()) throw new Error('not yet')
    },
    { timeout: 3000, interval: 5 },
  )

function start(timing: Partial<Timing> = {}, options: Partial<AyzeoOptions> = {}): Client {
  const client = new Client(
    {
      key: KEY,
      endpoint: mock.url,
      debug: (message, details) => log.push({ message, details }),
      ...options,
    },
    { flushIntervalMs: 20, requestTimeoutMs: 300, retryPauseMs: 10, ...timing },
  )
  clients.push(client)
  return client
}

beforeEach(async () => {
  mock = await startMock(KEY)
  clients = []
  log = []
  warnings = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
})

afterEach(async () => {
  await Promise.all(clients.map((client) => client.shutdown(0)))
  await mock.close()
  vi.restoreAllMocks()
})

describe('sending', () => {
  it('sends the agreed request', async () => {
    const client = start()
    expect(client.capture(hit('/a?secret=1'), 200)).toBe(true)
    await until(() => mock.batches.length === 1)
    const [batch] = mock.batches
    expect(batch?.headers).toMatchObject({
      authorization: 'Bearer test-key',
      'content-type': 'application/json',
      'user-agent': `${CLIENT_NAME}/${CLIENT_VERSION}`,
    })
    expect(batch?.body.client).toEqual({ name: CLIENT_NAME, version: CLIENT_VERSION })
    expect(batch?.body.events).toEqual([
      {
        ts: expect.any(String) as string,
        host: 'example.com',
        path: '/a',
        method: 'GET',
        userAgent: 'GPTBot/1.2',
        status: 200,
      },
    ])
    expect(JSON.stringify(batch?.body)).not.toContain('secret')
  })

  it('knows the version it ships with', () => {
    const { name, version } = JSON.parse(readFileSync('package.json', 'utf8')) as Record<
      string,
      string
    >
    expect([CLIENT_NAME, CLIENT_VERSION]).toEqual([name, version])
  })

  it('collects events and sends them together', async () => {
    const client = start()
    for (let i = 0; i < 30; i++) client.capture(hit(`/${i}`))
    await until(() => mock.events().length === 30)
    expect(mock.batches).toHaveLength(1)
  })

  it('does not wait for the interval when many events are waiting', async () => {
    const client = start({ flushIntervalMs: 60_000 })
    for (let i = 0; i < 100; i++) client.capture(hit(`/${i}`))
    await until(() => mock.events().length === 100)
  })

  it('sends 0 for a status that is no status', async () => {
    const client = start()
    for (const value of [undefined, 0, 99, 600, Number.NaN, 200.5]) client.capture(hit(), value)
    await client.flush()
    expect(mock.events().map((event) => event['status'])).toEqual([0, 0, 0, 0, 0, 0])
  })

  it('stays below the limits for events and bytes', async () => {
    const client = start({ flushIntervalMs: 60_000 })
    // The first 100 start a send; the rest waits behind it and has to be split.
    for (let i = 0; i < 1300; i++) client.capture(hit(`/${i}/${'ü'.repeat(i > 900 ? 1000 : 0)}`))
    await client.flush()
    expect(mock.events()).toHaveLength(1300)
    expect(Math.max(...mock.batches.map((batch) => batch.bytes))).toBeLessThan(256_000)
    expect(Math.max(...mock.batches.map((batch) => batch.body.events.length))).toBe(500)
  })

  it('keeps at most maxQueue events', async () => {
    const client = start({ flushIntervalMs: 60_000, maxQueue: 5 })
    const queued = Array.from({ length: 9 }, () => client.capture(hit()))
    expect(queued.filter(Boolean)).toHaveLength(5)
    expect(messages().filter((message) => message.includes('queue is full'))).toHaveLength(1)
    await client.flush()
    expect(client.capture(hit())).toBe(true)
  })
})

describe('answers', () => {
  it('tries once more after a 5xx', async () => {
    mock.replies.push(status(500))
    const client = start()
    client.capture(hit())
    await client.flush()
    expect(mock.batches).toHaveLength(2)
    expect(messages()).toContain('Batch sent')
  })

  it('drops the batch after two failures and goes on with the next one', async () => {
    mock.replies.push(status(503), status(503))
    const client = start()
    client.capture(hit('/lost'))
    await client.flush()
    expect(mock.batches).toHaveLength(2)
    client.capture(hit('/next'))
    await client.flush()
    expect(mock.batches[2]?.body.events[0]?.['path']).toBe('/next')
  })

  it('gives up on a server that does not answer', async () => {
    mock.replies.push(
      () => undefined,
      () => undefined,
    )
    const client = start({ requestTimeoutMs: 50 })
    client.capture(hit())
    await client.flush()
    expect(mock.batches).toHaveLength(2)
    expect(messages()).toContain('Ayzeo could not be reached, the batch is dropped')
  })

  it.each([400, 422, 403, 404, 302])('does not repeat a batch after %i', async (code) => {
    mock.replies.push(status(code, code === 302 ? { location: `${mock.url}/elsewhere` } : {}))
    const client = start()
    client.capture(hit())
    await client.flush()
    await client.flush()
    expect(mock.batches).toHaveLength(1)
    expect(mock.strayRequests).toEqual([])
  })

  it('pauses after a 401, warns once, and tries again later', async () => {
    mock.replies.push(status(401), status(401))
    const client = start({ unauthorizedPauseMs: 80 })
    client.capture(hit())
    await client.flush()
    expect(client.capture(hit())).toBe(false)
    await until(() => client.capture(hit()))
    await client.flush()
    expect(mock.batches).toHaveLength(2)
    expect(warnings).toHaveBeenCalledTimes(1)
    await until(() => client.capture(hit('/again')))
    await client.flush()
    expect(mock.batches).toHaveLength(3)
  })

  it('sends smaller batches after a 413', async () => {
    mock.replies.push(status(413), status(413))
    const client = start({ flushIntervalMs: 60_000 })
    for (let i = 0; i < 8; i++) client.capture(hit(`/${i}`))
    await client.flush()
    expect(mock.batches.map((batch) => batch.body.events.length)).toEqual([8, 4, 2, 4, 2])
    expect(mock.batches.slice(2).flatMap((b) => b.body.events.map((e) => e['path']))).toEqual(
      Array.from({ length: 8 }, (_, i) => `/${i}`),
    )
  })

  it('drops a single event that is too large', async () => {
    mock.replies.push(status(413))
    const client = start()
    client.capture(hit())
    await client.flush()
    await client.flush()
    expect(mock.batches).toHaveLength(1)
  })

  it('waits as long as a 429 asks and keeps the batch', async () => {
    mock.replies.push(status(429, { 'retry-after': '1' }))
    const client = start()
    client.capture(hit('/kept'))
    await client.flush()
    await client.flush()
    expect(mock.batches).toHaveLength(1)
    const before = Date.now()
    await until(() => mock.batches.length === 2)
    expect(Date.now() - before).toBeGreaterThan(700)
    expect(mock.batches[1]?.body.events[0]?.['path']).toBe('/kept')
  })

  it.each([
    [undefined, 60_000],
    ['nonsense', 60_000],
    ['50000', 50_000_000],
    ['999999', 86_400_000],
    ['0', 1000],
    [new Date(Date.now() - 5000).toUTCString(), 1000],
  ])('reads Retry-After %s', async (header, expected) => {
    mock.replies.push(status(429, header === undefined ? {} : { 'retry-after': header }))
    const client = start()
    client.capture(hit())
    await client.flush()
    expect(log.find((entry) => entry.details?.['waitMs'])?.details?.['waitMs']).toBe(expected)
  })

  it('goes on after a 429 when the timer fires early and no new request comes', async () => {
    mock.replies.push(status(429, { 'retry-after': '1' }))
    const client = start({ maxQueue: 1 })
    client.capture(hit())
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    await client.flush()
    // The clock stands still, so the pause is not over when the timer fires.
    await new Promise((resolve) => setTimeout(resolve, 1100))
    expect(mock.batches).toHaveLength(1)
    clock.mockRestore()
    await until(() => mock.batches.length === 2)
  })

  it('keeps events after a 429 that follows a 401', async () => {
    mock.replies.push(status(401), status(429))
    const client = start({ unauthorizedPauseMs: 30 })
    client.capture(hit())
    await client.flush()
    await until(() => client.capture(hit()))
    await client.flush()
    expect(client.capture(hit())).toBe(true)
  })

  it('does not exceed the queue limit when a batch comes back', async () => {
    mock.replies.push((response) => {
      for (let i = 0; i < 5; i++) client.capture(hit(`/new${i}`))
      response.writeHead(429, { 'retry-after': '1' }).end()
    })
    const client = start({ maxQueue: 5 })
    for (let i = 0; i < 5; i++) client.capture(hit(`/old${i}`))
    await client.flush()
    await until(() => mock.batches.length === 2)
    expect(mock.batches[1]?.body.events.map((event) => event['path'])).toEqual(
      Array.from({ length: 5 }, (_, i) => `/old${i}`),
    )
  })

  it.each([202, 401, 429])('sends once when the body of a %i cannot be read', async (code) => {
    mock.replies.push((response) => {
      response.writeHead(code)
      response.write('{')
    })
    const client = start({ requestTimeoutMs: 60 })
    client.capture(hit())
    await client.flush()
    expect(mock.batches).toHaveLength(1)
  })

  it.each([202, 401, 429])('accepts a %i from a fetch with another body type', async (code) => {
    const replaced = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve({
        ok: code === 202,
        status: code,
        headers: new Headers(),
        body: {},
        bodyUsed: false,
      } as unknown as Response),
    )
    const client = start({}, { debug: undefined })
    client.capture(hit())
    await client.flush()
    expect(replaced.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it('stops reading an answer that does not end', async () => {
    let written = 0
    mock.replies.push((response) => {
      response.writeHead(202)
      const chunk = Buffer.alloc(64 * 1024, 32)
      const write = (): void => {
        while (!response.destroyed && response.write(chunk)) written += chunk.length
      }
      response.on('drain', write)
      write()
    })
    const client = start({ requestTimeoutMs: 5000 })
    client.capture(hit())
    await client.flush()
    expect(messages()).toContain('Batch sent')
    expect(written).toBeLessThan(20_000_000)
  })

  it('counts a 202 with a broken body as sent', async () => {
    mock.replies.push((response) => response.writeHead(202).end('oops'))
    const client = start()
    client.capture(hit())
    await client.flush()
    expect(mock.batches).toHaveLength(1)
    expect(messages()).toContain('Batch sent')
  })
})

describe('batch id', () => {
  const ids = () => mock.batches.map((batch) => batch.body.batchId)
  const paths = (index: number) => mock.batches[index]?.body.events.map((event) => event['path'])

  it('is a new random id for every batch', async () => {
    const client = start()
    for (let i = 0; i < 3; i++) {
      client.capture(hit())
      await client.flush()
    }
    expect(new Set(ids()).size).toBe(3)
    for (const id of ids()) expect(id).toMatch(/^[A-Za-z0-9_-]{16,64}$/)
  })

  it.each([
    ['a 5xx', status(503)],
    ['a lost answer', (response) => response.destroy()],
  ])('stays the same on the retry after %s', async (_name, reply) => {
    mock.replies.push(reply)
    const client = start()
    client.capture(hit())
    await client.flush()
    expect(ids()).toHaveLength(2)
    expect(ids()[1]).toBe(ids()[0])
    expect(mock.batches[1]?.body).toEqual(mock.batches[0]?.body)
  })

  it('belongs to the same events when a lost answer is followed by a 429', async () => {
    mock.replies.push((response) => response.destroy(), status(429, { 'retry-after': '1' }))
    const client = start()
    client.capture(hit('/1'))
    client.capture(hit('/2'))
    await client.flush()
    // Comes in during the pause and must not slip into the batch that may have arrived.
    client.capture(hit('/3'))
    await until(() => mock.batches.length === 4)
    expect([0, 1, 2, 3].map(paths)).toEqual([['/1', '/2'], ['/1', '/2'], ['/1', '/2'], ['/3']])
    expect(new Set(ids().slice(0, 3)).size).toBe(1)
    expect(ids()[3]).not.toBe(ids()[0])
  })

  it('does not cover events that arrived while the batch was on its way', async () => {
    mock.replies.push((response, received) => {
      client.capture(hit('/2'))
      status(429, { 'retry-after': '1' })(response, received)
    })
    const client = start()
    client.capture(hit('/1'))
    await client.flush()
    await until(() => mock.batches.length === 3)
    expect([0, 1, 2].map(paths)).toEqual([['/1'], ['/1'], ['/2']])
    expect(ids()[1]).toBe(ids()[0])
    expect(ids()[2]).not.toBe(ids()[0])
  })

  it('is forgotten when the waiting batch is dropped at the end of the process', async () => {
    mock.replies.push(status(429, { 'retry-after': '1' }))
    const client = start()
    client.capture(hit('/1'))
    await client.flush()
    client.finishBeforeExit()
    await until(() => messages().includes('Not sent in time'))
    client.capture(hit('/2'))
    client.capture(hit('/3'))
    await until(() => mock.batches.length === 2)
    expect(paths(1)).toEqual(['/2', '/3'])
    expect(ids()[1]).not.toBe(ids()[0])
  })

  it('is new for each part of a batch that was too large', async () => {
    mock.replies.push(status(413))
    const client = start({ flushIntervalMs: 60_000 })
    for (let i = 0; i < 4; i++) client.capture(hit(`/${i}`))
    await client.flush()
    expect(mock.batches.map((batch) => batch.body.events.length)).toEqual([4, 2, 2])
    expect(new Set(ids()).size).toBe(3)
  })

  it('is forgotten with the batch when the key is rejected', async () => {
    mock.replies.push(status(429, { 'retry-after': '1' }), status(401))
    const client = start({ unauthorizedPauseMs: 10 })
    client.capture(hit('/1'))
    client.capture(hit('/2'))
    await client.flush()
    await until(() => mock.batches.length === 2)
    // Waits for the answer as well.
    await client.flush()
    await until(() => client.capture(hit('/3')))
    client.capture(hit('/4'))
    client.capture(hit('/5'))
    await client.flush()
    expect(mock.batches.slice(2).flatMap((_, index) => paths(index + 2))).toEqual([
      '/3',
      '/4',
      '/5',
    ])
    expect(ids()[2]).not.toBe(ids()[0])
  })

  it('never reaches the debug hook', async () => {
    mock.replies.push(status(503), status(429, { 'retry-after': '1' }))
    const client = start()
    client.capture(hit())
    await client.shutdown()
    expect(ids()[0]).toBeDefined()
    expect(JSON.stringify(log)).not.toContain(ids()[0])
  })

  it('is left out where the runtime cannot make one', async () => {
    vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
      throw new Error('not supported')
    })
    const client = start()
    client.capture(hit())
    await client.flush()
    expect(mock.events()).toHaveLength(1)
    expect(mock.batches[0]?.body).not.toHaveProperty('batchId')
  })
})

describe('warnings', () => {
  const warned = () => warnings.mock.calls.map(([message]) => String(message))
  const send = async (client: Client, times = 1) => {
    for (let i = 0; i < times; i++) {
      client.capture(hit())
      await client.flush()
    }
  }
  // Time only passes when a test says so.
  const freeze = () => {
    let now = performance.now()
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    return (minutes: number) => (now += minutes * 60_000)
  }

  it('says that sending keeps failing, once a day', async () => {
    const pass = freeze()
    const client = start({ retryPauseMs: 1 })
    mock.fallback = status(503)
    await send(client, 5)
    pass(4)
    await send(client)
    expect(warned()).toEqual([])
    pass(2)
    await send(client)
    expect(warned()).toEqual([
      `Sending to ${mock.url}/api/ingest/v1/events has failed for 6 minutes (last answer: 503). The events are lost.`,
    ])
    pass(23 * 60)
    await send(client)
    expect(warned()).toHaveLength(1)
    pass(60)
    await send(client)
    expect(warned()).toHaveLength(2)
    expect(messages()).toContain(warned()[1])
  })

  it.each([
    [200, 'last answer: 200'],
    [404, 'last answer: 404'],
    [302, 'last answer: 302'],
    [undefined, 'no answer'],
  ])('counts %s as a failure', async (code, text) => {
    const pass = freeze()
    const client = start({ retryPauseMs: 1 })
    mock.fallback = code === undefined ? (response) => response.destroy() : status(code)
    await send(client, 2)
    pass(10)
    expect(warned()).toEqual([])
    await send(client)
    expect(warned()).toHaveLength(1)
    expect(warned()[0]).toContain(text)
  })

  it('does not warn after a long time with only two failures, or with a success between', async () => {
    const pass = freeze()
    const client = start({ retryPauseMs: 1 })
    for (let i = 0; i < 3; i++) {
      mock.fallback = status(503)
      await send(client)
      pass(60)
      await send(client)
      mock.fallback = counted(1, 0)
      await send(client)
    }
    expect(warned()).toEqual([])
  })

  it('does not take the end of the app for a failure', async () => {
    const client = start({ retryPauseMs: 1, warnAfterMs: 0 })
    mock.fallback = status(503)
    await send(client, 2)
    mock.fallback = () => undefined
    client.capture(hit())
    await client.shutdown(20)
    expect(mock.batches).toHaveLength(5)
    expect(warned()).toEqual([])
  })

  it('says that nothing was counted, without a debug hook', async () => {
    mock.fallback = (response, received) => {
      counted(0, received.body.events.length)(response, received)
    }
    const client = start({}, { debug: undefined })
    await send(client, 19)
    expect(warned()).toEqual([])
    await send(client, 5)
    expect(warned()).toHaveLength(1)
    expect(warned()[0]).toMatch(
      /received 20 events from this app and counted none.*project.*trust proxy.*clock/,
    )
  })

  it('says nothing about uncounted events once one was counted', async () => {
    mock.replies.push(counted(1, 0))
    mock.fallback = counted(0, 30)
    await send(start(), 3)
    expect(warned()).toEqual([])
  })

  it.each([
    [undefined, undefined],
    ['0', '30'],
    [0, undefined],
    [null, 30],
  ])('ignores an answer with the numbers %j and %j', async (accepted, dropped) => {
    mock.fallback = counted(accepted, dropped)
    await send(start(), 3)
    expect(warned()).toEqual([])
  })

  it('says that events are lost, once', async () => {
    const client = start({ flushIntervalMs: 60_000, maxQueue: 2 })
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 5; j++) client.capture(hit())
      await client.flush()
    }
    expect(warned()).toEqual([expect.stringContaining('some are lost')])
  })

  it('measures the time from the first failure after a success', async () => {
    const pass = freeze()
    const client = start({ retryPauseMs: 1 })
    mock.fallback = status(503)
    await send(client)
    mock.fallback = counted(1, 0)
    await send(client)
    pass(60)
    mock.fallback = status(503)
    await send(client, 5)
    expect(warned()).toEqual([])
  })

  it.each([
    [401, 1],
    [413, 0],
    [429, 0],
  ])('does not take a %i for a failed batch', async (code, other) => {
    const client = start({ retryPauseMs: 1, warnAfterMs: 0, unauthorizedPauseMs: 0 })
    mock.fallback = status(503)
    await send(client, 2)
    mock.fallback = undefined
    mock.replies.push(status(code, { 'retry-after': '1' }))
    client.capture(hit('/a'))
    client.capture(hit('/b'))
    await client.flush()
    // It also ends the row of failures: one more is not the third.
    mock.fallback = status(503)
    await until(() => Date.now() >= client['pausedUntil'])
    client.capture(hit())
    await client.flush()
    expect(warned().filter((text) => text.startsWith('Sending'))).toEqual([])
    expect(warned()).toHaveLength(other)
  })

  it('repeats a rejected key once a day', async () => {
    const pass = freeze()
    const client = start({ unauthorizedPauseMs: 0 })
    mock.fallback = status(401)
    await send(client, 3)
    expect(warned()).toEqual([expect.stringContaining('rejected the ingest key')])
    pass(25 * 60)
    await send(client)
    expect(warned()).toHaveLength(2)
  })

  it('limits each kind of warning on its own', async () => {
    const client = start({ flushIntervalMs: 60_000, maxQueue: 1, retryPauseMs: 1, warnAfterMs: 0 })
    mock.fallback = status(503)
    client.capture(hit())
    client.capture(hit())
    await send(client, 3)
    expect(warned()).toHaveLength(2)
  })
})

describe('rules', () => {
  it('fetches them with the first request, without the key, and uses them', async () => {
    mock.rules = (response) =>
      response.end(JSON.stringify({ ...RULES, agentUserAgentTokens: ['brandnewbot'] }))
    const client = start()
    const fresh = { ...hit(), userAgent: 'BrandNewBot/1' }
    expect(client.capture(fresh)).toBe(false)
    await until(() => client.capture(fresh))
    expect(client.capture(hit())).toBe(false)
    expect(mock.rulesRequests).toHaveLength(1)
    expect(mock.rulesRequests[0]?.authorization).toBeUndefined()
  })

  it('works with the built-in ones when the endpoint fails, and asks again later', async () => {
    mock.rules = (response) => response.writeHead(500).end()
    const client = start({ rulesRetryMs: 40 })
    expect(client.capture(hit())).toBe(true)
    await until(() => {
      client.capture(hit())
      return mock.rulesRequests.length >= 2
    })
    expect(client.capture(hit())).toBe(true)
  })

  it('asks again when the time the endpoint gave is over', async () => {
    const client = start()
    client.capture(hit())
    await until(() => messages().includes('Rules refreshed'))
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 3_500_000)
    client.capture(hit())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(mock.rulesRequests).toHaveLength(1)
    clock.mockReturnValue(now + 3_700_000)
    client.capture(hit())
    await until(() => mock.rulesRequests.length === 2)
  })

  it('does nothing before the first request', async () => {
    start()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(mock.rulesRequests).toHaveLength(0)
  })
})

describe('shutdown', () => {
  it('sends what is waiting and then stops', async () => {
    const client = start({ flushIntervalMs: 60_000 })
    client.capture(hit())
    await client.shutdown()
    expect(mock.events()).toHaveLength(1)
    expect(client.capture(hit())).toBe(false)
  })

  it('sends events that arrived during a running send', async () => {
    mock.replies.push((response) => setTimeout(() => response.writeHead(202).end('{}'), 60))
    const client = start({ flushIntervalMs: 60_000 })
    client.capture(hit('/1'))
    void client.flush()
    client.capture(hit('/2'))
    await client.shutdown()
    expect(mock.events()).toHaveLength(2)
  })

  it.each([
    ['a request that hangs', 60_000, 1, () => mock.replies.push(() => undefined)],
    ['the pause before a retry', 300, 60_000, () => mock.replies.push(status(500))],
  ])('does not wait longer than asked for %s', async (_name, request, pause, prepare) => {
    prepare()
    const client = start({ requestTimeoutMs: request, retryPauseMs: pause })
    client.capture(hit())
    const before = Date.now()
    await client.shutdown(100)
    expect(Date.now() - before).toBeLessThan(250)
    expect(mock.batches).toHaveLength(1)
  })

  it.each([undefined, null, 'SIGTERM', Number.NaN, Infinity, 2 ** 40])(
    'sends what is waiting when it is given %s',
    async (value) => {
      const client = start({ flushIntervalMs: 60_000 })
      client.capture(hit())
      await client.shutdown(value as number)
      expect(mock.events()).toHaveLength(1)
    },
  )

  it('ends in time when the app has replaced fetch with one that never settles', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => undefined))
    const client = start({ requestTimeoutMs: 60_000 })
    client.capture(hit())
    const before = Date.now()
    await client.shutdown(100)
    expect(Date.now() - before).toBeLessThan(250)
  })

  it('works where the process functions exist but throw', async () => {
    const refuse = (): never => {
      throw new Error('not supported')
    }
    vi.spyOn(process, 'on').mockImplementation(refuse)
    vi.spyOn(process, 'removeListener').mockImplementation(refuse)
    const client = start()
    expect(client.capture(hit())).toBe(true)
    await client.flush()
    expect(mock.events()).toHaveLength(1)
  })

  it('shares one exit listener between clients', async () => {
    const before = process.listenerCount('beforeExit')
    const many = Array.from({ length: 12 }, () => start())
    for (const client of many) client.capture(hit())
    expect(process.listenerCount('beforeExit')).toBe(before + 1)
    await Promise.all(many.map((client) => client.flush()))
    expect(process.listenerCount('beforeExit')).toBe(before)
  })

  it('can be called twice and removes its listener', async () => {
    const before = process.listenerCount('beforeExit')
    const client = start()
    client.capture(hit())
    expect(process.listenerCount('beforeExit')).toBe(before + 1)
    await Promise.all([client.shutdown(), client.shutdown()])
    expect(process.listenerCount('beforeExit')).toBe(before)
  })
})

describe('setup', () => {
  it.each<[string, unknown]>([
    ['no options', undefined],
    ['no key', { key: undefined }],
    ['a blank key', { key: '  ' }],
    ['a key of the wrong type', { key: 5 }],
    ['a key with a line break', { key: 'secret\nvalue' }],
    ['an endpoint that is no address', { key: KEY, endpoint: 'ayzeo' }],
    ['an endpoint with a path', { key: KEY, endpoint: 'https://relay.example/ayzeo' }],
    ['an endpoint with a password', { key: KEY, endpoint: 'https://user:secret@ayzeo.com' }],
    ['an endpoint with another protocol', { key: KEY, endpoint: 'ftp://ayzeo.com' }],
  ])('stays off and warns with %s', (_name, options) => {
    const client = createClient(options as AyzeoOptions)
    expect(client.capture(hit())).toBe(false)
    expect(warnings).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warnings.mock.calls)).not.toContain('secret')
  })

  it('stays off without a warning when it is switched off', () => {
    const client = createClient({ key: undefined, enabled: false })
    expect(client.capture(hit())).toBe(false)
    expect(warnings).not.toHaveBeenCalled()
  })

  it('never passes the key to the debug hook', async () => {
    mock.replies.push(status(500), status(401))
    const client = start()
    client.capture(hit())
    await client.shutdown()
    // An error text can repeat the headers it complains about.
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError(`Bearer ${KEY} is not valid`))
    const second = start()
    second.capture(hit())
    await second.shutdown()
    expect(messages()).toContain('A request to Ayzeo failed')
    expect(JSON.stringify(log)).not.toContain(KEY)
    expect(inspect(client, { depth: 9 }) + JSON.stringify(client)).not.toContain(KEY)
  })

  it.each([
    [
      'throws',
      () => {
        throw new Error('hook')
      },
    ],
    ['rejects', () => Promise.reject(new Error('hook'))],
  ])('survives a debug hook that %s', async (_name, debug) => {
    const client = start({}, { debug: debug })
    client.capture(hit())
    await client.flush()
    expect(mock.events()).toHaveLength(1)
  })

  it('survives a request it cannot read', () => {
    const client = start()
    expect(client.capture({} as never)).toBe(false)
    expect(client.capture(undefined as never)).toBe(false)
  })
})
