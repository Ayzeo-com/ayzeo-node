import type { AyzeoControls, AyzeoOptions, Client } from './client.js'

export interface AyzeoHttpOptions extends AyzeoOptions {
  /**
   * Read the host from `X-Forwarded-Host`. Switch it on only when a proxy in front of the app sets
   * that header. Express apps do not need it: there the `trust proxy` setting of the app decides.
   */
  trustProxy?: boolean | undefined
}

/** The parts of `http.IncomingMessage` the package reads, plus what Express and Connect add. */
export interface IncomingRequest {
  url?: string | undefined
  originalUrl?: string | undefined
  method?: string | undefined
  hostname?: string | undefined
  headers: Record<string, string | string[] | undefined>
}

/** The parts of `http.ServerResponse` the package reads. */
export interface OutgoingResponse {
  statusCode: number
  headersSent: boolean
  once(event: 'finish' | 'close', listener: () => void): unknown
}

export function trustsProxy(options: AyzeoHttpOptions | undefined): boolean {
  return options?.trustProxy === true
}

export function controls(client: Client): AyzeoControls {
  return {
    flush: () => client.flush(),
    shutdown: (timeoutMs) => client.shutdown(timeoutMs),
  }
}

/** Decides now, because a later handler may change the request, and reports when the response is done. */
export function observe(
  client: Client,
  request: IncomingRequest,
  response: OutgoingResponse,
  trustProxy: boolean,
): void {
  try {
    const { headers } = request
    const event = client.inspect({
      // Routers shorten `url` to the part below their mount point and keep the full one here.
      url: request.originalUrl ?? request.url ?? '/',
      method: request.method ?? 'GET',
      host: hostOf(request, trustProxy),
      userAgent: first(headers['user-agent']),
      referrer: first(headers['referer']),
      secFetchDest: first(headers['sec-fetch-dest']),
      accept: first(headers['accept']),
    })
    if (!event) return

    let done = false
    const report = (): void => {
      if (done) return
      done = true
      try {
        // Without headers the visitor left before there was a status.
        client.record(event, response.headersSent ? response.statusCode : 0)
      } catch {
        // Same as below.
      }
    }
    response.once('finish', report)
    response.once('close', report)
  } catch {
    // Whatever is unusual about this request, the host app handles it as if we were not here.
  }
}

function hostOf(request: IncomingRequest, trustProxy: boolean): string {
  // Express has already applied its `trust proxy` setting here.
  if (typeof request.hostname === 'string' && request.hostname !== '') return request.hostname
  const { headers } = request
  const forwarded = trustProxy ? first(headers['x-forwarded-host'])?.split(',')[0]?.trim() : ''
  // HTTP/2 has no Host header.
  return forwarded || (first(headers['host']) ?? first(headers[':authority']) ?? '')
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}
