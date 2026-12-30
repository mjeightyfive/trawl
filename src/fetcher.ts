import { type AddressGuard, refusedReason } from './address.ts'
import type { DiskCache } from './cache.ts'
import { detectChallenge } from './detect.ts'
import { type FetchedResponse, httpGet, parseRetryAfter, REDIRECT_STATUSES } from './fetch-http.ts'
import { type HostQueue, type Hosts, sleep } from './hosts.ts'
import type { FetchedBytes, Renderer, RenderResult } from './renderer.ts'
import { type RobotsRules, robotsFrom } from './robots.ts'
import { normalizeUrl } from './url.ts'

/** An outcome with nothing to use: skipped (refused or interrupted), challenged, or failed. */
export type NotOk =
  | { type: 'skipped'; reason: string }
  | { type: 'challenged'; reason: string; status: number }
  | { type: 'failed'; error: string; status: number | null }

/** How a request ends: `ok` carries what it got, the others say why there is nothing. */
export type Outcome<T> = ({ type: 'ok' } & T) | NotOk

export type FetchOutcome = Outcome<{ response: FetchedResponse }>
export type RenderOutcome = Outcome<{ result: RenderResult }>

/** The reason a crawl records for an outcome with nothing to use. */
export function outcomeReason(outcome: NotOk): string {
  if (outcome.type === 'skipped') return outcome.reason
  if (outcome.type === 'challenged') return `challenged: ${outcome.reason}`
  return outcome.error
}

export interface FetcherOptions {
  hosts: Hosts
  cache: DiskCache | null
  userAgent: string | null
  timeoutMs: number
  refresh: boolean
  ignoreRobots: boolean
  /** Base for exponential backoff on 429 and 5xx. */
  backoffMs: number
  /** A `Retry-After` longer than this gives up instead of waiting. */
  maxRetryAfterMs: number
  attempts: number
  /**
   * Supplies the browser for one URL. The run chooses by the URL whether that is the Chrome
   * signed in with the profile, so every request through Chrome has to name what it opens.
   */
  renderer: (url: string) => Promise<Renderer>
  /** Keeps requests to the run's address classes; null or left out, any address is fetched. */
  addresses?: AddressGuard | null
  signal?: AbortSignal
}

function blockedOutcome(host: HostQueue): { type: 'skipped'; reason: string } {
  return { type: 'skipped', reason: `host stopped: ${host.blocked?.reason ?? 'earlier'}` }
}

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504])

/** The statuses on which `detectChallenge` reads the body. */
const CHALLENGE_STATUSES = new Set([403, 429, 503])

/** A UTF-8 character is at most four bytes, so this many hold the 20 000 it reads. */
const CHALLENGE_BYTES = 80_000

/**
 * The part of a body `detectChallenge` reads: the start of an HTML or untyped body on a 403,
 * 429 or 503, and nothing otherwise, so no other body is decoded for it.
 */
export function challengeText(status: number, contentType: string, body: Buffer): string {
  if (!CHALLENGE_STATUSES.has(status)) return ''
  if (contentType !== '' && !contentType.includes('html')) return ''
  return body.subarray(0, CHALLENGE_BYTES).toString('utf8')
}

/** What a response means: a challenge, a retry, the last retryable answer, or one to use. */
type Verdict =
  | { type: 'challenged'; reason: string }
  | { type: 'retry' }
  | { type: 'give up' }
  | { type: 'use' }

/** What a request returns once the run has been asked to stop. */
const INTERRUPTED = { type: 'skipped', reason: 'interrupted' } as const

/** Redirects followed for one request before it fails. */
const MAX_REDIRECTS = 10

interface RequestOptions {
  maxBytes: number
  accept?: string
  checkRobots: boolean
  revalidate?: boolean
  shouldAbort?: (contentType: string) => boolean
  /** Why a redirect to this URL must not be followed, or null to follow it. */
  redirect?: (url: string) => string | null
}

function message(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause
    return cause instanceof Error ? `${error.message}: ${cause.message}` : error.message
  }
  return String(error)
}

