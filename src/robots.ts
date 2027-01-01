import robotsModule from 'robots-parser'

interface Robot {
  isAllowed(url: string, ua?: string): boolean | undefined
  getCrawlDelay(ua?: string): number | undefined
  getSitemaps(): string[]
}

// A CommonJS function export: Node hands it over as the default import, the types disagree.
const robotsParser = robotsModule as unknown as (url: string, contents: string) => Robot

export const ROBOTS_TOKEN = 'trawl'

export interface RobotsRules {
  isAllowed(url: string): boolean
  crawlDelaySeconds: number | null
  sitemaps: string[]
  /** No answer came at all, so what these rules forbid is not the site's own refusal. */
  unreachable?: boolean
}

/**
 * RFC 9309: a missing file (4xx) allows everything; an unreachable one (5xx, network
 * failure) disallows everything, because the site may be refusing crawlers right now.
 */
export function robotsFrom(origin: string, status: number | null, body: string): RobotsRules {
  // A browser reports a failed load as status 0; that is unreachable, not empty.
  const code = status !== null && status > 0 ? status : null
  if (code !== null && code >= 400 && code < 500 && code !== 429) {
    return { isAllowed: () => true, crawlDelaySeconds: null, sitemaps: [] }
  }
  if (code === null || code >= 400) {
    return { isAllowed: () => false, crawlDelaySeconds: null, sitemaps: [] }
  }
  const robot = robotsParser(`${origin}/robots.txt`, body)
  return {
    // The parser answers undefined for URLs on other hosts; those are not this file's to judge.
    isAllowed: (url) => robot.isAllowed(url, ROBOTS_TOKEN) !== false,
    crawlDelaySeconds: robot.getCrawlDelay(ROBOTS_TOKEN) ?? null,
    sitemaps: robot.getSitemaps(),
  }
}
