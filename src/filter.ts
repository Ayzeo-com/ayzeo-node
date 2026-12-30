import type { IgnoreCheck } from './ignore.js'
import type { Rules } from './rules.js'

/** The parts of a request the package looks at. Values are taken as the framework gives them. */
export interface RequestInfo {
  /** Path with query string, as in `req.url`, or a full URL. */
  url: string
  method: string
  /** Host the visitor asked for, with or without a port. */
  host: string
  userAgent?: string | undefined
  /** The `Referer` header. Only its host is ever sent. */
  referrer?: string | undefined
  /** The `Sec-Fetch-Dest` header, used to tell a page from a file or a script call. */
  secFetchDest?: string | undefined
  /** The `Accept` header, used when `Sec-Fetch-Dest` is missing. */
  accept?: string | undefined
}

/** One request as it is sent to Ayzeo, before the status is known. */
export interface TrafficEvent {
  ts: string
  host: string
  path: string
  method: string
  userAgent: string
  referrerHost?: string
  utmSource?: string
  utmMedium?: string
}

const MAX_PATH = 1024
const MAX_USER_AGENT = 512
const MAX_UTM = 100
/** The longest name DNS allows. */
const MAX_HOST = 253

const STATIC_FILE =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|jfif|gif|svg|webp|avif|ico|bmp|tiff?|apng|heic|woff2?|ttf|otf|eot)$/i
/** Next.js serves its build files and resized images here; the image path has no file extension. */
const NEXT_ASSET = /\/_next\/(?:static\/|image\/?$)/

/** Returns the event to report, or undefined when the request must not leave this server. */
export function toEvent(
  request: RequestInfo,
  rules: Rules,
  includeStaticAssets: boolean,
  isIgnored: IgnoreCheck = () => false,
): TrafficEvent | undefined {
  const { path, query } = splitUrl(request.url)
  if (isIgnored(path)) return undefined
  if (!includeStaticAssets && (STATIC_FILE.test(path) || NEXT_ASSET.test(path))) return undefined

  const userAgent = request.userAgent ?? ''
  const utm = readUtm(query)
  const referrerHost = hostOfReferrer(request.referrer)
  const lowerUserAgent = userAgent.toLowerCase()
  const isAgent = containsAny(lowerUserAgent, rules.agentUserAgentTokens)
  if (!isAgent) {
    const isVisit =
      request.method.toUpperCase() === 'GET' &&
      isDocument(request) &&
      (containsAny(lowerUserAgent, rules.visitUserAgentTokens) ||
        (utm.source !== undefined && rules.utmSources.includes(utm.source.toLowerCase())) ||
        (referrerHost !== undefined && isHostListed(referrerHost, rules.referrerHosts)))
    if (!isVisit) return undefined
  }

  const host = normalizeHost(request.host)
  if (host === '' || host.length > MAX_HOST) return undefined

  const event: TrafficEvent = {
    ts: new Date().toISOString(),
    host,
    path: path.slice(0, MAX_PATH),
    method: request.method.toUpperCase(),
    userAgent: userAgent.slice(0, MAX_USER_AGENT),
  }
  if (referrerHost !== undefined) event.referrerHost = referrerHost
  if (utm.source !== undefined) event.utmSource = cutUtm(utm.source)
  if (utm.medium !== undefined) event.utmMedium = cutUtm(utm.medium)
  return event
}

/** Lowercase, without port, without the dot a fully qualified name may end with. */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d*$/, '').replace(/\.$/, '')
}

function splitUrl(url: string): { path: string; query: string } {
  let target = url
  if (!target.startsWith('/')) {
    // A full URL, either from a fetch style request or from a proxy that sends the absolute form.
    const authority = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i.exec(target)
    if (authority) target = target.slice(authority[0].length)
  }
  const hash = target.indexOf('#')
  if (hash !== -1) target = target.slice(0, hash)
  const mark = target.indexOf('?')
  const path = mark === -1 ? target : target.slice(0, mark)
  return { path: path === '' ? '/' : path, query: mark === -1 ? '' : target.slice(mark + 1) }
}

function readUtm(query: string): { source?: string; medium?: string } {
  const source = readParameter(query, 'utm_source')
  const medium = readParameter(query, 'utm_medium')
  return { ...(source ? { source } : {}), ...(medium ? { medium } : {}) }
}

/** Reads one value only: taking a long query string apart would cost time on every request. */
function readParameter(query: string, name: string): string | undefined {
  const start = `&${query}`.indexOf(`&${name}=`)
  if (start === -1) return undefined
  const end = query.indexOf('&', start)
  const pair = query.slice(start, end === -1 ? undefined : end)
  return new URLSearchParams(pair).get(name)?.trim()
}

/** A cut can split a character in two, and half a character is not valid text for the receiver. */
function cutUtm(value: string): string {
  return value.slice(0, MAX_UTM).toWellFormed()
}

function hostOfReferrer(referrer: string | undefined): string | undefined {
  if (!referrer) return undefined
  try {
    const host = normalizeHost(new URL(referrer).hostname)
    return host === '' || host.length > MAX_HOST ? undefined : host
  } catch {
    return undefined
  }
}

function isDocument(request: RequestInfo): boolean {
  if (request.secFetchDest) return request.secFetchDest.toLowerCase() === 'document'
  return !request.accept || request.accept.toLowerCase().includes('text/html')
}

function containsAny(text: string, tokens: readonly string[]): boolean {
  return tokens.some((token) => text.includes(token))
}

function isHostListed(host: string, list: readonly string[]): boolean {
  return list.some((entry) => host === entry || host.endsWith(`.${entry}`))
}
