import {
  controls,
  observe,
  trustsProxy,
  type AyzeoHttpOptions,
  type IncomingRequest,
  type OutgoingResponse,
} from './adapter.js'
import { Client, type AyzeoControls } from './client.js'

export type { AyzeoControls, AyzeoOptions } from './client.js'
export type { AyzeoHttpOptions, IncomingRequest, OutgoingResponse } from './adapter.js'

export interface AyzeoExpress extends AyzeoControls {
  (request: IncomingRequest, response: OutgoingResponse, next: () => void): void
}

/** Middleware for Express and Connect. Mount it before everything that answers requests. */
export function ayzeoExpress(options: AyzeoHttpOptions): AyzeoExpress {
  const client = new Client(options)
  const trustProxy = trustsProxy(options)
  return Object.assign((request: IncomingRequest, response: OutgoingResponse, next: () => void) => {
    observe(client, request, response, trustProxy)
    next()
  }, controls(client))
}
