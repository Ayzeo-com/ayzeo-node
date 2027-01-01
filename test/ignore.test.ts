import { once } from 'node:events'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { runInNewContext } from 'node:vm'
import express from 'express'
// @ts-expect-error Express 4 is installed under a second name, which has no type package
import express4 from 'express4'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '../src/client.js'
import { createIgnoreCheck } from '../src/ignore.js'

const refuse = (positions: number[]): never => {
  throw new Error(`bad entries: ${positions.join()}`)
}

afterEach(() => {
  vi.restoreAllMocks()
})

const PATHS: [string, boolean][] = [
  ['/api', true],
  ['/api/', true],
  ['/api/x', true],
  ['/api//x', true],
  ['/API/X', true],
  ['/api/a.b/c', true],
  ['/', false],
  ['/apiary', false],
  ['/api-docs', false],
  ['/api.json', false],
  ['/features/api', false],
  ['//api/x', false],
  ['/api%2Fx', false],
  ['/%61pi', false],
]

describe('a string', () => {
  it.each(PATHS)('/api and %s', (path, ignored) => {
    expect(createIgnoreCheck(['/api'], refuse)(path)).toBe(ignored)
    expect(createIgnoreCheck(['/other', ' /Api// '], refuse)(path)).toBe(ignored)
  })

  it.each([
    ['Express 5', express],
    ['Express 4', express4 as unknown as typeof express],
  ])('covers what app.use covers in %s', async (_name, framework) => {
    const app = framework()
    app.use('/api', (_request, response) => {
      response.send('mounted')
    })
    app.use((_request, response) => {
      response.send('other')
    })
    const server = createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const mounted: [string, boolean][] = []
    for (const [path] of PATHS) {
      const call = request({ port, host: '127.0.0.1', path }).end()
      const [response] = (await once(call, 'response')) as [AsyncIterable<Buffer>]
      let body = ''
      for await (const chunk of response) body += chunk.toString()
      mounted.push([path, body === 'mounted'])
    }
    server.close()
    server.closeAllConnections()
    expect(mounted).toEqual(PATHS)
  })
})

describe('a string with characters a request carries encoded', () => {
  it.each([
    ['/über', '/%C3%BCber/x', true],
    ['/Über', '/%C3%9Cber', true],
    ['/%C3%BCber', '/%c3%bcber', true],
    ['/my files', '/my%20files/a', true],
    ['/über', '/ueber', false],
  ])('%s and %s', (entry, path, ignored) => {
    expect(createIgnoreCheck([entry], refuse)(path)).toBe(ignored)
  })
})

describe('a regular expression', () => {
  it('is taken as written', () => {
    const isIgnored = createIgnoreCheck([/^\/\.well-known\/oauth-/], refuse)
    expect(isIgnored('/.well-known/oauth-authorization-server')).toBe(true)
    expect(isIgnored('/.well-known/oauth-protected-resource/mcp/v2')).toBe(true)
    expect(isIgnored('/.well-known/security.txt')).toBe(false)
    expect(isIgnored('/.WELL-KNOWN/oauth-x')).toBe(false)
    expect(createIgnoreCheck([/^\/a$/i], refuse)('/A')).toBe(true)
  })

  it.each([/\/api/g, /\/api/y, /\/api/gy])('%s gives the same answer every time', (pattern) => {
    pattern.lastIndex = 3
    const isIgnored = createIgnoreCheck([pattern], refuse)
    expect([1, 2, 3, 4].map(() => isIgnored('/api/x'))).toEqual([true, true, true, true])
    expect(isIgnored('/x/api')).toBe(!pattern.sticky)
    expect(pattern.lastIndex).toBe(3)
  })

  it('may come from another realm', () => {
    const pattern: unknown = runInNewContext('/^.api/')
    expect(pattern).not.toBeInstanceOf(RegExp)
    expect(createIgnoreCheck([pattern], refuse)('/api')).toBe(true)
  })
})

