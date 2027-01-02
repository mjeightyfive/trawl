import { type AddressGuard, refusedReason } from './address.ts'
import { type DiskCache, RESPONSES } from './cache.ts'
import { detectChallenge } from './detect.ts'
import { type FetchedResponse, httpGet, parseRetryAfter, REDIRECT_STATUSES } from './fetch-http.ts'
import { type HostQueue, type Hosts, sleep } from './hosts.ts'
import {
  BrokenFileError,
  type ByteLimit,
  type BytesOptions,
  type FetchedBytes,
  type Renderer,
  type RenderOptions,
  type RenderResult,
} from './renderer.ts'
import { type RobotsRules, robotsFrom } from './robots.ts'
import { type Step, stepTo } from './url.ts'

/** An outcome with nothing to use: skipped (refused or interrupted), challenged, or failed. */
export type NotOk =
  /** `lost`: nothing refused this address, but it gives no page now. */
  | { type: 'skipped'; reason: string; lost?: boolean }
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
  /** The same browser if it is up at this moment, else null. It never starts one. */
  runningRenderer: (url: string) => Renderer | null
  /**
   * Whether that Chrome is signed in. What it downloads is one person's answer, so it is neither
   * read from the shared cache nor stored there. Left out, the run has no profile.
   */
  signedIn?: (url: string) => boolean
  /** Keeps requests to the run's address classes; null or left out, any address is fetched. */
  addresses?: AddressGuard | null
  signal?: AbortSignal
  log?: (line: string) => void
}

