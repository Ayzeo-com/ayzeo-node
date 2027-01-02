import { toEvent, type RequestInfo, type TrafficEvent } from './filter.js'
import { Health, type HealthTiming } from './health.js'
import { createIgnoreCheck, type IgnoreCheck } from './ignore.js'
import { BUILT_IN_RULES, parseRules, type Rules } from './rules.js'
import { CLIENT_NAME, CLIENT_VERSION } from './version.js'

export interface AyzeoOptions {
  /** The ingest key of your Ayzeo project. Without it nothing is reported. */
  key: string | undefined
  /** Where to send to, without a path. Default: `https://ayzeo.com`. */
  endpoint?: string | undefined
  /** Set to `false` to switch the package off. Default: `true`. */
  enabled?: boolean | undefined
  /** Also report requests for script, style, image and font files. Default: `false`. */
  includeStaticAssets?: boolean | undefined
  /**
   * Paths that are never reported, such as an API on the same host. A string covers the path and
   * everything below it, without regard to case: `/api` covers `/api/users`, not `/api-docs`. A
   * regular expression is tested against the path without the query string. Default: none.
   */
  ignorePaths?: readonly (string | RegExp)[] | undefined
  /** Called with what the package does, for example to pass it to your logger. Never receives the key. */
  debug?: ((message: string, details?: Record<string, unknown>) => unknown) | undefined
}

/** What every adapter offers next to its own call. */
export interface AyzeoControls {
  /** Sends what is waiting now. Never rejects. */
  flush(): Promise<void>
  /**
   * Sends what is waiting, then stops for good. Call it while your app shuts down. Resolves after
   * `timeoutMs` at the latest (default 3000) and never rejects.
   */
  shutdown(timeoutMs?: number): Promise<void>
}

export interface AyzeoClient extends AyzeoControls {
  /**
   * Looks at one request and queues it when it comes from an AI agent or an AI assistant. Call it
   * after the response is sent. Leave `status` out when you cannot know it. Returns whether the
   * request was queued. Never throws.
   */
  capture(request: RequestInfo, status?: number): boolean
}

/** Not part of the public options. Tests use it to run in milliseconds. */
export interface Timing extends HealthTiming {
  flushIntervalMs: number
  requestTimeoutMs: number
  retryPauseMs: number
  unauthorizedPauseMs: number
  rulesRetryMs: number
  maxQueue: number
}

const DEFAULT_TIMING: Timing = {
  flushIntervalMs: 10_000,
  requestTimeoutMs: 5_000,
  retryPauseMs: 1_000,
  unauthorizedPauseMs: 60 * 60_000,
  rulesRetryMs: 5 * 60_000,
  maxQueue: 5_000,
  warnAfterMs: 5 * 60_000,
  warnEveryMs: 24 * 60 * 60_000,
}

const DEFAULT_ENDPOINT = 'https://ayzeo.com'
const DEFAULT_SHUTDOWN_MS = 3_000
/** Enough waiting events to send without waiting for the interval. */
const BATCH_READY = 100
const MAX_BATCH_EVENTS = 500
/** The limit is 256 KB. The rest is room for the wrapper around the events. */
const MAX_BATCH_BYTES = 250_000
const DEFAULT_RETRY_AFTER_MS = 60_000
const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000
/** More than any answer of the two addresses needs. */
const MAX_ANSWER_BYTES = 256 * 1024
/** The longest time a Node.js timer can take. */
const MAX_TIMER_MS = 2 ** 31 - 1
const MIN_RULES_TTL_MS = 60_000
const MAX_RULES_TTL_MS = 24 * 60 * 60_000

/**
 * An event as JSON text. Text and not an object, because it gives the exact size of a batch, and
 * because a short piece cut from a long header would otherwise keep the whole header in memory.
 */
interface QueuedEvent {
  json: string
  bytes: number
}

/**
 * Events that are sent together. The id is the same on every try, so that Ayzeo can tell a repeat
 * from new events when the answer to an earlier try got lost. Other events always get another id.
 */
interface Batch {
  id: string | undefined
  events: QueuedEvent[]
}

interface Timer {
  unref?: () => void
}

interface ProcessLike {
  on?: (event: 'beforeExit', listener: () => void) => void
  removeListener?: (event: 'beforeExit', listener: () => void) => void
  emitWarning?: (message: string, type: string) => void
}

const encoder = new TextEncoder()

/** Clients with unsent events. They share one listener, however many clients an app creates. */
const unsent = new Set<Client>()

function sendBeforeExit(): void {
  for (const client of unsent) client.finishBeforeExit()
}