/** Error codes a retry cannot fix: the name does not resolve, or the certificate is bad. */
const PERMANENT_CODES = new Set([
  'ENOTFOUND',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
])

/**
 * Whether a thrown fetch error is not worth another attempt, judged by its `cause.code`.
 * `EAI_AGAIN` is a temporary DNS failure, so it gets one retry.
 */
export function isPermanentError(error: unknown, attempt: number): boolean {
  const cause = (error as { cause?: unknown } | null | undefined)?.cause
  const code = (cause as { code?: unknown } | null | undefined)?.code
  if (typeof code !== 'string') return false
  if (code === 'EAI_AGAIN') return attempt >= 2
  return PERMANENT_CODES.has(code) || code.startsWith('CERT_') || code.startsWith('ERR_TLS_')
}

/** A rendered page cut to `maxBytes` of UTF-8, as the HTTP tier cuts a body, with a note. */
function capped(result: RenderResult, maxBytes: number): RenderResult {
  if (Buffer.byteLength(result.html, 'utf8') <= maxBytes) return result
  return {
    ...result,
    html: Buffer.from(result.html, 'utf8').subarray(0, maxBytes).toString('utf8'),
    notes: [
      ...(result.notes ?? []),
      `Rendered HTML was over ${maxBytes} bytes; only the first ${maxBytes} were kept.`,
    ],
  }
}

/** Every request trawl makes goes through here: robots, cache, politeness, retries, challenges. */
export class Fetcher {
  private options: FetcherOptions
  private robots = new Map<string, Promise<RobotsRules>>()
  private loaded = new Map<string, RobotsRules>()

  constructor(options: FetcherOptions) {
    this.options = options
  }

  private robotsFor(url: string, viaBrowser: boolean): Promise<RobotsRules> {
    const origin = new URL(url).origin
    let rules = this.robots.get(origin)
    if (!rules) {
      rules = this.loadRobots(origin, viaBrowser)
      this.robots.set(origin, rules)
    }
    return rules
  }

  private async loadRobots(origin: string, viaBrowser: boolean): Promise<RobotsRules> {
    const host = this.options.hosts.get(new URL(origin).host)
    const robotsUrl = `${origin}/robots.txt`
    let rules: RobotsRules
    if (viaBrowser) {
      const renderer = await this.options.renderer(robotsUrl)
      const { status, text } = await host.run<{ status: number | null; text: string }>(() =>
        this.options.signal?.aborted
          ? Promise.resolve({ status: null, text: '' })
          : renderer.fetchText(robotsUrl),
      )
      rules = robotsFrom(origin, status, text)
    } else {
      const outcome = await this.request(robotsUrl, {
        maxBytes: 512 * 1024,
        accept: 'text/plain,*/*;q=0.5',
        checkRobots: false,
        revalidate: true,
      })
      if (outcome.type === 'challenged') {
        rules = robotsFrom(origin, null, '')
      } else if (outcome.type === 'ok') {
        rules = robotsFrom(origin, outcome.response.status, outcome.response.body.toString('utf8'))
      } else {
        rules = robotsFrom(origin, outcome.type === 'failed' ? outcome.status : null, '')
      }
    }
    const delayMs = (rules.crawlDelaySeconds ?? 0) * 1000
    if (delayMs > this.options.maxRetryAfterMs) {
      const limit = Math.round(this.options.maxRetryAfterMs / 1000)
      host.block(
        `Crawl-delay of ${rules.crawlDelaySeconds} s is longer than the ${limit} s limit`,
        robotsUrl,
      )
    } else if (delayMs > 0) {
      host.raiseDelay(delayMs)
    }
    if (!this.options.signal?.aborted) this.loaded.set(origin, rules)
    return rules
  }

  /**
   * Why a URL is already known to be off limits, without a request: its robots.txt is loaded
   * and says no, or its host was stopped earlier. Null when nothing is known yet.
   */
  knownRefusal(url: string): string | null {
    const host = this.options.hosts.get(new URL(url).host)
    if (host.blocked) return `host stopped: ${host.blocked.reason}`
    if (this.options.ignoreRobots) return null
    const rules = this.loaded.get(new URL(url).origin)
    return rules && !rules.isAllowed(url) ? 'disallowed by robots.txt' : null
  }

