import { describe, expect, it } from 'vitest'
import { type RunEnd, RunReport } from '../src/report.ts'
import { options } from './helpers.ts'

const end: RunEnd = {
  version: '9.8.7',
  seeds: ['https://a.test/'],
  skip: ['*logout*'],
  capped: true,
  leafCapped: '--max-files',
  interrupted: false,
  blockedHosts: [{ host: 'b.test', reason: 'challenged', url: 'https://b.test/' }],
}

/** A report with every count set to a different value. */
function counted(): RunReport {
  const report = new RunReport()
  report.pages = 2
  report.failed = 1
  report.images = 3
  report.files = 4
  report.tableRows = 5
  report.skip('https://a.test/x', 'disallowed by robots.txt')
  report.failures.push({ url: 'https://a.test/y', error: 'HTTP 500' })
  return report
}

describe('RunReport', () => {
  it('writes run.json with the counts, how the run ended and every recorded option', async () => {
    // Raw seeds and no --skip: run.json records the run's normalised seeds and applied patterns.
    const opts = await options({ seeds: ['https://a.test'] })
    const report = counted()
    const run = report.runJson(opts, end)
    expect(run).toEqual({
      tool: 'trawl',
      version: '9.8.7',
      startedAt: report.startedAt.toISOString(),
      finishedAt: expect.any(String),
      durationMs: expect.any(Number),
      options: {
        seeds: ['https://a.test/'],
        level: 0,
        exclude: ['media'],
        skip: ['*logout*'],
        scope: 'host',
        maxPages: 500,
        maxFiles: 2000,
        maxBytes: 2 * 1024 ** 3,
        browser: false,
        profile: null,
        profileAnySite: false,
        delayMs: 0,
        concurrency: 4,
        refresh: false,
        ignoreRobots: false,
        allowPrivate: false,
        userAgent: 'test-agent/0',
        timeoutMs: 10_000,
        maxPageBytes: 5 * 1024 * 1024,
        maxFileBytes: 5 * 1024 * 1024,
        cache: false,
        cacheMaxBytes: 5 * 1024 ** 3,
        screenshots: false,
        backoffMs: 50,
        maxRetryAfterMs: 5_000,
        attempts: 4,
      },
      counts: { pages: 2, failed: 1, images: 3, files: 4, tableRows: 5, skipped: 1 },
      capped: true,
      leafCapped: '--max-files',
      interrupted: false,
      blockedHosts: [{ host: 'b.test', reason: 'challenged', url: 'https://b.test/' }],
      skipped: [{ url: 'https://a.test/x', reason: 'disallowed by robots.txt' }],
      failures: [{ url: 'https://a.test/y', error: 'HTTP 500' }],
    })
    expect(Object.keys(run)).toEqual([
      'tool',
      'version',
      'startedAt',
      'finishedAt',
      'durationMs',
      'options',
      'counts',
      'capped',
      'leafCapped',
      'interrupted',
      'blockedHosts',
      'skipped',
      'failures',
    ])
    expect(Object.keys(run.options as object)).toEqual([
      'seeds',
      'level',
      'exclude',
      'skip',
      'scope',
      'maxPages',
      'maxFiles',
      'maxBytes',
      'browser',
      'profile',
      'profileAnySite',
      'delayMs',
      'concurrency',
      'refresh',
      'ignoreRobots',
      'allowPrivate',
      'userAgent',
      'timeoutMs',
      'maxPageBytes',
      'maxFileBytes',
      'cache',
      'cacheMaxBytes',
      'screenshots',
      'backoffMs',
      'maxRetryAfterMs',
      'attempts',
    ])
  })

  it('records whether a cache was used, never its folder, the output folder or a function', async () => {
    const opts = await options({
      seeds: ['https://a.test'],
      cacheDir: '/home-of-someone/cache/trawl',
      profile: 'work',
      profileAnySite: true,
      allowPrivate: true,
      screenshots: true,
      signal: new AbortController().signal,
      resolve: async () => [],
    })
    const run = new RunReport().runJson(opts, end)
    expect(run.options).toMatchObject({
      cache: true,
      profile: 'work',
      profileAnySite: true,
      allowPrivate: true,
      screenshots: true,
    })
    const text = JSON.stringify(run)
    expect(text).not.toContain('/home-of-someone')
    expect(text).not.toContain(opts.outDir)
    for (const key of ['outDir', 'cacheDir', 'signal', 'renderer', 'resolve', 'log']) {
      expect(run.options).not.toHaveProperty(key)
    }
  })

  it('gives the crawl its result from the same counts', () => {
    const report = counted()
    report.seedFailed = true
    expect(report.result('/out', end)).toEqual({
      outDir: '/out',
      pages: 2,
      failed: 1,
      images: 3,
      files: 4,
      skipped: [{ url: 'https://a.test/x', reason: 'disallowed by robots.txt' }],
      blockedHosts: [{ host: 'b.test', reason: 'challenged', url: 'https://b.test/' }],
      capped: true,
      leafCapped: '--max-files',
      seedFailed: true,
      interrupted: false,
    })
  })
})
