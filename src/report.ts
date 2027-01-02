import type { CrawlOptions, CrawlResult } from './crawl.ts'
import type { LeafLimit } from './frontier.ts'
import type { Skipped } from './types.ts'

/** How a run ended: what `run.json` and the crawl's result need besides the counts. */
export interface RunEnd {
  version: string
  /** The start pages, normalised. */
  seeds: string[]
  /** The --skip patterns the run applied, and with a profile its built-in rule in words. */
  skip: string[]
  capped: boolean
  leafCapped: LeafLimit | null
  interrupted: boolean
  blockedHosts: CrawlResult['blockedHosts']
}

/**
 * Crawl options `run.json` leaves out: the output folder it is written in, the cache folder (an
 * absolute path; `cache` records whether one was used), and what cannot be written as JSON.
 */
type NotRecorded = 'outDir' | 'cacheDir' | 'signal' | 'renderer' | 'resolve' | 'log'

/** Every other crawl option, under its own name, plus `cache`. */
type RecordedOptions = Record<Exclude<keyof CrawlOptions, NotRecorded>, unknown> & {
  cache: boolean
}

/** What a run counted and left out, and the `run.json` and result it ends with. */
export class RunReport {
  readonly startedAt = new Date()
  pages = 0
  failed = 0
  images = 0
  files = 0
  tableRows = 0
  /** A start page failed, so the run exits 1. */
  seedFailed = false
  readonly skipped: Skipped[] = []
  readonly failures: { url: string; error: string }[] = []

  skip(url: string, reason: string): void {
    this.skipped.push({ url, reason })
  }

  /** The `run.json` payload. Its `options` are every crawl option but those in `NotRecorded`. */
  runJson(options: CrawlOptions, end: RunEnd): Record<string, unknown> {
    const finishedAt = new Date()
    const recorded: RecordedOptions = {
      seeds: end.seeds,
      level: options.level,
      exclude: [...options.exclude],
      skip: end.skip,
      scope: options.scope,
      maxPages: options.maxPages,
      maxFiles: options.maxFiles,
      maxBytes: options.maxBytes,
      browser: options.browser,
      profile: options.profile,
      profileAnySite: options.profileAnySite ?? false,
      delayMs: options.delayMs,
      concurrency: options.concurrency,
      refresh: options.refresh,
      ignoreRobots: options.ignoreRobots,
      allowPrivate: options.allowPrivate ?? false,
      userAgent: options.userAgent,
      timeoutMs: options.timeoutMs,
      maxPageBytes: options.maxPageBytes,
      maxFileBytes: options.maxFileBytes,
      cache: options.cacheDir !== null,
      cacheMaxBytes: options.cacheMaxBytes,
      screenshots: options.screenshots,
      backoffMs: options.backoffMs,
      maxRetryAfterMs: options.maxRetryAfterMs,
      attempts: options.attempts,
    }
    return {
      tool: 'trawl',
      version: end.version,
      startedAt: this.startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - this.startedAt.getTime(),
      options: recorded,
      counts: {
        pages: this.pages,
        failed: this.failed,
        images: this.images,
        files: this.files,
        tableRows: this.tableRows,
        skipped: this.skipped.length,
      },
      capped: end.capped,
      leafCapped: end.leafCapped,
      interrupted: end.interrupted,
      blockedHosts: end.blockedHosts,
      skipped: this.skipped,
      failures: this.failures,
    }
  }

  result(outDir: string, end: RunEnd): Omit<CrawlResult, 'reportLost'> {
    return {
      outDir,
      pages: this.pages,
      failed: this.failed,
      images: this.images,
      files: this.files,
      skipped: this.skipped,
      blockedHosts: end.blockedHosts,
      capped: end.capped,
      leafCapped: end.leafCapped,
      seedFailed: this.seedFailed,
      interrupted: end.interrupted,
    }
  }
}