  private async allowed(url: string, viaBrowser: boolean): Promise<boolean> {
    if (this.options.ignoreRobots) return true
    return (await this.robotsFor(url, viaBrowser)).isAllowed(url)
  }

  async get(
    url: string,
    options: {
      maxBytes: number
      shouldAbort?: (contentType: string) => boolean
      redirect?: (url: string) => string | null
    },
  ): Promise<FetchOutcome> {
    return this.request(url, { ...options, checkRobots: true })
  }

  /**
   * Downloads a leaf (an image, a file) through Chrome, following redirects one hop at a
   * time as `request` does, so every hop gets its own host's robots.txt, queue, address and
   * challenge checks. The disk cache is shared with the HTTP tier.
   */
  async download(
    url: string,
    options: {
      maxBytes: number
      shouldAbort?: (contentType: string) => boolean
      redirect?: (url: string) => string | null
    },
  ): Promise<FetchOutcome> {
    let current = url
    for (let redirects = 0; ; redirects++) {
      const outcome = await this.fetchDownloadOne(current, options, redirects === 0)
      if (outcome.type !== 'ok') return outcome
      const response = outcome.response
      const location = REDIRECT_STATUSES.has(response.status)
        ? response.headers.location
        : undefined
      if (!location) {
        return { type: 'ok', response: await this.landed(url, current, response) }
      }
      if (redirects === MAX_REDIRECTS) {
        return { type: 'failed', error: `more than ${MAX_REDIRECTS} redirects`, status: null }
      }
      const next = normalizeUrl(location, current)
      if (!next) {
        return {
          type: 'failed',
          error: `redirected to a URL trawl cannot fetch: ${location}`,
          status: null,
        }
      }
      const refusal = options.redirect?.(next) ?? null
      if (refusal) return { type: 'skipped', reason: refusal }
      current = next
    }
  }

