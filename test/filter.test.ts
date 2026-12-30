import { describe, expect, it } from 'vitest'
import { normalizeHost, toEvent, type RequestInfo } from '../src/filter.js'
import { BUILT_IN_RULES, parseRules } from '../src/rules.js'
import { RULES } from './mock-server.js'

const GPTBOT = 'Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)'
const BROWSER = 'Mozilla/5.0 (Macintosh) Safari/605.1.15'

const decide = (request: Partial<RequestInfo>, includeStaticAssets = false) =>
  toEvent(
    { url: '/', method: 'GET', host: 'example.com', userAgent: BROWSER, ...request },
    BUILT_IN_RULES,
    includeStaticAssets,
  )

describe('what is reported', () => {
  it('reports an agent with any method and any path', () => {
    expect(decide({ userAgent: GPTBOT })).toBeDefined()
    expect(decide({ userAgent: GPTBOT, method: 'post', url: '/api/x' })?.method).toBe('POST')
    expect(decide({ userAgent: GPTBOT, method: 'HEAD', secFetchDest: 'empty' })).toBeDefined()
    expect(decide({ userAgent: GPTBOT, url: '/robots.txt' })).toBeDefined()
  })

  it('reports the search crawlers, but not the images they load', () => {
    expect(decide({ userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)' })).toBeDefined()
    expect(decide({ userAgent: 'Mozilla/5.0 (compatible; bingbot/2.0)' })).toBeDefined()
    expect(decide({ userAgent: 'Googlebot-Image/1.0', url: '/a.png' })).toBeUndefined()
  })

  it('does not report an ordinary visit', () => {
    expect(decide({})).toBeUndefined()
    expect(decide({ referrer: 'https://www.google.com/' })).toBeUndefined()
    expect(decide({ url: '/?utm_source=newsletter' })).toBeUndefined()
    expect(decide({ userAgent: undefined })).toBeUndefined()
  })

  it.each([
    ['utm_source', { url: '/?a=b&utm_source=ChatGPT.com' }],
    ['referrer', { referrer: 'https://chatgpt.com/' }],
    ['referrer subdomain', { referrer: 'https://www.perplexity.ai/search?q=secret' }],
    ['app browser', { userAgent: 'Mozilla/5.0 GoogleWv/1.0 (WKWebView) GeminiiOS/1.2' }],
  ])('reports a visit by %s only for a GET of a document', (_name, visit) => {
    expect(decide(visit)).toBeDefined()
    expect(decide({ ...visit, secFetchDest: 'document', accept: '*/*' })).toBeDefined()
    expect(decide({ ...visit, accept: 'text/html,*/*;q=0.8' })).toBeDefined()
    expect(decide({ ...visit, method: 'POST' })).toBeUndefined()
    expect(decide({ ...visit, method: 'HEAD' })).toBeUndefined()
    expect(decide({ ...visit, secFetchDest: 'empty', accept: 'text/html' })).toBeUndefined()
    expect(decide({ ...visit, accept: '*/*' })).toBeUndefined()
  })

  it('compares whole hosts, not parts of them', () => {
    expect(decide({ referrer: 'https://notchatgpt.com/' })).toBeUndefined()
    expect(decide({ referrer: 'https://chatgpt.com.evil.test/' })).toBeUndefined()
    expect(decide({ referrer: 'https://evil.test/chatgpt.com' })).toBeUndefined()
    expect(decide({ referrer: 'not a url' })).toBeUndefined()
  })

  it('leaves out static files unless asked', () => {
    for (const url of ['/a.js?v=1', '/a/b.CSS', '/x.png', '/f.woff2', '/_next/image?url=a']) {
      expect(decide({ userAgent: GPTBOT, url })).toBeUndefined()
      expect(decide({ userAgent: GPTBOT, url }, true)).toBeDefined()
    }
    for (const url of ['/a.json', '/sitemap.xml', '/a.pdf', '/node.js/guide', '/llms.txt']) {
      expect(decide({ userAgent: GPTBOT, url })).toBeDefined()
    }
  })

  it('needs a usable host', () => {
    expect(decide({ userAgent: GPTBOT, host: '' })).toBeUndefined()
    expect(decide({ userAgent: GPTBOT, host: 'a'.repeat(254) })).toBeUndefined()
    const referrer = `https://${'a'.repeat(300)}.test/`
    expect(decide({ userAgent: GPTBOT, referrer })).not.toHaveProperty('referrerHost')
  })

  it.each([
    ['a=1&utm_source=x+y%20z&b', 'x y z'],
    ['utm_source=first&utm_source=second', 'first'],
    ['my_utm_source=x', undefined],
    ['utm_source=', undefined],
    ['utm_source', undefined],
    ['utm_source=%E0%A4%A', '\uFFFD%A'],
  ])('reads utm_source from ?%s', (query, expected) => {
    expect(decide({ userAgent: GPTBOT, url: `/?${query}` })?.utmSource).toBe(expected)
  })
})

describe('what an event contains', () => {
  it('has the agreed fields and nothing else', () => {
    const event = decide({
      userAgent: GPTBOT,
      host: 'WWW.Example.com:8080',
      url: '/pricing?email=a@b.c&utm_source=x&utm_medium=cpc#part',
      referrer: 'https://User:pw@Some.Site:99/private?token=1',
      accept: 'text/html',
      secFetchDest: 'document',
    })
    expect(event).toEqual({
      ts: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/) as string,
      host: 'www.example.com',
      path: '/pricing',
      method: 'GET',
      userAgent: GPTBOT,
      referrerHost: 'some.site',
      utmSource: 'x',
      utmMedium: 'cpc',
    })
  })

  it('cuts long values', () => {
    const event = decide({
      userAgent: `GPTBot ${'u'.repeat(600)}`,
      url: `/${'p'.repeat(2000)}?utm_source=${'s'.repeat(99)}${encodeURIComponent('😀')}&utm_medium=${'m'.repeat(200)}`,
    })
    expect(event?.userAgent).toHaveLength(512)
    expect(event?.path).toHaveLength(1024)
    expect(event?.utmMedium).toHaveLength(100)
    expect(event?.utmSource).toBe(`${'s'.repeat(99)}\uFFFD`)
  })

  it.each([
    ['https://example.com/a?b', '/a'],
    ['https://example.com', '/'],
    ['http://example.com?x=1', '/'],
    ['http://user:pw@example.com/a', '/a'],
    ['//double/slash?x', '//double/slash'],
    ['/a?next=/b?c#d', '/a'],
    ['/a#b?c', '/a'],
    ['*', '*'],
  ])('reads the path of %s', (url, path) => {
    expect(decide({ userAgent: GPTBOT, url })?.path).toBe(path)
  })

  it.each([
    ['Example.COM:443', 'example.com'],
    ['example.com.', 'example.com'],
    ['[::1]:3000', '[::1]'],
    ['[::1]', '[::1]'],
  ])('reads the host %s', (host, expected) => {
    expect(normalizeHost(host)).toBe(expected)
  })
})

describe('rules', () => {
  it('accepts an answer of the endpoint', () => {
    expect(parseRules(RULES)?.rules.agentUserAgentTokens).toEqual(['gptbot'])
    expect(parseRules({ ...RULES, ttlSeconds: 'x' })?.ttlSeconds).toBe(3600)
  })

  it('drops blank entries, which would match every request', () => {
    const parsed = parseRules({ ...RULES, agentUserAgentTokens: ['', '  ', 5, null, ' GPTBot '] })
    expect(parsed?.rules.agentUserAgentTokens).toEqual(['gptbot'])
  })

  it.each([null, 'x', [], {}, { ...RULES, utmSources: 'chatgpt.com' }])(
    'refuses %j',
    (body: unknown) => {
      expect(parseRules(body)).toBeUndefined()
    },
  )

  it('ships a clean built-in copy', () => {
    for (const list of Object.values(BUILT_IN_RULES) as string[][]) {
      expect(new Set(list).size).toBe(list.length)
      for (const entry of list) expect(entry).toMatch(/^[a-z\d][a-z\d._-]{2,}$/)
    }
  })
})