function trackUnsent(client: Client, hasEvents: boolean): void {
  const before = unsent.size
  if (hasEvents) unsent.add(client)
  else unsent.delete(client)
  try {
    if (before === 0 && unsent.size === 1) currentProcess()?.on?.('beforeExit', sendBeforeExit)
    if (before === 1 && unsent.size === 0) {
      currentProcess()?.removeListener?.('beforeExit', sendBeforeExit)
    }
  } catch {
    // The Edge runtime of Next.js 16 has these functions, but they throw. It has no exit either.
  }
}

export function createClient(options: AyzeoOptions): AyzeoClient {
  return new Client(options)
}

export class Client implements AyzeoClient {
  /** Private at run time as well, so that logging the client does not print it. */
  readonly #key: string = ''
  private readonly eventsUrl: string = ''
  private readonly rulesUrl: string = ''
  private readonly enabled: boolean = false
  private readonly includeStaticAssets: boolean
  private readonly isIgnored: IgnoreCheck = () => false
  private readonly debugHook: AyzeoOptions['debug']
  private readonly timing: Timing

  private rules: Rules = BUILT_IN_RULES
  private rulesRefreshAt = 0
  private refreshing: Promise<void> | undefined

  private queue: QueuedEvent[] = []
  /** Set when a batch went back to the front of the queue and has to be sent again unchanged. */
  private returned: { id: string | undefined; count: number } | undefined
  private queueFull = false
  private maxBatchEvents = MAX_BATCH_EVENTS
  private sending: Promise<void> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private pausedUntil = 0
  private keyRejected = false
  private readonly health: Health
  private closing: Promise<void> | undefined
  /** Set when the time for a last flush is over: no new attempt is started. */
  private expired = false
  private readonly requests = new Set<AbortController>()
  private wake: (() => void) | undefined

  constructor(options: AyzeoOptions, timing: Partial<Timing> = {}) {
    // A missing options object is a mistake in the host app, but no reason to stop it from starting.
    const given = (options as AyzeoOptions | undefined) ?? { key: undefined }
    this.timing = { ...DEFAULT_TIMING, ...timing }
    this.includeStaticAssets = given.includeStaticAssets === true
    this.health = new Health(this.timing, (message) => {
      this.warn(message)
    })
    this.debugHook = typeof given.debug === 'function' ? given.debug : undefined
    if (given.enabled === false) return

    const key = typeof given.key === 'string' ? given.key.trim() : ''
    if (key === '') {
      this.warn('No ingest key given, so nothing is reported.')
      return
    }
    // Checked here because fetch would repeat the whole header, key included, in its error text.
    if (!/^[\x21-\x7e]+$/.test(key)) {
      this.warn('The ingest key contains characters that are not allowed, so nothing is reported.')
      return
    }
    const urls = endpointUrls(given.endpoint ?? DEFAULT_ENDPOINT)
    if (!urls) {
      this.warn(
        'The endpoint is not a valid http or https address without a path, so nothing is reported.',
      )
      return
    }
    this.isIgnored = createIgnoreCheck(given.ignorePaths, (positions) => {
      const more = positions.length > 10 ? ` and ${positions.length - 10} more` : ''
      const listed = positions.slice(0, 10).join(', ') + more
      this.warn(
        `ignorePaths has entries that cannot be used and are left out (number ${listed}). ` +
          'An entry is a path such as "/api" or a regular expression.',
      )
    })
    this.#key = key
    this.eventsUrl = urls.events
    this.rulesUrl = urls.rules
    this.enabled = true
  }

  capture(request: RequestInfo, status = 0): boolean {
    const event = this.inspect(request)
    return event !== undefined && this.record(event, status)
  }

  /** Decides whether a request is reported. Runs for every request of the host app, so it stays cheap. */
  inspect(request: RequestInfo): TrafficEvent | undefined {
    if (!this.enabled || this.closing) return undefined
    try {
      const now = Date.now()
      if (now >= this.rulesRefreshAt && !this.refreshing) this.refreshRules()
      if (this.keyRejected && now < this.pausedUntil) return undefined
      return toEvent(request, this.rules, this.includeStaticAssets, this.isIgnored)
    } catch (error) {
      this.debug('A request could not be read', describe(error))
      return undefined
    }
  }

