# Contributing

Thanks for taking the time. For anything larger than a small fix, please open an issue first so we can agree on the direction before you put work into it.

## Getting started

You need Node.js 22.13 or newer.

```sh
npm install
npm test
```

| Command                | What it does                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------- |
| `npm test`             | Runs the tests against a small mock server. No network needed.                     |
| `npm run test:package` | Packs the package, installs it in an empty project, uses it from CommonJS and ESM. |
| `npm run lint`         | ESLint with type information                                                       |
| `npm run typecheck`    | TypeScript in strict mode                                                          |
| `npm run format`       | Formats everything with Prettier                                                   |
| `npm run build`        | Writes `dist/`                                                                     |
| `npm run check`        | Everything CI checks, in one go                                                    |

## How the code is laid out

- `src/filter.ts` decides whether a request is reported and builds the event.
- `src/ignore.ts` reads the `ignorePaths` option.
- `src/client.ts` queues, batches and sends.
- `src/health.ts` decides when a problem is worth a warning.
- `src/rules.ts` holds the built-in list and reads the one from Ayzeo.
- `src/express.ts`, `src/http.ts` and `src/next.ts` connect a framework to the client.

## What a change must keep true

1. **The app comes first.** The package runs inside somebody else's site. It must not throw, block, print, or keep the process alive.
2. **Only what is documented leaves the server.** A new field needs a change on the Ayzeo side first, and a line in the README.
3. **No runtime dependencies.** `src/` imports nothing but its own files, not even Node.js modules, because the Next.js adapter also runs outside Node.js.
4. **The key stays secret.** It must never reach the debug hook, a warning or an error text.

Bug fixes come with a test that fails without the fix. `npm run check` has to pass.

## Commits

Short, in the imperative, one topic per commit: "Keep the batch after a 429". Say why in the body when it is not obvious. Add a line to `CHANGELOG.md` when users will notice the change.

## Releasing

For maintainers:

1. Set the new version in `package.json`, `package-lock.json` and `src/version.ts`, and describe it in `CHANGELOG.md`.
2. Once that is on `main` and CI is green, push the tag: `git tag -a v1.2.3 -m "1.2.3" && git push origin v1.2.3`.
3. The Release workflow runs all checks, builds the package and stages it on npm. Its summary shows the checksums.
4. On npmjs.com, open Staged Packages. Compare the SHASUM there with the summary and with your own `npm ci && npm pack` of the tag, then approve. Only then can the version be installed.
5. Install it in an empty project, then create the release on GitHub from the tag.

Only an admin can create a version tag. On npm, the trusted publisher of the package is the repository `Ayzeo-com/ayzeo-node` with the workflow `release.yml` and the environment `npm`, and it is only allowed to run `npm stage publish`. A new trusted publisher expires unless its first release goes through within two days, approval included. If staging is refused, look there first. An expired one has to be deleted and created again.