  /** One download through Chrome, with no redirect followed. Only the first hop uses the cache. */
  private async fetchDownloadOne(
    url: string,
    options: {
      maxBytes: number
      shouldAbort?: (contentType: string) => boolean
      redirect?: (url: string) => string | null
    },
    first: boolean,
  ): Promise<FetchOutcome> {
    if (this.options.signal?.aborted) return INTERRUPTED
    const host = this.options.hosts.get(new URL(url).host)
    if (host.blocked) return blockedOutcome(host)
    // Chrome resolves names itself, so the address is checked before it connects.
    const refusedAddress = await this.options.addresses?.refusal(url)
    if (refusedAddress) return { type: 'skipped', reason: refusedAddress }
    // Loading robots.txt opens the browser; a browser that cannot launch is a failed
    // download, not a thrown task, as in `render`.
    let refused: FetchOutcome | null
    try {
      refused = await this.refusal(url, true, true)
    } catch (error) {
      return { type: 'failed', error: message(error), status: null }
    }
    if (refused) return refused

    const cache = first ? this.options.cache : null
    const hit = !this.options.refresh && cache ? await cache.get('http', url) : null
    if (hit) {
      if (hit.finalUrl !== url) {
        const reason = options.redirect?.(hit.finalUrl) ?? null
        if (reason) return { type: 'skipped', reason }
        const landing = await this.refusal(hit.finalUrl, true, true)
        if (landing) return landing
      }
      const contentType = hit.headers['content-type'] ?? ''
      const aborted = options.shouldAbort?.(contentType) === true
      return {
        type: 'ok',
        response: {
          url,
          finalUrl: hit.finalUrl,
          status: hit.status,
          headers: hit.headers,
          contentType,
          body: aborted ? Buffer.alloc(0) : hit.body,
          cached: true,
          truncated: false,
          aborted,
        },
      }
    }

    let renderer: Awaited<ReturnType<FetcherOptions['renderer']>>
    try {
      renderer = await this.options.renderer(url)
    } catch (error) {
      return { type: 'failed', error: message(error), status: null }
    }
    let lastError = 'no attempt made'
    let lastStatus: number | null = null
    for (let attempt = 1; attempt <= this.options.attempts; attempt++) {
      if (this.options.signal?.aborted) return INTERRUPTED
      if (host.blocked) return blockedOutcome(host)
      let bytes: FetchedBytes
      let verdict: Verdict
      try {
        const result = await host.run(async () => {
          if (this.options.signal?.aborted) return 'interrupted' as const
          if (host.blocked) return null
          const bytes = await renderer.fetchBytes(url)
          const text = challengeText(bytes.status, bytes.headers['content-type'] ?? '', bytes.body)
          const verdict = this.judge(host, url, attempt, bytes.status, bytes.headers, text)
          return { bytes, verdict }
        })
        if (result === 'interrupted') return INTERRUPTED
        if (result === null) return blockedOutcome(host)
        ;({ bytes, verdict } = result)
      } catch (error) {
        if (this.options.signal?.aborted) return INTERRUPTED
        lastError = message(error)
        lastStatus = null
        if (attempt === this.options.attempts || isPermanentError(error, attempt)) break
        await sleep(this.backoff(attempt), this.options.signal)
        continue
      }

      if (verdict.type === 'challenged') {
        return { type: 'challenged', reason: verdict.reason, status: bytes.status }
      }
      if (verdict.type === 'use') {
        const contentType = bytes.headers['content-type'] ?? ''
        const aborted = options.shouldAbort?.(contentType) === true
        const truncated = !aborted && bytes.body.byteLength > options.maxBytes
        return {
          type: 'ok',
          response: {
            url,
            finalUrl: url,
            status: bytes.status,
            headers: bytes.headers,
            contentType,
            body: aborted
              ? Buffer.alloc(0)
              : truncated
                ? bytes.body.subarray(0, options.maxBytes)
                : bytes.body,
            cached: false,
            truncated,
            aborted,
          },
        }
      }
      lastError = `HTTP ${bytes.status}`
      lastStatus = bytes.status
      if (verdict.type === 'give up') break
    }
    return { type: 'failed', error: lastError, status: lastStatus }
  }

  /**
   * Follows redirects itself, one hop at a time, so every hop gets the checks the first URL
   * gets: its own host's robots.txt, queue and challenge state, and the caller's `redirect`.
   */
  private async request(url: string, options: RequestOptions): Promise<FetchOutcome> {
    let current = url
    for (let redirects = 0; ; redirects++) {
      const outcome = await this.fetchOne(current, options, redirects === 0)
      if (outcome.type !== 'ok') return outcome
      const response = outcome.response
      const location = REDIRECT_STATUSES.has(response.status)
        ? response.headers.location
        : undefined
      if (!location) {
        return { type: 'ok', response: await this.landed(url, current, response) }
      }
      // Status null: loadRobots reads a failed robots.txt with a 3xx status as an empty file.
      if (redirects === MAX_REDIRECTS) {
        return { type: 'failed', error: `more than ${MAX_REDIRECTS} redirects`, status: null }
      }
      const next = normalizeUrl(location, current)
      if (!next) {
        return {
          type: 'failed',
          error: `redirected to a URL trawl cannot fetch: ${location}`,
          status: null,
        }
      }
      const refusal = options.redirect?.(next) ?? null
      if (refusal) return { type: 'skipped', reason: refusal }
      current = next
    }
  }

  /** Why `url` must not be requested now: its host is stopped, or robots.txt says no. */
  private async refusal(
    url: string,
    checkRobots: boolean,
    viaBrowser = false,
  ): Promise<FetchOutcome | null> {
    const host = this.options.hosts.get(new URL(url).host)
    if (host.blocked) return blockedOutcome(host)
    if (checkRobots && !(await this.allowed(url, viaBrowser))) {
      if (this.options.signal?.aborted) return INTERRUPTED
      return { type: 'skipped', reason: 'disallowed by robots.txt' }
    }
    // A blocked host may have been flagged while this request waited for robots.txt.
    if (host.blocked) return blockedOutcome(host)
    return null
  }

