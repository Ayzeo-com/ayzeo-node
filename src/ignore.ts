/** Tells whether the path of a request is one the host app wants to leave out. */
export type IgnoreCheck = (path: string) => boolean

/**
 * Turns the `ignorePaths` option into one check. An entry that cannot work is left out and reported
 * through `onBadEntry`, so a mistake there never stops the host app.
 */
export function createIgnoreCheck(
  option: unknown,
  onBadEntry: (positions: number[]) => void,
): IgnoreCheck {
  if (option === undefined || option === null) return () => false
  const entries = toList(option)
  const prefixes: string[] = []
  const patterns: RegExp[] = []
  const bad: number[] = []
  entries.forEach((entry, index) => {
    try {
      if (typeof entry === 'string') prefixes.push(toPrefix(entry))
      else patterns.push(copyPattern(entry))
    } catch {
      bad.push(index + 1)
    }
  })
  if (bad.length > 0) onBadEntry(bad)
  if (prefixes.length === 0 && patterns.length === 0) return () => false

  return (path) => {
    const lowerPath = path.toLowerCase()
    return (
      prefixes.some((prefix) => lowerPath === prefix || lowerPath.startsWith(`${prefix}/`)) ||
      patterns.some((pattern) => {
        // With the flags g and y a pattern goes on where its last match ended.
        pattern.lastIndex = 0
        return pattern.test(path)
      })
    )
  }
}

function toList(option: unknown): unknown[] {
  try {
    // One value without a list around it is clear enough.
    return Array.isArray(option) ? Array.from(option as unknown[]) : [option]
  } catch {
    return [undefined]
  }
}

/**
 * `/api/` means the same as `/api`. Throws for `/`, which would leave out the whole site, and for
 * what never matches because it is meant as something else: `/api/*`, `/api/:id`, `/api,/mcp`.
 */
function toPrefix(entry: string): string {
  const trimmed = entry.trim()
  let end = trimmed.length
  while (trimmed[end - 1] === '/') end -= 1
  const path = trimmed.slice(0, end)
  if (!path.startsWith('/') || /[*?#]|\/:|,\s*\//.test(path)) throw new TypeError('Not a path')
  // A request carries these characters encoded, and `ü` and `Ü` differ there.
  return path.replace(/[^\x21-\x7e]+/g, encodeURIComponent).toLowerCase()
}

/** A copy, because a test changes the state of a pattern. Throws for anything else. */
function copyPattern(entry: unknown): RegExp {
  // Not `instanceof`: a test runner or the Next.js runtime can hand over a pattern of another realm.
  if (Object.prototype.toString.call(entry) !== '[object RegExp]') throw new TypeError('No pattern')
  const { source, flags } = entry as RegExp
  if (typeof source !== 'string' || typeof flags !== 'string') throw new TypeError('No pattern')
  return new RegExp(source, flags)
}