describe('the option', () => {
  it.each([undefined, null, []])('ignores nothing with %j', (option) => {
    expect(createIgnoreCheck(option, refuse)('/api')).toBe(false)
  })

  it('takes a single value', () => {
    expect(createIgnoreCheck('/api', refuse)('/api/x')).toBe(true)
    expect(createIgnoreCheck(/x$/, refuse)('/api/x')).toBe(true)
  })

  it('reads an entry with very many slashes at once', () => {
    const before = performance.now()
    expect(createIgnoreCheck([`/a${'/'.repeat(100_000)}x`], refuse)('/a')).toBe(false)
    expect(performance.now() - before).toBeLessThan(1000)
  })

  it('survives values that cannot even be read', () => {
    const fail = (): never => {
      throw new Error('no')
    }
    const revoked = Proxy.revocable({}, {})
    revoked.revoke()
    const pretender = (fields: object) => ({ [Symbol.toStringTag]: 'RegExp', ...fields })
    const entries = [
      revoked.proxy,
      pretender({}),
      pretender({ source: '(', flags: '' }),
      Object.defineProperty({}, Symbol.toStringTag, { get: fail }),
      Object.defineProperty(/a/, 'flags', { get: fail }),
      Object.create(null) as unknown,
      Symbol('x'),
    ]
    const onBadEntry = vi.fn()
    const isIgnored = createIgnoreCheck([...entries, '/api'], onBadEntry)
    expect(onBadEntry.mock.calls).toEqual([[[1, 2, 3, 4, 5, 6, 7]]])
    expect([isIgnored('/api'), isIgnored('/a')]).toEqual([true, false])
    for (const option of [revoked.proxy, new Proxy([1], { get: fail })]) {
      expect(createIgnoreCheck(option, onBadEntry)('/api')).toBe(false)
    }
    expect(onBadEntry).toHaveBeenCalledTimes(3)
  })

  it('leaves out bad entries, warns once and keeps the others', () => {
    const warnings = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const bad = ['', '/', '//', 'api', '/api/*', '/a?b', '/a#b', '/a/:id', '/a, /b', 5, null, {}]
    const client = new Client({
      key: 'test-key',
      endpoint: 'http://127.0.0.1:9',
      ignorePaths: [...bad, '/mcp'] as string[],
    })
    expect(warnings).toHaveBeenCalledTimes(1)
    expect(warnings.mock.calls[0]?.[0]).toContain(
      '(number 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 2 more)',
    )
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    const inspect = (url: string) =>
      client.inspect({ url, method: 'GET', host: 'a.test', userAgent: 'GPTBot' })
    expect(inspect('/mcp/v2?a=/x')).toBeUndefined()
    expect(inspect(`/mcp/${'x'.repeat(2000)}`)).toBeUndefined()
    for (const url of ['/', '/api/x', '/a', '/x?next=/mcp', '/x#/mcp']) {
      expect(inspect(url)).toBeDefined()
    }
  })
  it('covers every method, visits as well as bots, and a path of any length', () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    const make = (ignorePaths: (string | RegExp)[]) =>
      new Client({ key: 'test-key', endpoint: 'http://127.0.0.1:9', ignorePaths })
    const ignoring = make(['/mcp', /\/end$/])
    const open = make([])
    const base = { method: 'GET', host: 'a.test', userAgent: 'GPTBot' }
    for (const request of [
      { ...base, url: '/mcp', method: 'POST' },
      { ...base, url: '/mcp/x?utm_source=chatgpt.com', userAgent: 'Safari' },
      { ...base, url: '/mcp', userAgent: 'Safari', referrer: 'https://chatgpt.com/' },
      { ...base, url: `/${'x'.repeat(2000)}/end` },
      { ...base, url: 'https://a.test/mcp/v2' },
    ]) {
      expect(open.inspect(request)).toBeDefined()
      expect(ignoring.inspect(request)).toBeUndefined()
    }
  })
})