  /** Puts an event into the queue. */
  record(event: TrafficEvent, status: number): boolean {
    if (!this.enabled || this.closing) return false
    try {
      if (this.queue.length >= this.timing.maxQueue) {
        if (!this.queueFull) {
          this.debug('The queue is full, new events are dropped')
          this.health.overflowed()
        }
        this.queueFull = true
        this.sendSoon()
        return false
      }
      const known = Number.isInteger(status) && status >= 100 && status <= 599
      const json = JSON.stringify({ ...event, status: known ? status : 0 })
      this.queue.push({ json, bytes: encoder.encode(json).length })
      trackUnsent(this, true)
      this.sendSoon()
      return true
    } catch (error) {
      this.debug('An event could not be queued', describe(error))
      return false
    }
  }

  /**
   * Like `capture`, for runtimes that stop a process between requests. Returns the work this one
   * request has started, or undefined, so that a request is never kept waiting for the others.
   */
  captureAndSend(request: RequestInfo): Promise<unknown> | undefined {
    const before = this.refreshing
    const queued = this.capture(request)
    const refresh = this.refreshing === before ? undefined : this.refreshing
    if (!queued) return refresh
    return Promise.all([refresh, this.flush()])
  }

  async flush(): Promise<void> {
    // A running send may have started before the newest event was queued.
    await this.sending
    await this.drain()
  }

  shutdown(timeoutMs?: number): Promise<void> {
    // Anything that is no number means the default: a signal handler passes the name of the signal.
    const given: unknown = timeoutMs
    const limit = typeof given === 'number' && !Number.isNaN(given) ? given : DEFAULT_SHUTDOWN_MS
    this.closing ??= this.finish(Math.min(Math.max(limit, 0), MAX_TIMER_MS)).then(() => {
      this.debug('Stopped')
    })
    return this.closing
  }

  finishBeforeExit(): void {
    if (!this.closing) void this.finish(DEFAULT_SHUTDOWN_MS)
  }

  /** Flushes with a hard end. Afterwards the queue is empty and no request is open. */
  private async finish(timeoutMs: number): Promise<void> {
    let deadline: ReturnType<typeof setTimeout> | undefined
    // On purpose the only timer that keeps the process alive: it ends the wait.
    const timeUp = new Promise<void>((resolve) => {
      deadline = setTimeout(resolve, timeoutMs)
    })
    await Promise.race([this.flush(), timeUp])
    clearTimeout(deadline)
    this.expired = true
    for (const request of this.requests) request.abort()
    this.wake?.()
    await this.sending
    this.dropQueue('Not sent in time')
    trackUnsent(this, false)
    this.stopTimer()
    this.expired = false
  }

  private sendSoon(): void {
    if (this.queue.length >= BATCH_READY && Date.now() >= this.pausedUntil) void this.drain()
    else this.schedule()
  }