  /** The response as the caller sees it, under the URL it asked for. A fresh 200 is cached. */
  private async landed(
    url: string,
    finalUrl: string,
    response: FetchedResponse,
  ): Promise<FetchedResponse> {
    if (response.cached) return response
    const landed = { ...response, url, finalUrl }
    if (this.options.cache && landed.status === 200 && !landed.truncated && !landed.aborted) {
      await this.options.cache.put('http', {
        url,
        finalUrl,
        status: landed.status,
        headers: landed.headers,
        storedAt: new Date().toISOString(),
        body: landed.body,
      })
    }
    return landed
  }

  /** One URL, with no redirect followed. Only the first hop of a request uses the cache. */
  private async fetchOne(
    url: string,
    options: RequestOptions,
    first: boolean,
  ): Promise<FetchOutcome> {
    const refresh = this.options.refresh || options.revalidate === true
    const refused = await this.refusal(url, options.checkRobots)
    if (refused) return refused
    const host = this.options.hosts.get(new URL(url).host)
    const cache = first ? this.options.cache : null
    // The cache is read once per hop, here, and httpGet is handed the entry or the miss. Under
    // --refresh nothing is read here: httpGet reads the entry for its conditional request.
    const hit = !refresh && cache ? await cache.get('http', url) : undefined

    const http = {
      userAgent: this.options.userAgent,
      timeoutMs: this.options.timeoutMs,
      maxBytes: options.maxBytes,
      accept: options.accept,
      cache,
      refresh,
      hit,
      shouldAbort: options.shouldAbort,
      dispatcher: this.options.addresses?.dispatcher,
    }

    // Cache hits cost the site nothing, so they skip the queue. A hit that was redirected is
    // served only while the caller and robots.txt still allow the URL it landed on.
    if (hit) {
      if (hit.finalUrl !== url) {
        const reason = options.redirect?.(hit.finalUrl) ?? null
        if (reason) return { type: 'skipped', reason }
        const landing = await this.refusal(hit.finalUrl, options.checkRobots)
        if (landing) return landing
      }
      return { type: 'ok', response: await httpGet(url, http) }
    }

    let lastError = 'no attempt made'
    let lastStatus: number | null = null
    for (let attempt = 1; attempt <= this.options.attempts; attempt++) {
      if (this.options.signal?.aborted) return INTERRUPTED
      if (host.blocked) return blockedOutcome(host)
      let response: FetchedResponse
      let verdict: Verdict
      try {
        const result = await host.run(async () => {
          if (this.options.signal?.aborted) return 'interrupted' as const
          if (host.blocked) return null
          const response = await httpGet(url, http)
          const text = challengeText(response.status, response.contentType, response.body)
          const verdict = this.judge(host, url, attempt, response.status, response.headers, text)
          return { response, verdict }
        })
        if (result === 'interrupted') return INTERRUPTED
        if (result === null) return blockedOutcome(host)
        ;({ response, verdict } = result)
      } catch (error) {
        if (this.options.signal?.aborted) return INTERRUPTED
        // A refused address is the run's rule, not a failure: skipped, and never retried.
        const refusedAddress = refusedReason(error)
        if (refusedAddress) return { type: 'skipped', reason: refusedAddress }
        lastError = message(error)
        lastStatus = null
        if (attempt === this.options.attempts || isPermanentError(error, attempt)) break
        await sleep(this.backoff(attempt), this.options.signal)
        continue
      }

      if (verdict.type === 'challenged') {
        return { type: 'challenged', reason: verdict.reason, status: response.status }
      }
      if (verdict.type === 'use') return { type: 'ok', response }
      lastError = `HTTP ${response.status}`
      lastStatus = response.status
      if (verdict.type === 'give up') break
    }
    return { type: 'failed', error: lastError, status: lastStatus }
  }

