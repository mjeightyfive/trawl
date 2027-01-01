import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AddressGuard, type Resolve } from './address.ts'
import { DiskCache } from './cache.ts'
import { closeExtraction } from './extract/document.ts'
import { Fetcher } from './fetcher.ts'
import { Frontier, type LeafLimit } from './frontier.ts'
import { Hosts, RenderMemory } from './hosts.ts'
import { logLost, NO_PDFTOTEXT, Output } from './output.ts'
import { pagePipeline } from './pipeline.ts'
import { profileRefusal, profileSites } from './profiles.ts'
import type { Renderer } from './renderer.ts'
import { RunReport } from './report.ts'
import type { LeafKind, Scope, Skipped } from './types.ts'
import { hostOf, normalizeUrl, skipMatcher } from './url.ts'

export type { LeafLimit }

export const VERSION = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string
  }
).version

/** Sent on `--http`, and added to the end of Chrome's own User-Agent unless `--profile` is set. */
export const TRAWL_USER_AGENT = `trawl/${VERSION} (+https://github.com/mjeightyfive/trawl)`

const SIGN_OUT_WORDS = ['log', 'sign'].flatMap((word) =>
  ['off', '-out', '_out', '-off', '_off'].map((end) => `${word}${end}`),
)

/**
 * Links a run with a signed-in profile never follows, on top of --skip, however they are spelled.
 * The longer words count only at the start of a part of the path, or of a name or a value in the
 * query, because `/blog-outline` and `/design-office` hold them too.
 */
export const PROFILE_SKIP: readonly string[] = [
  '*logout*',
  '*signout*',
  ...[...SIGN_OUT_WORDS, 'delete', 'unsubscribe'].flatMap((word) =>
    ['/', '?', '&', '='].map((before) => `*${before}${word}*`),
  ),
]

export interface CrawlOptions {
  seeds: string[]
  level: number
  exclude: Set<LeafKind>
  skip: string[]
  scope: Scope
  maxPages: number
  browser: boolean
  profile: string | null
  /** Lets the profile render pages outside its recorded sites (`--profile-any-site`). */
  profileAnySite?: boolean
  delayMs: number
  concurrency: number
  refresh: boolean
  ignoreRobots: boolean
  /** Lets the run reach any address, loopback, LAN and link-local too (`--allow-private`). */
  allowPrivate?: boolean
  outDir: string
  /**
   * Replaces the User-Agent of Chrome and of HTTP requests. Null sends `TRAWL_USER_AGENT` over
   * HTTP, and adds that token to Chrome's own string unless `profile` is set.
   */
  userAgent: string | null
  timeoutMs: number
  maxPageBytes: number
  maxFileBytes: number
  /** Images and files a run saves, chart screenshots included. */
  maxFiles: number
  /** Bytes a run saves under `images/` and `files/`, in all. */
  maxBytes: number
  cacheDir: string | null
  /** When the crawl ends, the cache is pruned to this many bytes, oldest responses first. */
  cacheMaxBytes: number
  /** Screenshot canvas and unlabelled SVG charts while rendering, for OCR. */
  screenshots: boolean
  backoffMs: number
  maxRetryAfterMs: number
  attempts: number
  /** Stops new work; requests already in flight finish. */
  signal?: AbortSignal
  /** Replaces the Chrome renderer, for tests. Null asks for a Chrome with no profile. */
  renderer?: (profile: string | null) => Promise<Renderer>
  /** Replaces DNS for the address check, for tests. */
  resolve?: Resolve
  log: (line: string) => void
}

export interface CrawlResult {
  outDir: string
  pages: number
  failed: number
  images: number
  files: number
  skipped: Skipped[]
  blockedHosts: { host: string; reason: string; url: string }[]
  capped: boolean
  /** The first limit that refused an image or file, or null if none did. */
  leafCapped: LeafLimit | null
  seedFailed: boolean
  interrupted: boolean
  /** `run.json` could not be written, so the run exits 1. */
  reportLost: boolean
}

const GLOBAL_CONCURRENCY = 16

/** One Chrome for a run: opened when first asked for, and again when it has died. */
function chromeKeeper(open: () => Promise<Renderer>) {
  let current: Promise<Renderer> | null = null
  let latest: Renderer | null = null
  const start = async () => {
    latest = await open()
    return latest
  }
  return {
    async get(): Promise<Renderer> {
      current ??= start()
      const opening = current
      const chrome = await opening
      if (!chrome.closed?.()) return chrome
      // The first task to notice replaces it; the others share the new one. The old one closes
      // first, because both use the same profile folder.
      if (current === opening) {
        current = chrome
          .close()
          .catch(() => {})
          .then(start)
      }
      return current
    },
    /** The Chrome that is up at this moment, or null while there is none. Starts nothing. */
    running: (): Renderer | null => (latest?.closed?.() ? null : latest),
    /** The User-Agent of the last Chrome that was up, also when it died and none followed. */
    userAgent: () => latest?.userAgent,
    /** The Chrome in use, or null when none was opened or it could not start. */
    opened: async (): Promise<Renderer | null> => (current ? current.catch(() => null) : null),
  }
}

