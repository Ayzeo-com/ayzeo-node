# @ayzeo/node

Reports two kinds of requests on your Node.js site to [Ayzeo](https://ayzeo.com):

- **Bots**: AI crawlers such as GPTBot, the search crawlers Googlebot and bingbot, and assistants that open a page for a user, such as ChatGPT-User.
- **Visits from AI assistants**: a person who clicked a link in ChatGPT, Perplexity, Gemini and others.

Your server decides which requests match. All others never leave it.

- Works with Express, Connect, Next.js and plain `node:http`
- CommonJS and ES modules, with types
- No dependencies
- Node.js 22 or newer. Older versions no longer get security updates from the Node.js project, and the package is not tested on them.

> This package is in testing and not on npm yet. You need an ingest key for your Ayzeo project.

## Install

Until the package is on npm, install the archive you received:

```sh
npm install ./ayzeo-node-0.1.1.tgz
```

## Express

```js
const express = require('express')
const { ayzeoExpress } = require('@ayzeo/node/express')

const app = express()
const ayzeo = ayzeoExpress({ key: process.env.AYZEO_INGEST_KEY })

// Before static files and routes, so it sees every request.
app.use(ayzeo)

const server = app.listen(3000)
```

Behind a proxy or load balancer, set Express' own [`trust proxy`](https://expressjs.com/en/guide/behind-proxies.html) option. The package reads the host the way Express does.

Connect works the same way. It has no `trust proxy` option, so pass `trustProxy: true` when a proxy in front of your app sets `X-Forwarded-Host`.

## Next.js

Next.js 16 and newer, in `proxy.ts` next to your `app` or `pages` folder:

```ts
import type { NextFetchEvent, NextRequest } from 'next/server'
import { ayzeoNext } from '@ayzeo/node/next'

const ayzeo = ayzeoNext({ key: process.env.AYZEO_INGEST_KEY })

export function proxy(request: NextRequest, event: NextFetchEvent) {
  ayzeo(request, event)
}

export const config = {
  // The first entry is the home page, which the second one misses with a basePath or i18n.
  matcher: ['/', '/((?!_next/static|_next/image).*)'],
}
```

Before Next.js 16 the file is `middleware.ts` and the function is `middleware`. If you already have such a file, add the `ayzeo(request, event)` line at the top of your function.

This code runs before the page is rendered. The response status is not known there and is reported as `0`. Events are sent right away, and the host is read from `X-Forwarded-Host` when that header is present.

## Plain Node.js

```js
import { createServer } from 'node:http'
import { ayzeoHttp } from '@ayzeo/node/http'

const ayzeo = ayzeoHttp({ key: process.env.AYZEO_INGEST_KEY })

const server = createServer((request, response) => {
  ayzeo(request, response)
  response.end('Hello')
})
server.listen(3000)
```

`trustProxy: true` works here as described for Connect.

## Other frameworks

```js
import { createClient } from '@ayzeo/node'

const ayzeo = createClient({ key: process.env.AYZEO_INGEST_KEY })

// After the response is sent:
ayzeo.capture(
  {
    url: '/pricing?utm_source=chatgpt.com',
    method: 'GET',
    host: 'www.example.com',
    userAgent: request.headers['user-agent'],
    referrer: request.headers['referer'],
    secFetchDest: request.headers['sec-fetch-dest'],
    accept: request.headers['accept'],
  },
  200,
)
```

## Shutdown

Events wait up to 10 seconds so they can be sent together. If your app handles `SIGTERM` or calls `process.exit()`, send the rest first:

```js
process.on('SIGTERM', async () => {
  // Let open requests finish, but do not wait for a stream that never ends.
  await Promise.race([
    new Promise((resolve) => server.close(resolve)),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ])
  await ayzeo.shutdown()
  process.exit(0)
})
```

`shutdown()` takes 3 seconds at most. Pass another limit in milliseconds if you like: `shutdown(1000)`. It never rejects.

The package installs no signal handlers. Without the call above, events that are still waiting when a signal ends the process are lost. When a process ends on its own because there is nothing left to do, they are sent.

## Options

| Option                | Default             | Meaning                                                                                                                                     |
| --------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`                 | required            | The ingest key of your Ayzeo project. Keep it out of your code.                                                                             |
| `enabled`             | `true`              | `false` switches the package off.                                                                                                           |
| `endpoint`            | `https://ayzeo.com` | Where to send to, for example a test server. Without a path.                                                                                |
| `includeStaticAssets` | `false`             | Also report requests for script, style, image and font files, told by the file extension. A page at `/guides/node.js` counts as a file too. |
| `ignorePaths`         | none                | Paths that are never reported, see [below](#apis-and-other-machine-endpoints).                                                              |
| `trustProxy`          | `false`             | Connect and plain Node.js only: read the host from `X-Forwarded-Host`.                                                                      |
| `debug`               | none                | `(message, details) => ...`, called with what the package does.                                                                             |

To see what happens during setup:

```js
ayzeoExpress({ key: process.env.AYZEO_INGEST_KEY, debug: console.log })
```

Then send a request that looks like an AI agent, and wait up to 10 seconds for `Batch sent`:

```sh
curl -A "GPTBot/1.0" http://localhost:3000/
```

`accepted` is the number of events Ayzeo counted. An event is only counted when its host belongs to your project, so requests to `localhost` show up as `dropped`.

## APIs and other machine endpoints

If your site answers an API or an MCP server on the same host, assistants call those addresses too. Such a call looks like an assistant that opened a page for a user, so it is counted as one. Leave these paths out:

```js
ayzeoExpress({
  key: process.env.AYZEO_INGEST_KEY,
  ignorePaths: ['/api', '/mcp', /^\/\.well-known\/oauth-/],
})
```

- A string covers the path and everything below it, in upper and lower case. `/api` covers `/api/users`, but not `/api-docs`.
- A regular expression is tested against the path without the query string, on every request. Start it with `^` and use `.*` or `.+` at most once: a pattern such as `/\/.+\/.+\/edit$/` can take seconds on a very long path and block your site.
- Always write the full path, also when you mount the middleware below a prefix. In Next.js that includes the `basePath`, and the locale for every language except the default one: `/docs/api`, `/de/private`.
- An entry that cannot work, such as `/`, `api`, `/api/*` or `/api/:id`, is left out with a warning.

Requests to these paths are never sent, whoever makes them.

## What is sent

For each reported request:

| Field                    | Example                                |
| ------------------------ | -------------------------------------- |
| `ts`                     | `2026-12-29T10:15:30.123Z`             |
| `host`                   | `www.example.com`                      |
| `path`                   | `/pricing`, without the query string   |
| `method`                 | `GET`                                  |
| `status`                 | `200`, or `0` when it is not known     |
| `userAgent`              | the `User-Agent` header                |
| `referrerHost`           | `chatgpt.com`, only the host           |
| `utmSource`, `utmMedium` | these two values from the query string |

Long values are cut: the path at 1,024 characters, `userAgent` at 512, the utm values at 100. Each batch also names this package and its version.

Never sent: IP addresses, cookies, the rest of the query string, request or response bodies, other headers.

If your site puts something private into a path, such as a reset token, and an AI agent opens that address, the path is part of the report. Use `ignorePaths` to leave such addresses out.

## What it does to your app

- It decides with a few text comparisons per request and sends in the background.
- At most 5,000 events wait in memory. When Ayzeo cannot be reached, a batch is tried twice and then dropped.
- It does not throw into your app, and its timers do not keep the process alive. A request to Ayzeo that is under way can delay the end of a process by up to 30 seconds when your network blocks it. `process.exit()` after `shutdown()` avoids that, and so does `enabled: false` in tests.
- The list of bots and assistants comes with the package. It is refreshed from Ayzeo about once an hour, and the package works without that.
- It prints nothing, except a Node.js warning when the key or the endpoint is missing, not valid or rejected, or when `ignorePaths` has an entry that cannot work. In a Next.js `middleware.ts` there is no such warning, so use `debug` during setup.

A page that a CDN or another cache answers never reaches your server, so the package cannot see that request.

## Licence

[MIT](LICENSE), Copyright (c) 2026 Fyrma Inc.

Ayzeo is a registered trademark of Fyrma Inc. The licence covers the code, not the name.