  /** Render through Chrome, under the same robots, politeness and retry rules as HTTP. */
  async render(
    url: string,
    options: { screenshots: boolean; maxBytes: number },
  ): Promise<RenderOutcome> {
    if (this.options.signal?.aborted) return INTERRUPTED
    const host = this.options.hosts.get(new URL(url).host)
    if (host.blocked) return blockedOutcome(host)
    // Chrome resolves names itself, so the page's own address is checked before it opens.
    const refused = await this.options.addresses?.refusal(url)
    if (refused) return { type: 'skipped', reason: refused }
    try {
      if (!(await this.allowed(url, true))) {
        if (this.options.signal?.aborted) return INTERRUPTED
        return { type: 'skipped', reason: 'disallowed by robots.txt' }
      }
      const renderer = await this.options.renderer(url)
      let lastError = 'no attempt made'
      let lastStatus: number | null = null
      for (let attempt = 1; attempt <= this.options.attempts; attempt++) {
        if (this.options.signal?.aborted) return INTERRUPTED
        // The host may have been stopped while robots.txt loaded (a long Crawl-delay, say)
        // or while this render waited for its turn.
        if (host.blocked) return blockedOutcome(host)
        const outcome = await host.run(async () => {
          if (this.options.signal?.aborted) return 'interrupted' as const
          if (host.blocked) return null
          const result = await renderer.render(url, { screenshots: options.screenshots })
          const headers = result.headers ?? {}
          const verdict = this.judge(host, url, attempt, result.status, headers, result.html)
          return { result, verdict }
        })
        if (outcome === 'interrupted') return INTERRUPTED
        if (outcome === null) return blockedOutcome(host)
        const { result, verdict } = outcome
        if (verdict.type === 'challenged') {
          return { type: 'challenged', reason: verdict.reason, status: result.status }
        }
        if (verdict.type === 'use') return { type: 'ok', result: capped(result, options.maxBytes) }
        lastError = `HTTP ${result.status}`
        lastStatus = result.status
        if (verdict.type === 'give up') break
      }
      return { type: 'failed', error: lastError, status: lastStatus }
    } catch (error) {
      if (this.options.signal?.aborted) return INTERRUPTED
      return { type: 'failed', error: message(error), status: null }
    }
  }

  /**
   * What a response means for its request. Called inside `host.run`, so a block or a
   * Retry-After pause is in place before the slot is released and the next request for the
   * host wakes: a request already waiting then sees it.
   */
  private judge(
    host: HostQueue,
    url: string,
    attempt: number,
    status: number,
    headers: Record<string, string>,
    text: string,
  ): Verdict {
    const challenge = detectChallenge(status, headers, text)
    if (challenge) {
      host.block(challenge, url)
      return { type: 'challenged', reason: challenge }
    }
    if (!RETRYABLE.has(status)) return { type: 'use' }
    return this.retryLater(host, url, attempt, headers['retry-after'])
      ? { type: 'retry' }
      : { type: 'give up' }
  }

  /**
   * After a retryable status: pauses the host for the wait and returns true when another
   * attempt follows. A wait over the limit stops the host instead, and the last attempt
   * neither waits nor pauses. Retry-After can lengthen the backoff, never shorten it: 0 and
   * past dates mean "now".
   */
  private retryLater(
    host: HostQueue,
    url: string,
    attempt: number,
    retryAfter: string | undefined,
  ): boolean {
    const seconds = parseRetryAfter(retryAfter)
    const backoff = this.backoff(attempt)
    const wait = seconds === null ? backoff : Math.max(seconds * 1000, backoff)
    if (wait > this.options.maxRetryAfterMs) {
      const limit = Math.round(this.options.maxRetryAfterMs / 1000)
      host.block(`asked to wait ${Math.ceil(wait / 1000)} s, longer than the ${limit} s limit`, url)
      return false
    }
    if (attempt === this.options.attempts) return false
    host.pause(wait)
    return true
  }

  private backoff(attempt: number): number {
    const base = this.options.backoffMs * 2 ** (attempt - 1)
    return base * (0.75 + Math.random() * 0.5)
  }
}
