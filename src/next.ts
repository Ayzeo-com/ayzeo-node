import { controls } from './adapter.js'
import { Client, type AyzeoControls, type AyzeoOptions } from './client.js'

export type { AyzeoControls, AyzeoOptions } from './client.js'

/** The parts of `NextRequest` the package reads. */
export interface FetchRequest {
  readonly url: string
  readonly method: string
  readonly headers: { get(name: string): string | null }
}

/** The part of `NextFetchEvent` the package uses. */
export interface FetchEventLike {
  waitUntil(promise: Promise<unknown>): void
}

export interface AyzeoNext extends AyzeoControls {
  /** Call it in the `proxy` function (`middleware` before Next.js 16) and pass both arguments on. */
  (request: FetchRequest, event: FetchEventLike): void
}

/**
 * For the proxy file of a Next.js app. That code runs before the page is rendered, so the status
 * of the response is not known and is sent as 0.
 */
export function ayzeoNext(options: AyzeoOptions): AyzeoNext {
  const client = new Client(options)
  return Object.assign((request: FetchRequest, event: FetchEventLike) => {
    try {
      const { headers } = request
      const work = client.captureAndSend({
        url: request.url,
        method: request.method,
        // On an own server the host in `request.url` is the address Next.js listens on.
        host: headers.get('x-forwarded-host')?.split(',')[0]?.trim() || (headers.get('host') ?? ''),
        userAgent: headers.get('user-agent') ?? undefined,
        referrer: headers.get('referer') ?? undefined,
        secFetchDest: headers.get('sec-fetch-dest') ?? undefined,
        accept: headers.get('accept') ?? undefined,
      })
      // A hosting platform may stop the process once the response is sent, so nothing can wait
      // for a timer. Under load the events that arrive during a send still go out as one batch.
      if (work) event.waitUntil(work)
    } catch {
      // The page matters more than the report.
    }
  }, controls(client))
}