function blockedOutcome(host: HostQueue): NotOk {
  const reason = `host stopped: ${host.blocked?.reason ?? 'earlier'}`
  return { type: 'skipped', reason, lost: true }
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

/** Turns in a row that may find no Chrome, while no request at all gets one, before giving up. */
const MAX_LOST_TURNS = 3

/** Redirects followed for one request before it fails. */
const MAX_REDIRECTS = 10

interface RequestOptions {
  maxBytes: ByteLimit
  accept?: string
  checkRobots: boolean
  revalidate?: boolean
  shouldAbort?: (contentType: string) => boolean
  /** Why a redirect to this URL must not be followed, or null to follow it. */
  redirect?: (url: string, asked: string) => string | null
}

interface DownloadOptions extends BytesOptions {
  /** Why a redirect to this URL must not be followed, or null to follow it. */
  redirect?: (url: string, asked: string) => string | null
  /** The file is robots.txt itself: no robots.txt is asked first, and no cache is used. */
  robots?: boolean
}

/** Tells that an address holds a file, and leaves the file unread. */
const UNREAD: BytesOptions = { maxBytes: 0, shouldAbort: () => true }

interface PageOptions extends RenderOptions {
  maxBytes: number
  /** Why a step to this URL must not be taken, or null to take it. */
  redirect?: (url: string, asked: string) => string | null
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

/** Whether a step gave no page to read. A refusal is an answer of its own, and so is a stop. */
function gaveNoPage(outcome: RenderOutcome): boolean {
  if (outcome.type === 'ok') return outcome.result.status >= 400 || outcome.result.file != null
  return outcome.type !== 'skipped' || outcome.lost === true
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
  /** How many requests were handed to Chrome, to tell a crash from a Chrome that never works. */
  private chromeUses = 0
  private cacheFailed = false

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

  /**
   * Runs `task` in a turn of the host, with a Chrome that is already up. Chrome never starts
   * inside a turn: later turns would begin meanwhile, and all of them would send at once. A turn
   * that finds Chrome gone is given up, and the task takes another when a new Chrome is up.
   */
  private async inChrome<T>(
    host: HostQueue,
    url: string,
    task: (chrome: Renderer) => Promise<T>,
  ): Promise<T | 'interrupted'> {
    let lost = 0
    let uses = this.chromeUses
    while (true) {
      if (this.options.signal?.aborted) return 'interrupted'
      await this.options.renderer(url)
      const turn = await host.run(async () => {
        if (this.options.signal?.aborted) return 'interrupted' as const
        const chrome = this.options.runningRenderer(url)
        if (!chrome) return null
        this.chromeUses++
        return { value: await task(chrome) }
      })
      if (turn === 'interrupted') return turn
      if (turn) return turn.value
      if (uses !== this.chromeUses) lost = 0
      uses = this.chromeUses
      if (++lost === MAX_LOST_TURNS) throw new Error('Chrome keeps closing before it is used')
    }
  }

  private async loadRobots(origin: string, viaBrowser: boolean): Promise<RobotsRules> {
    const host = this.options.hosts.get(new URL(origin).host)
    const robotsUrl = `${origin}/robots.txt`
    const maxBytes = 512 * 1024
    // A Chrome that cannot start fails the page. It must not look like a refusal by the site.
    if (viaBrowser) await this.options.renderer(robotsUrl)
    const outcome = viaBrowser
      ? await this.downloadSteps(robotsUrl, { maxBytes, robots: true })
      : await this.request(robotsUrl, {
          maxBytes,
          accept: 'text/plain,*/*;q=0.5',
          checkRobots: false,
          revalidate: true,
        })
    let rules: RobotsRules
    if (outcome.type === 'ok') {
      rules = robotsFrom(origin, outcome.response.status, outcome.response.body.toString('utf8'))
    } else {
      const status = outcome.type === 'failed' ? outcome.status : null
      rules = robotsFrom(origin, status, '')
      rules.unreachable = outcome.type === 'failed' && status === null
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
      maxBytes: ByteLimit
      shouldAbort?: (contentType: string) => boolean
      redirect?: (url: string, asked: string) => string | null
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
    options: BytesOptions & { redirect?: (url: string, asked: string) => string | null },
  ): Promise<FetchOutcome> {
    return this.downloadSteps(url, options)
  }

  private async downloadSteps(url: string, options: DownloadOptions): Promise<FetchOutcome> {
    let step: Step = { url, asked: url }
    let shared = true
    for (let redirects = 0; ; redirects++) {
      if (options.robots || this.options.signedIn?.(step.url)) shared = false
      const outcome = await this.fetchDownloadOne(step, options, redirects === 0)
      if (outcome.type !== 'ok') return outcome
      const response = outcome.response
      const location = REDIRECT_STATUSES.has(response.status)
        ? response.headers.location
        : undefined
      if (!location) {
        // Redirects that lead back to the link would be stored as an answer without any.
        if (redirects > 0 && step.url === url) shared = false
        return { type: 'ok', response: await this.landed(url, step.url, response, shared) }
      }
      if (redirects === MAX_REDIRECTS) {
        return { type: 'failed', error: `more than ${MAX_REDIRECTS} redirects`, status: null }
      }
      const next = stepTo(location, step.asked)
      if (!next) {
        return {
          type: 'failed',
          error: `redirected to a URL trawl cannot fetch: ${location}`,
          status: null,
        }
      }
      const refusal = options.redirect?.(next.url, next.asked) ?? null
      if (refusal) return { type: 'skipped', reason: refusal }
      step = next
    }
  }

  /** One download through Chrome, with no redirect followed. Only the first hop uses the cache. */
  private async fetchDownloadOne(
    { url, asked }: Step,
    options: DownloadOptions,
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
      refused = await this.refusal(asked, !options.robots, true)
    } catch (error) {
      return { type: 'failed', error: message(error), status: null }
    }
    if (refused) return refused

    const cached = first && !options.robots && !this.options.signedIn?.(url)
    const cache = cached ? this.options.cache : null
    const hit = !this.options.refresh && cache ? await cache.get(RESPONSES, url) : null
    // An entry does not name the steps of its redirect. One of them may be a site of the profile,
    // which was asked without the sign-in, so a run with a profile uses no redirected entry.
    if (hit && (hit.finalUrl === url || !this.options.signedIn)) {
      if (hit.finalUrl !== url) {
        const reason = options.redirect?.(hit.finalUrl, hit.finalUrl) ?? null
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

    // A Chrome that cannot start is not worth the retries below.
    try {
      await this.options.renderer(url)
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
        const result = await this.inChrome(host, url, async (chrome) => {
          if (host.blocked) return null
          const bytes = await chrome.fetchBytes(asked, options)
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
        const truncated = !aborted && bytes.truncated === true
        return {
          type: 'ok',
          response: {
            url,
            finalUrl: url,
            status: bytes.status,
            headers: bytes.headers,
            contentType,
            body: aborted ? Buffer.alloc(0) : bytes.body,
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
    let step: Step = { url, asked: url }
    for (let redirects = 0; ; redirects++) {
      const outcome = await this.fetchOne(step, options, redirects === 0)
      if (outcome.type !== 'ok') return outcome
      const response = outcome.response
      const location = REDIRECT_STATUSES.has(response.status)
        ? response.headers.location
        : undefined
      if (!location) {
        // Not stored when redirects lead back to the link, for the reason `download` gives.
        const shared = redirects === 0 || step.url !== url
        return { type: 'ok', response: await this.landed(url, step.url, response, shared) }
      }
      // Status null: loadRobots reads a failed robots.txt with a 3xx status as an empty file.
      if (redirects === MAX_REDIRECTS) {
        return { type: 'failed', error: `more than ${MAX_REDIRECTS} redirects`, status: null }
      }
      const next = stepTo(location, step.asked)
      if (!next) {
        return {
          type: 'failed',
          error: `redirected to a URL trawl cannot fetch: ${location}`,
          status: null,
        }
      }
      const refusal = options.redirect?.(next.url, next.asked) ?? null
      if (refusal) return { type: 'skipped', reason: refusal }
      step = next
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
    shared = true,
  ): Promise<FetchedResponse> {
    if (response.cached) return response
    const landed = { ...response, url, finalUrl }
    const whole = landed.status === 200 && !landed.truncated && !landed.aborted
    if (this.options.cache && shared && whole) {
      try {
        await this.options.cache.put(RESPONSES, {
          url,
          finalUrl,
          status: landed.status,
          headers: landed.headers,
          storedAt: new Date().toISOString(),
          body: landed.body,
        })
      } catch (error) {
        // The cache only saves a later request; what was fetched is kept. One note is enough.
        if (!this.cacheFailed) this.options.log?.(`note cache: could not store: ${message(error)}`)
        this.cacheFailed = true
      }
    }
    return landed
  }

  /** One URL, with no redirect followed. Only the first hop of a request uses the cache. */
  private async fetchOne(
    { url, asked }: Step,
    options: RequestOptions,
    first: boolean,
  ): Promise<FetchOutcome> {
    const refresh = this.options.refresh || options.revalidate === true
    const refused = await this.refusal(asked, options.checkRobots)
    if (refused) return refused
    const host = this.options.hosts.get(new URL(url).host)
    const cache = first ? this.options.cache : null
    // The cache is read once per hop, here, and httpGet is handed the entry or the miss. Under
    // --refresh nothing is read here: httpGet reads the entry for its conditional request.
    const hit = !refresh && cache ? await cache.get(RESPONSES, url) : undefined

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
        const reason = options.redirect?.(hit.finalUrl, hit.finalUrl) ?? null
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
          const response = await httpGet(asked, http)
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

  /**
   * Render through Chrome, under the same robots, politeness and retry rules as HTTP. A redirect,
   * or a script that moves the page on, is followed here one step at a time, as `request` does.
   * When a page's own step leads to no page, such as an error or a file, the page itself is read:
   * over HTTP, where no script runs, it would be read too.
   */
  async render(url: string, options: PageOptions): Promise<RenderOutcome> {
    let step: Step = { url, asked: url }
    /** The pages that moved on by themselves and can still be read instead, the last one last. */
    const movers: Step[] = []
    /** All that ever did: each is read, and not followed again, when it is loaded again. */
    const moved = new Set<string>()
    /** The first step that failed. It says more than a page that then cannot be loaded again. */
    let failure: RenderOutcome | null = null
    for (let redirects = 0; ; redirects++) {
      const file = movers.length > 0 ? UNREAD : options.file
      const stay = moved.has(step.url)
      let outcome = await this.renderOne(step, { ...options, file, stay })
      if (outcome.type === 'ok' && outcome.result.redirect !== undefined) {
        const { redirect, byPage } = outcome.result
        if (byPage) {
          movers.push(step)
          moved.add(step.url)
        }
        const next = redirects < MAX_REDIRECTS ? stepTo(redirect, step.asked) : null
        if (next) {
          const refusal = options.redirect?.(next.url, next.asked) ?? null
          if (refusal) return { type: 'skipped', reason: refusal }
          step = next
          continue
        }
        const error =
          redirects < MAX_REDIRECTS
            ? `redirected to a URL trawl cannot fetch: ${redirect}`
            : `more than ${MAX_REDIRECTS} redirects`
        outcome = { type: 'failed', error, status: null }
      }
      if (!gaveNoPage(outcome)) return outcome
      const mover = movers.pop()
      if (!mover) return failure ?? outcome
      // A file is no failure: when the page itself then fails, that is what went wrong.
      if (outcome.type !== 'ok' || !outcome.result.file) failure ??= outcome
      step = mover
    }
  }

  /** One page load, with no redirect followed. */
  private async renderOne({ url, asked }: Step, options: PageOptions): Promise<RenderOutcome> {
    if (this.options.signal?.aborted) return INTERRUPTED
    const host = this.options.hosts.get(new URL(url).host)
    if (host.blocked) return blockedOutcome(host)
    // Chrome resolves names itself, so the page's own address is checked before it opens.
    const refused = await this.options.addresses?.refusal(url)
    if (refused) return { type: 'skipped', reason: refused }
    try {
      const rules = this.options.ignoreRobots ? null : await this.robotsFor(asked, true)
      if (rules && !rules.isAllowed(asked)) {
        if (this.options.signal?.aborted) return INTERRUPTED
        // A bot check at robots.txt has stopped the host, which is no refusal by its rules either.
        const lost = rules.unreachable === true || host.blocked !== null
        return { type: 'skipped', reason: 'disallowed by robots.txt', lost }
      }
      let lastError = 'no attempt made'
      let lastStatus: number | null = null
      for (let attempt = 1; attempt <= this.options.attempts; attempt++) {
        if (this.options.signal?.aborted) return INTERRUPTED
        // The host may have been stopped while robots.txt loaded (a long Crawl-delay, say)
        // or while this render waited for its turn.
        if (host.blocked) return blockedOutcome(host)
        const work = this.inChrome(host, url, async (chrome) => {
          if (host.blocked) return null
          const { screenshots, file, stay } = options
          const result = await chrome.render(asked, { screenshots, file, stay })
          const headers = result.headers ?? {}
          const verdict = this.judge(host, url, attempt, result.status, headers, result.html)
          return { result, verdict }
        })
        const outcome = await work.catch((error: unknown) => {
          if (error instanceof BrokenFileError) return error
          throw error
        })
        if (outcome instanceof BrokenFileError) {
          if (this.options.signal?.aborted) return INTERRUPTED
          // Tried again and then left out, as a link that names its file is.
          if (attempt === this.options.attempts) {
            return { type: 'skipped', reason: outcome.message, lost: true }
          }
          await sleep(this.backoff(attempt), this.options.signal)
          continue
        }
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