  private schedule(): void {
    if (this.timer !== undefined || this.sending || this.closing) return
    const wait = Math.max(this.timing.flushIntervalMs, this.pausedUntil - Date.now())
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.drain()
    }, wait)
    unref(this.timer)
  }

  private stopTimer(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  /** Sends what is in the queue now, one batch after the other. There is never more than one sender. */
  private drain(): Promise<void> {
    if (this.sending) return this.sending
    if (this.queue.length === 0) return Promise.resolve()
    if (Date.now() < this.pausedUntil) {
      // Also reached from the timer, which can fire a moment before the pause is over.
      this.schedule()
      return Promise.resolve()
    }
    this.stopTimer()
    this.sending = this.sendQueue()
      .catch((error: unknown) => {
        this.debug('Sending failed', describe(error))
      })
      .then(() => {
        this.sending = undefined
        if (this.queue.length > 0) this.schedule()
        else trackUnsent(this, false)
      })
    return this.sending
  }

  private async sendQueue(): Promise<void> {
    // Events that arrive meanwhile wait for the next round, so they are sent in batches as well.
    let remaining = this.queue.length
    while (remaining > 0 && !this.expired) {
      const batch = this.takeBatch(remaining)
      remaining -= batch.events.length
      const answer = await this.sendBatch(batch)
      const details = { events: batch.events.length, status: answer?.status }

      if (!answer || answer.status >= 500) {
        this.debug('Ayzeo could not be reached, the batch is dropped', details)
        // A send that was cut off by the end of the app says nothing about Ayzeo.
        if (!this.isExpired()) this.health.failed(this.eventsUrl, answer?.status)
        return
      }
      // Every other answer means that the key was accepted.
      if (answer.status !== 401) this.keyRejected = false
      // Any other success comes from something that is not Ayzeo, such as a page for every address.
      if (answer.status === 202) {
        this.maxBatchEvents = Math.min(this.maxBatchEvents * 2, MAX_BATCH_EVENTS)
        this.debug('Batch sent', { ...details, ...answer.counts })
        this.health.delivered(answer.counts.accepted, answer.counts.dropped)
      } else if (answer.status === 401) {
        this.pausedUntil = Date.now() + this.timing.unauthorizedPauseMs
        this.dropQueue('The ingest key was rejected')
        this.health.keyRejected()
        this.keyRejected = true
        return
      } else if (answer.status === 413 && batch.events.length > 1) {
        this.maxBatchEvents = Math.max(1, Math.floor(batch.events.length / 2))
        this.queue.unshift(...batch.events)
        remaining += batch.events.length
        this.debug('The batch was too large, sending smaller ones', details)
      } else if (answer.status === 429) {
        this.pausedUntil = Date.now() + answer.retryAfterMs
        // Kept as it is: an earlier try may have arrived although its answer did not.
        this.queue.unshift(...batch.events)
        this.returned = { id: batch.id, count: batch.events.length }
        this.queue.length = Math.min(this.queue.length, this.timing.maxQueue)
        this.health.delayed()
        this.debug('Ayzeo asked to wait', { ...details, waitMs: answer.retryAfterMs })
        return
      } else {
        this.debug('Ayzeo refused the batch, it is dropped', details)
        this.health.failed(this.eventsUrl, answer.status)
      }
    }
  }

  private takeBatch(limit: number): Batch {
    this.queueFull = false
    const returned = this.returned
    if (returned) {
      this.returned = undefined
      return { id: returned.id, events: this.queue.splice(0, returned.count) }
    }
    const most = Math.min(limit, this.maxBatchEvents)
    let count = 0
    let bytes = 0
    for (const event of this.queue) {
      if (count >= most || (count > 0 && bytes + event.bytes + 1 > MAX_BATCH_BYTES)) break
      bytes += event.bytes + 1
      count += 1
    }
    return { id: createBatchId(), events: this.queue.splice(0, count) }
  }

  private dropQueue(reason: string): void {
    if (this.queue.length > 0) this.debug(reason, { droppedEvents: this.queue.length })
    this.queue = []
    this.returned = undefined
  }

  /** One try, and one more after a pause when Ayzeo did not answer or had an error. */
  private async sendBatch(batch: Batch): Promise<Answer | undefined> {
    const client = { name: CLIENT_NAME, version: CLIENT_VERSION }
    const head = JSON.stringify({ client, batchId: batch.id }).slice(0, -1)
    const body = `${head},"events":[${batch.events.map((event) => event.json).join(',')}]}`
    const first = await this.post(body)
    if (first && first.status < 500) return first
    if (this.expired) return first
    await this.pause(this.timing.retryPauseMs * (1 + Math.random()))
    // Read again: the pause ends early when the time for the last flush is over.
    if (this.isExpired()) return first
    return this.post(body)
  }

  private isExpired(): boolean {
    return this.expired
  }

  private async post(body: string): Promise<Answer | undefined> {
    let answer: Answer | undefined
    await this.request(
      this.eventsUrl,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.#key}`,
          'content-type': 'application/json',
          'user-agent': `${CLIENT_NAME}/${CLIENT_VERSION}`,
        },
        body,
      },
      async (response) => {
        // Kept before the body is read: once there is a status, the batch must not be sent again.
        answer = {
          status: response.status,
          retryAfterMs: retryAfterMs(response.headers.get('retry-after')),
          counts: {},
        }
        if (response.status === 202 && (this.debugHook || this.health.needsCounts)) {
          answer.counts = await readCounts(response)
        }
      },
    )
    return answer
  }

  private refreshRules(): void {
    this.rulesRefreshAt = Date.now() + this.timing.rulesRetryMs
    this.refreshing = this.request(
      this.rulesUrl,
      { headers: { 'user-agent': `${CLIENT_NAME}/${CLIENT_VERSION}` } },
      async (response) => (response.ok ? parseRules(await readJson(response)) : undefined),
    )
      .then((parsed) => {
        if (!parsed) {
          this.debug('The rules could not be refreshed, the current ones stay in use')
          return
        }
        this.rules = parsed.rules
        const ttl = Math.min(Math.max(parsed.ttlSeconds * 1000, MIN_RULES_TTL_MS), MAX_RULES_TTL_MS)
        this.rulesRefreshAt = Date.now() + ttl
        this.debug('Rules refreshed')
      })
      .finally(() => {
        this.refreshing = undefined
      })
  }

  /** A fetch with a time limit that covers the body as well. Resolves with undefined when it fails. */
  private async request<T>(
    url: string,
    init: RequestInit,
    read: (response: Response) => Promise<T>,
  ): Promise<T | undefined> {
    const controller = new AbortController()
    this.requests.add(controller)
    const timer = setTimeout(() => {
      controller.abort()
    }, this.timing.requestTimeoutMs)
    unref(timer)
    // The host app may have replaced fetch with a version that ignores the signal.
    const aborted = new Promise<undefined>((resolve) => {
      controller.signal.addEventListener('abort', () => {
        resolve(undefined)
      })
    })
    const run = async (): Promise<T> => {
      const response = await fetch(url, {
        ...init,
        // The key belongs to this address and to no other.
        redirect: 'manual',
        signal: controller.signal,
      })
      const result = await read(response)
      // An unread body would keep the connection busy. The answer counts even if this fails.
      if (!response.bodyUsed) {
        void Promise.resolve()
          .then(() => response.body?.cancel())
          .catch(ignore)
      }
      return result
    }
    try {
      return await Promise.race([run(), aborted])
    } catch (error) {
      this.debug('A request to Ayzeo failed', describe(error))
      return undefined
    } finally {
      clearTimeout(timer)
      this.requests.delete(controller)
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms)
      unref(timer)
      const wake = done
      this.wake = wake
      function done(): void {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  private debug(message: string, details?: Record<string, unknown>): void {
    if (!this.debugHook) return
    try {
      // The hook may be async.
      Promise.resolve(this.debugHook(message, details)).catch(ignore)
    } catch {
      // A broken hook is no reason to stop reporting, and even less to break the host app.
    }
  }

  /** For what the owner of the app has to know, and would miss without a debug hook. */
  private warn(message: string): void {
    this.debug(message)
    try {
      currentProcess()?.emitWarning?.(message, 'AyzeoWarning')
    } catch {
      // Same as above.
    }
  }
}

interface Counts {
  accepted?: unknown
  dropped?: unknown
}

interface Answer {
  status: number
  retryAfterMs: number
  counts: Counts
}

/** Undefined where the runtime has no random ids, such as in some test environments. */
function createBatchId(): string | undefined {
  try {
    return crypto.randomUUID()
  } catch {
    return undefined
  }
}

function ignore(): void {
  // For promises whose failure changes nothing.
}

function endpointUrls(endpoint: string): { events: string; rules: string } | undefined {
  try {
    const base = new URL(endpoint)
    if (base.protocol !== 'https:' && base.protocol !== 'http:') return undefined
    if (base.username !== '' || base.password !== '') return undefined
    // The addresses below are fixed, so a path would be lost without a word.
    if (base.pathname !== '/' || base.search !== '') return undefined
    return {
      events: new URL('/api/ingest/v1/events', base).href,
      rules: new URL('/api/ingest/v1/rules', base).href,
    }
  } catch {
    return undefined
  }
}

/** The body only tells how many events counted: the batch is sent, whatever it says. */
async function readCounts(response: Response): Promise<Counts> {
  try {
    const body = (await readJson(response)) as Record<string, unknown> | null
    return { accepted: body?.['accepted'], dropped: body?.['dropped'] }
  } catch {
    return {}
  }
}

/** Reads a body up to a limit, so that a wrong address cannot fill the memory of the host app. */
async function readJson(response: Response): Promise<unknown> {
  const reader = (response.body as ReadableStream<Uint8Array> | null)?.getReader()
  if (!reader) return undefined
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return JSON.parse(text + decoder.decode()) as unknown
    bytes += value.length
    if (bytes > MAX_ANSWER_BYTES) {
      reader.cancel().catch(ignore)
      throw new RangeError('The answer is too long')
    }
    text += decoder.decode(value, { stream: true })
  }
}

/** Reads seconds or a date. */
function retryAfterMs(header: string | null): number {
  if (header === null || header.trim() === '') return DEFAULT_RETRY_AFTER_MS
  const seconds = Number(header)
  const ms = Number.isNaN(seconds) ? Date.parse(header) - Date.now() : seconds * 1000
  if (Number.isNaN(ms)) return DEFAULT_RETRY_AFTER_MS
  return Math.min(Math.max(ms, 1000), MAX_RETRY_AFTER_MS)
}

/** Name and code only: an error text can repeat what was sent. */
function describe(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error: typeof error }
  const cause = error.cause as { code?: unknown } | undefined
  return { error: error.name, code: cause?.code }
}

function unref(timer: unknown): void {
  // Outside Node.js a timer is a number.
  ;(timer as Timer).unref?.()
}

function currentProcess(): ProcessLike | undefined {
  // Looked up at run time: bundlers for other runtimes complain about a direct use of `process`.
  return (globalThis as { process?: ProcessLike }).process
}
