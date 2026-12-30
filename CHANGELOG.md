# Changelog

All notable changes to this package are listed here. Versions follow [semantic versioning](https://semver.org).

## 0.1.2 (not released)

- A Node.js warning, at most once a day, when sending keeps failing, when Ayzeo counts none of the events, or when events are lost because too many come in at once.
- The README explains how to check that everything works.

## 0.1.1 (not released)

- New option `ignorePaths` for paths that are never reported, such as an API or an MCP server on the same host.
- The matcher in the Next.js example of the README also covers the home page of an app with a `basePath` or `i18n`. Change it in your `proxy.ts` if you use one of them.
- The licence names Fyrma Inc as the copyright holder.

## 0.1.0 (not released)

- First version: Express, Connect, Next.js and plain Node.js.
