/** What is worth reporting. Every value is lowercase. */
export interface Rules {
  /** Parts of a `User-Agent` that name an AI agent. */
  readonly agentUserAgentTokens: readonly string[]
  /** Parts of a `User-Agent` that name the browser inside an AI app. */
  readonly visitUserAgentTokens: readonly string[]
  /** Hosts of AI assistants. A subdomain counts too. */
  readonly referrerHosts: readonly string[]
  /** Values of `utm_source` that AI assistants put on their links. */
  readonly utmSources: readonly string[]
}

const ASSISTANT_HOSTS = [
  'chatgpt.com',
  'chat.openai.com',
  'claude.ai',
  'perplexity.ai',
  'gemini.google.com',
  'bard.google.com',
  'deepseek.com',
  'copilot.microsoft.com',
  'copilot.com',
  'you.com',
  'phind.com',
  'kagi.com',
  'grok.com',
  'x.ai',
  'meta.ai',
  'mistral.ai',
  'poe.com',
  'pi.ai',
  'character.ai',
  'duck.ai',
  'qwen.ai',
  'doubao.com',
]

/** The copy that ships with the package. It is used until the first refresh and whenever a refresh fails. */
export const BUILT_IN_RULES: Rules = {
  agentUserAgentTokens: [
    'gptbot',
    'oai-searchbot',
    'oai-adsbot',
    'chatgpt-user',
    'claudebot',
    'claude-user',
    'claude-searchbot',
    'claude-agent',
    'claude-web',
    'anthropic-ai',
    'perplexitybot',
    'perplexity-user',
    'google-cloudvertexbot',
    'googleother',
    'google-agent',
    'google-gemininotebook',
    'google-notebooklm',
    'meta-externalagent',
    'meta-externalfetcher',
    'meta-webindexer',
    'facebookbot',
    'applebot',
    'amazonbot',
    'amzn-searchbot',
    'amzn-user',
    'mistralai-user',
    'mistralai-index',
    'mistralai-training',
    'duckassistbot',
    'youbot',
    'ccbot',
    'bytespider',
    'cohere-ai',
    'diffbot',
    'omgilibot',
    'googlebot',
    'bingbot',
  ],
  visitUserAgentTokens: ['geminiios'],
  referrerHosts: ASSISTANT_HOSTS,
  utmSources: [
    ...ASSISTANT_HOSTS,
    'chatgpt',
    'chatgpt_ads',
    'openai',
    'openai.com',
    'perplexity',
    'gemini',
  ],
}

const LIST_NAMES = [
  'agentUserAgentTokens',
  'visitUserAgentTokens',
  'referrerHosts',
  'utmSources',
] as const
const MAX_ENTRIES = 1000
const MAX_ENTRY_LENGTH = 200

/**
 * Reads an answer of the rules endpoint. Returns undefined when it is not usable, so the caller
 * keeps the rules it has. A blank entry is thrown away: as a user agent token it would match
 * every request and report traffic that must stay on this server.
 */
export function parseRules(body: unknown): { rules: Rules; ttlSeconds: number } | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const source = body as Record<string, unknown>
  const lists: Partial<Record<(typeof LIST_NAMES)[number], string[]>> = {}
  for (const name of LIST_NAMES) {
    const value = source[name]
    if (!Array.isArray(value) || value.length > MAX_ENTRIES) return undefined
    const entries: string[] = []
    for (const item of value as unknown[]) {
      const entry = typeof item === 'string' ? item.trim().toLowerCase() : ''
      if (entry.length > 0 && entry.length <= MAX_ENTRY_LENGTH) entries.push(entry)
    }
    lists[name] = entries
  }
  const ttl = source['ttlSeconds']
  return {
    rules: lists as Rules,
    ttlSeconds: typeof ttl === 'number' && Number.isFinite(ttl) ? ttl : 3600,
  }
}
