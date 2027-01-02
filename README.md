# @ayzeo/node

Reports two kinds of requests on your Node.js site to [Ayzeo](https://ayzeo.com):

- **Bots**: AI crawlers such as GPTBot, the search crawlers Googlebot and bingbot, and assistants that open a page for a user, such as ChatGPT-User.
- **Visits from AI assistants**: a person who clicked a link in ChatGPT, Perplexity, Gemini and others.

Your server decides which requests match. All others never leave it.

- Works with Express, Connect, Next.js and plain `node:http`
- CommonJS and ES modules, with types
- No dependencies
- Node.js 22 or newer. Older versions no longer get security updates from the Node.js project, and the package is not tested on them.

## Install

```sh
npm install @ayzeo/node
```

You also need an ingest key. In [Ayzeo](https://ayzeo.com), open your project, then Project Settings and the tab Access. Under "Server connection for AI Bot Traffic", enter a name and select Create Key. You have to be an owner or admin of the project, and a free account is enough.

The key is shown only once. Store it in an environment variable, here `AYZEO_INGEST_KEY`. It can only send reports and cannot read any data.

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

## Check that it works

During setup, print what the package does:

```js
ayzeoExpress({ key: process.env.AYZEO_INGEST_KEY, debug: console.log })
```

Then send a request that looks like an AI agent, and wait up to 10 seconds for `Batch sent`:

```sh
curl -A "GPTBot/1.0" http://localhost:3000/
```

The line shows how many events Ayzeo counted (`accepted`) and how many it did not (`dropped`). An event is only counted when its host belongs to your project, so a request to `localhost` is dropped.

In production you can pass `debug` to your logger. After you deploy, run the same command against your public address: `accepted` is now 1. Ayzeo counts this test as a request by GPTBot, and it appears under AI Bot Traffic in your project. That page shows bots only, not the visits from AI assistants.

With or without `debug`, the package prints a Node.js warning with the name `AyzeoWarning` when something needs your attention:

| When                                                               | What to check                                                                                                                                                         |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The key is missing, or the key or the endpoint is not valid        | The options you pass                                                                                                                                                  |
| Ayzeo rejected the key                                             | The key. The package pauses for an hour and then tries again.                                                                                                         |
| Sending has failed for at least 5 minutes, three batches in a row  | Whether your server can reach the endpoint, and whether the endpoint is right                                                                                         |
| Ayzeo received at least 20 events since the start and counted none | Whether the site belongs to the project of the key. Behind a proxy, whether `trust proxy` (Express) or `trustProxy` is set. Whether the clock of the server is right. |
| Events are lost because more come in than Ayzeo accepts            | How many requests your site gets from bots                                                                                                                            |
| `ignorePaths` has an entry that cannot work                        | The entry with the number in the warning                                                                                                                              |

A warning about sending is repeated once a day at most, by each process. In a Next.js `middleware.ts` there are no such warnings, so use `debug` there.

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

Long values are cut: the path at 1,024 characters, `userAgent` at 512, the utm values at 100. Each batch also names this package and its version, and carries a random id. The id belongs to the batch and not to a visitor: it stays the same when a batch is sent again, so that Ayzeo can recognise the repeat.

Never sent: IP addresses, cookies, the rest of the query string, request or response bodies, other headers.

Ayzeo counts these requests for your project and also uses the counted data in aggregated form for research on AI crawlers and AI traffic. See the [privacy policy](https://ayzeo.com/privacy).

If your site puts something private into a path, such as a reset token, and an AI agent opens that address, the path is part of the report. Use `ignorePaths` to leave such addresses out.

## What it does to your app

- It decides with a few text comparisons per request and sends in the background.
- At most 5,000 events wait in memory. When Ayzeo cannot be reached, a batch is tried twice and then dropped.
- It does not throw into your app, and its timers do not keep the process alive. A request to Ayzeo that is under way can delay the end of a process by up to 30 seconds when your network blocks it. `process.exit()` after `shutdown()` avoids that, and so does `enabled: false` in tests.
- The list of bots and assistants comes with the package. It is refreshed from Ayzeo about once an hour, and the package works without that.
- It prints nothing, except a Node.js warning when something [needs your attention](#check-that-it-works).

A page that a CDN or another cache answers never reaches your server, so the package cannot see that request.

## Licence

[MIT](LICENSE), Copyright (c) 2026 Fyrma Inc.

Ayzeo is a registered trademark of Fyrma Inc. The licence covers the code, not the name.
