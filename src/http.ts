import {
  controls,
  observe,
  trustsProxy,
  type AyzeoHttpOptions,
  type IncomingRequest,
  type OutgoingResponse,
} from './adapter.js'
import { Client, type AyzeoControls } from './client.js'

export type { AyzeoHttpOptions, IncomingRequest, OutgoingResponse } from './adapter.js'
export type { AyzeoControls, AyzeoOptions } from './client.js'

export interface AyzeoHttp extends AyzeoControls {
  /** Call it first in your request handler, or pass it to `server.on('request', ...)`. */
  (request: IncomingRequest, response: OutgoingResponse): void
}

export function ayzeoHttp(options: AyzeoHttpOptions): AyzeoHttp {
  const client = new Client(options)
  const trustProxy = trustsProxy(options)
  return Object.assign((request: IncomingRequest, response: OutgoingResponse) => {
    observe(client, request, response, trustProxy)
  }, controls(client))
}