export async function crawl(options: CrawlOptions): Promise<CrawlResult> {
  const report = new RunReport()
  const seeds = options.seeds.map((seed) => {
    const url = normalizeUrl(seed)
    if (!url) throw new Error(`Not an http(s) URL: ${seed}`)
    return url
  })
  // A signed-in profile renders only the sites it signed in to: a start page elsewhere stops
  // the run, a linked page elsewhere is left out, and a file elsewhere is downloaded in a second
  // Chrome that is not signed in. --profile-any-site lifts all three.
  let signedIn: Set<string> | null = null
  if (options.profile && !options.profileAnySite) {
    const refusal = await profileRefusal(options.profile, seeds)
    if (refusal) throw new Error(refusal)
    signedIn = new Set(await profileSites(options.profile))
  }
  const outsideProfile = (url: string) =>
    signedIn && !signedIn.has(new URL(url).origin)
      ? `outside the sites of profile "${options.profile}"`
      : null
  const primaryHost = seeds[0] ? hostOf(seeds[0]) : null
  const output = new Output(options.outDir, primaryHost)
  await output.init()

  const cache = options.cacheDir ? new DiskCache(options.cacheDir) : null
  const renderMemory = new RenderMemory(
    options.cacheDir ? join(options.cacheDir, 'hosts.json') : null,
  )
  await renderMemory.load()
  const hosts = new Hosts(
    { concurrency: options.concurrency, delayMs: options.delayMs },
    options.signal,
  )
  // A run reaches public addresses and the classes its seeds resolve to, unless
  // --allow-private lets it reach any.
  const addresses = options.allowPrivate
    ? null
    : await AddressGuard.forSeeds(seeds, options.resolve)

  const openChrome = (profile: string | null, userAgent = options.userAgent) =>
    options.renderer?.(profile) ??
    import('./fetch-browser.ts').then(({ openRenderer }) =>
      openRenderer({
        profile,
        headless: true,
        timeoutMs: options.timeoutMs,
        addresses,
        userAgent,
      }),
    )
  const mainChrome = chromeKeeper(() => openChrome(options.profile))
  // It sends the profile's own User-Agent, so a run shows sites one browser.
  const signedOutChrome = chromeKeeper(async () =>
    openChrome(null, options.userAgent ?? (await mainChrome.get()).userAgent),
  )
  const chromeFor = (url: string) => (outsideProfile(url) ? signedOutChrome : mainChrome)

  const fetcher = new Fetcher({
    hosts,
    cache,
    userAgent: options.userAgent ?? TRAWL_USER_AGENT,
    timeoutMs: options.timeoutMs,
    refresh: options.refresh,
    ignoreRobots: options.ignoreRobots,
    backoffMs: options.backoffMs,
    maxRetryAfterMs: options.maxRetryAfterMs,
    attempts: options.attempts,
    renderer: (url) => chromeFor(url).get(),
    runningRenderer: (url) => chromeFor(url).running(),
    signedIn: options.profile === null ? undefined : (url) => outsideProfile(url) === null,
    addresses,
    signal: options.signal,
    log: options.log,
  })

  const skipPatterns = options.profile ? [...PROFILE_SKIP, ...options.skip] : options.skip
  const skipOwn = skipMatcher(options.skip)
  const skipActs = options.profile ? skipMatcher(PROFILE_SKIP, { anySpelling: true }) : () => false
  const skip = (url: string) => skipOwn(url) || skipActs(url)

  let active = 0
  let stopping = options.signal?.aborted ?? false
  let finish: () => void = () => {}
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  options.signal?.addEventListener('abort', () => {
    stopping = true
    if (active === 0) finish()
  })

  const frontier = new Frontier({
    maxPages: options.maxPages,
    maxFiles: options.maxFiles,
    maxBytes: options.maxBytes,
    exclude: options.exclude,
    knownRefusal: (url) => outsideProfile(url) ?? fetcher.knownRefusal(url),
    stopping: () => stopping,
    skip: (url, reason) => report.skip(url, reason),
    log: options.log,
  })
  const pipeline = pagePipeline({
    options,
    fetcher,
    output,
    renderMemory,
    frontier,
    report,
    skip,
    outsideProfile,
  })

  const pump = () => {
    while (!stopping && active < GLOBAL_CONCURRENCY && frontier.queued > 0) {
      const task = frontier.next()
      if (!task) break
      active++
      pipeline
        .runTask(task)
        .catch((error: unknown) => pipeline.taskFailed(task, error))
        .finally(() => {
          active--
          if (task.type === 'page') frontier.pageDone(task)
          pump()
        })
    }
    if (active === 0 && (frontier.queued === 0 || stopping)) finish()
  }

  for (const seed of seeds) frontier.enqueuePage(seed, 0, null, seed)
  pump()
  await done
  const capped = frontier.capped
  frontier.recordNofollow()
  if (output.pdfsWithoutTool > 0) {
    options.log(`note PDFs saved without their text: ${output.pdfsWithoutTool} (${NO_PDFTOTEXT})`)
  }

  await closeExtraction()
  for (const chrome of [await mainChrome.opened(), await signedOutChrome.opened()]) {
    // The report matters more than a clean exit of Chrome.
    await chrome?.close().catch((error: unknown) => {
      options.log(`note Chrome: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  await addresses?.close()

  if (cache) {
    try {
      const pruned = await cache.prune(options.cacheMaxBytes)
      if (pruned.removed > 0) {
        options.log(
          `note cache: removed ${pruned.removed} oldest responses to stay under ${options.cacheMaxBytes} bytes`,
        )
      }
    } catch (error) {
      options.log(
        `note cache: could not prune: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const end = {
    version: VERSION,
    seeds,
    skip: skipPatterns,
    capped,
    leafCapped: frontier.leafCapped,
    interrupted: stopping,
    blockedHosts: hosts.blocked(),
  }
  // A browser run records the User-Agent Chrome sent. An HTTP run records the trawl string,
  // or `--user-agent` when that was set.
  const userAgent =
    (options.browser && mainChrome.userAgent()) || (options.userAgent ?? TRAWL_USER_AGENT)
  const lost = await output.finish(report.runJson({ ...options, userAgent }, end))
  const reportLost = logLost(lost, options.log)
  // Read again: a Ctrl-C while run.json was being written still makes the run interrupted.
  return { ...report.result(options.outDir, { ...end, interrupted: stopping }), reportLost }
}
