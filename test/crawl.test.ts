import { readdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { COULD_ACT } from '../src/acts.ts'
import { DiskCache, RESPONSES } from '../src/cache.ts'
import { crawl, PROFILE_SKIP } from '../src/crawl.ts'
import { Fetcher } from '../src/fetcher.ts'
import { Hosts } from '../src/hosts.ts'
import { recordSite } from '../src/profiles.ts'
import type { FetchedBytes, Renderer, RenderResult } from '../src/renderer.ts'
import type { PageRecord } from '../src/types.ts'
import { parseKinds } from '../src/url.ts'
import { available, hasBinary, jsonl, options, tempDir } from './helpers.ts'
import { type FixtureServer, serve, startFixture } from './server.ts'

const pdftotext = available('pdftotext', hasBinary('pdftotext'))

let server: FixtureServer
afterEach(async () => {
  await server?.close()
})

const pagePaths = (s: FixtureServer) =>
  s.requests.map((r) => r.path).filter((p) => p !== '/robots.txt')

describe('levels', () => {
  it.each([
    [0, ['/chain/0.html']],
    [1, ['/chain/0.html', '/chain/1.html']],
    [2, ['/chain/0.html', '/chain/1.html', '/chain/2.html']],
  ])('level %i fetches %j', async (level, expected) => {
    server = await startFixture()
    const result = await crawl(await options({ seeds: [`${server.url}/chain/0.html`], level }))
    expect(result.pages).toBe(expected.length)
    expect(pagePaths(server).sort()).toEqual(expected)
  })
})

describe('kinds', () => {
  const run = async (exclude: string) => {
    server = await startFixture()
    const opts = await options({
      seeds: [`${server.url}/kinds.html`],
      level: 1,
      exclude: parseKinds(exclude),
    })
    const result = await crawl(opts)
    return { result, opts, paths: pagePaths(server) }
  }

  it('fetches files, data and images, and leaves media alone by default', async () => {
    const { opts, paths } = await run('media')
    expect(paths).toEqual(
      expect.arrayContaining(['/docs/report.pdf', '/data/table.csv', '/img/chart.png']),
    )
    expect(paths).not.toContain('/media/clip.mp4')
    const files = await jsonl<{ kind: string; file: string; text?: string }>(
      join(opts.outDir, 'files.jsonl'),
    )
    expect(files.map((f) => f.kind).sort()).toEqual(['data', 'files'])
  })

  it.skipIf(!pdftotext)('extracts the text of a linked PDF', async () => {
    const { opts } = await run('media')
    const files = await jsonl<{ file: string; text?: string }>(join(opts.outDir, 'files.jsonl'))
    expect(files.find((f) => f.file.endsWith('.pdf'))?.text ?? '').toContain('Annual report text')
  })

  it('records the text beside an image and the text of a link to a file', async () => {
    const { opts } = await run('media')
    const images = await jsonl<{ context: string }>(join(opts.outDir, 'images.jsonl'))
    expect(images[0]?.context).toContain('This page links one file of each kind')
    const files = await jsonl<{ linkText: string }>(join(opts.outDir, 'files.jsonl'))
    expect(files.map((file) => file.linkText).sort()).toEqual(['The annual report', 'The raw data'])
  })

  it('skips the tiny icon and keeps the chart with its caption', async () => {
    const { opts, paths } = await run('media')
    expect(paths).not.toContain('/img/icon.png')
    const images = await jsonl<{ alt: string; caption: string; file: string }>(
      join(opts.outDir, 'images.jsonl'),
    )
    expect(images).toHaveLength(1)
    expect(images[0]).toMatchObject({
      alt: 'Bar chart of cortisol by week',
      caption: 'Cortisol fell over eight weeks.',
    })
    expect(images[0]?.file).toMatch(/^images\/[0-9a-f]{12}\.png$/)
  })

  it.each([
    ['files', '/docs/report.pdf'],
    ['data', '/data/table.csv'],
    ['images', '/img/chart.png'],
  ])('--exclude %s never requests %s', async (kind, path) => {
    const { paths } = await run(`media,${kind}`)
    expect(paths).not.toContain(path)
  })

  it('keeps data when only files are excluded', async () => {
    const { paths } = await run('files')
    expect(paths).toContain('/data/table.csv')
    expect(paths).not.toContain('/docs/report.pdf')
  })

  it('never follows a link to another site', async () => {
    const { opts } = await run('media')
    const pages = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    const hosts = new Set(pages.map((p) => new URL(p.url).host))
    expect(hosts).toEqual(new Set([new URL(server.url).host]))
    expect(pages[0]?.links.map((l) => l.url)).toContain('https://elsewhere.invalid/page.html')
  })

  it('applies --exclude to a response served from the cache', async () => {
    server = await startFixture()
    const cacheDir = await tempDir()
    const seed = `${server.url}/download/report`
    const first = await options({ seeds: [seed], cacheDir })
    await crawl(first)
    expect(await jsonl(join(first.outDir, 'files.jsonl'))).toHaveLength(1)

    const second = await options({ seeds: [seed], cacheDir, exclude: parseKinds('media,files') })
    const result = await crawl(second)
    expect(await jsonl(join(second.outDir, 'files.jsonl'))).toHaveLength(0)
    expect(result.skipped).toEqual([{ url: seed, reason: 'excluded files' }])
    expect(server.requests.filter((r) => r.path === '/download/report')).toHaveLength(1)
  })

  it('keeps linked data files served with a generic Content-Type, and skips HTML posing as a file', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/raw.html`], level: 1 })
    const result = await crawl(opts)
    const files = await jsonl<{ url: string; kind: string; file: string }>(
      join(opts.outDir, 'files.jsonl'),
    )
    expect(files.map((f) => [new URL(f.url).pathname, f.kind]).sort()).toEqual([
      ['/raw/octet.csv', 'data'],
      ['/raw/plain.csv', 'data'],
      ['/raw/untyped.json', 'data'],
    ])
    expect(files.find((f) => f.url.endsWith('/raw/plain.csv'))?.file).toMatch(/\.csv$/)
    expect(result.skipped).toContainEqual({
      url: `${server.url}/raw/fake.pdf`,
      reason: 'excluded page',
    })
  })
})

describe('downloads', () => {
  it('stores identical images once, with a record for each address', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/gallery.html`] })
    await crawl(opts)
    const images = await jsonl<{ src: string; file: string; alt: string }>(
      join(opts.outDir, 'images.jsonl'),
    )
    expect(images.map((i) => i.alt).sort()).toEqual(['First copy', 'Second copy'])
    expect(new Set(images.map((i) => i.file)).size).toBe(1)
  })

  it('cuts a download at the size cap and says so', async () => {
    server = await startFixture()
    const opts = await options({
      seeds: [`${server.url}/gallery.html`],
      level: 1,
      maxFileBytes: 100,
    })
    await crawl(opts)
    const [pdf] = await jsonl<{ bytes: number; truncated: boolean }>(
      join(opts.outDir, 'files.jsonl'),
    )
    expect(pdf).toMatchObject({ bytes: 100, truncated: true })
  })
})

describe('download budget', () => {
  const blobs = (s: FixtureServer) => s.requests.filter((r) => r.path.startsWith('/blob/'))

  it('saves at most --max-files images and files, and fetches no more', async () => {
    server = await startFixture()
    const lines: string[] = []
    const opts = await options({
      seeds: [`${server.url}/many-images.html?n=20`],
      maxFiles: 5,
      log: (line) => lines.push(line),
    })
    const result = await crawl(opts)
    expect(result.images).toBe(5)
    expect(result.leafCapped).toBe('--max-files')
    expect(result.skipped.filter((s) => s.reason === '--max-files (5) reached')).toHaveLength(15)
    expect(blobs(server)).toHaveLength(5)
    expect(await jsonl(join(opts.outDir, 'images.jsonl'))).toHaveLength(5)
    expect(lines.filter((line) => line.includes('over the limit'))).toHaveLength(1)
    const run = JSON.parse(await readFile(join(opts.outDir, 'run.json'), 'utf8'))
    expect(run.leafCapped).toBe('--max-files')
    expect(run.options).toMatchObject({ maxFiles: 5, maxBytes: 2 * 1024 ** 3 })
  })

  it('is not capped when every file fits', async () => {
    server = await startFixture()
    const result = await crawl(
      await options({ seeds: [`${server.url}/many-images.html?n=3`], maxFiles: 3 }),
    )
    expect(result.images).toBe(3)
    expect(result.leafCapped).toBeNull()
  })

  it('saves nothing that would take the total past --max-bytes', async () => {
    server = await startFixture()
    const opts = await options({
      seeds: [`${server.url}/many-images.html?n=3`],
      maxBytes: 1500,
    })
    const result = await crawl(opts)
    expect(result.images).toBe(1)
    expect(result.leafCapped).toBe('--max-bytes')
    expect(
      result.skipped.filter((s) => s.reason === '--max-bytes (1500 bytes) reached'),
    ).toHaveLength(2)
    const saved = await jsonl<{ bytes: number }>(join(opts.outDir, 'images.jsonl'))
    expect(saved.map((image) => image.bytes)).toEqual([1000])
  })

  it('prunes the cache to cacheMaxBytes when the crawl ends', async () => {
    server = await startFixture()
    const cacheDir = await tempDir()
    const seed = `${server.url}/chain/0.html`
    await crawl(await options({ seeds: [seed], cacheDir }))
    expect(await new DiskCache(cacheDir).get(RESPONSES, seed)).not.toBeNull()
    const lines: string[] = []
    await crawl(
      await options({
        seeds: [seed],
        cacheDir,
        cacheMaxBytes: 0,
        log: (line) => lines.push(line),
      }),
    )
    expect(await new DiskCache(cacheDir).get(RESPONSES, seed)).toBeNull()
    expect(lines).toContainEqual(expect.stringMatching(/^note cache: removed \d+ oldest/))
  })
})

describe('robots.txt', () => {
  it('stops a host whose Crawl-delay is longer than the limit, instead of waiting', async () => {
    server = await startFixture({ type: 'site', crawlDelay: 3600 })
    const result = await crawl(await options({ seeds: [`${server.url}/chain/0.html`], level: 2 }))
    expect(pagePaths(server)).toEqual([])
    expect(result.blockedHosts).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/Crawl-delay of 3600 s/) }),
    ])
    expect(result.skipped[0]?.reason).toMatch(/^host stopped: Crawl-delay/)
  })

  it('asks for robots.txt again on the next run instead of trusting the cache', async () => {
    server = await startFixture()
    const cacheDir = await tempDir()
    await crawl(await options({ seeds: [`${server.url}/chain/0.html`], cacheDir }))
    await crawl(await options({ seeds: [`${server.url}/chain/0.html`], cacheDir }))
    expect(server.requests.filter((r) => r.path === '/robots.txt')).toHaveLength(2)
    expect(server.requests.filter((r) => r.path === '/chain/0.html')).toHaveLength(1)
  })

  it('leaves disallowed paths unrequested', async () => {
    server = await startFixture()
    const result = await crawl(await options({ seeds: [`${server.url}/kinds.html`], level: 1 }))
    expect(pagePaths(server)).not.toContain('/private/secret.html')
    expect(result.skipped).toContainEqual({
      url: `${server.url}/private/secret.html`,
      reason: 'disallowed by robots.txt',
    })
  })

  it('requests a disallowed path with --ignore-robots', async () => {
    server = await startFixture()
    await crawl(
      await options({ seeds: [`${server.url}/kinds.html`], level: 1, ignoreRobots: true }),
    )
    expect(pagePaths(server)).toContain('/private/secret.html')
  })

  it('spaces requests by Crawl-delay even with no delay of its own', async () => {
    server = await startFixture({ type: 'site', crawlDelay: 1 })
    await crawl(await options({ seeds: [`${server.url}/chain/0.html`], level: 1, delayMs: 0 }))
    const times = server.requests.filter((r) => r.path.startsWith('/chain/')).map((r) => r.at)
    // One end-to-end gap: the gap rules themselves are HostQueue unit tests.
    expect(times).toHaveLength(2)
    expect((times[1] ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(700)
  })
})

describe('politeness and challenges', () => {
  it('stops a host whose Retry-After is longer than the limit', async () => {
    server = await startFixture()
    const result = await crawl(
      await options({
        seeds: [`${server.url}/limit/a`, `${server.url}/limit/b`, `${server.url}/limit/c`],
        concurrency: 1,
      }),
    )
    expect(server.requests.filter((r) => r.path.startsWith('/limit/'))).toHaveLength(1)
    expect(result.blockedHosts).toEqual([
      expect.objectContaining({
        host: new URL(server.url).host,
        reason: expect.stringMatching(/3600 s/),
      }),
    ])
    expect(result.skipped.filter((s) => s.reason.startsWith('host stopped:'))).toHaveLength(2)
  })

  it('waits out Retry-After on a 429 and then succeeds', async () => {
    server = await startFixture()
    const result = await crawl(await options({ seeds: [`${server.url}/flaky.html`] }))
    expect(result.pages).toBe(1)
    const tries = server.requests.filter((r) => r.path === '/flaky.html')
    expect(tries).toHaveLength(2)
    expect((tries[1]?.at ?? 0) - (tries[0]?.at ?? 0)).toBeGreaterThanOrEqual(900)
  })

  it.each([
    ['vercel', 'Vercel Security Checkpoint'],
    ['cloudflare', 'Cloudflare challenge'],
  ] as const)(
    'stops a %s-challenged host after one request, with no browser',
    async (vendor, reason) => {
      server = await startFixture({ type: 'challenge', vendor })
      let rendered = false
      const result = await crawl(
        await options({
          seeds: [`${server.url}/chain/0.html`],
          level: 2,
          renderer: async () => {
            rendered = true
            throw new Error('must not render a challenged host')
          },
        }),
      )
      expect(server.requests).toHaveLength(1)
      expect(rendered).toBe(false)
      expect(result.blockedHosts).toEqual([
        expect.objectContaining({ host: new URL(server.url).host, reason }),
      ])
      expect(result.seedFailed).toBe(true)
    },
  )

  it('identifies itself with the configured User-Agent', async () => {
    server = await startFixture()
    await crawl(await options({ seeds: [`${server.url}/chain/0.html`] }))
    expect(new Set(server.requests.map((r) => r.userAgent))).toEqual(new Set(['test-agent/0']))
  })

  it('sends the trawl User-Agent on an HTTP crawl when none is set', async () => {
    server = await startFixture()
    await crawl(
      await options({
        seeds: [`${server.url}/chain/0.html`],
        browser: false,
        userAgent: null,
      }),
    )
    expect(server.requests.length).toBeGreaterThan(0)
    for (const request of server.requests) {
      expect(request.userAgent).toMatch(
        /^trawl\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/mjeightyfive\/trawl\)$/,
      )
    }
  })
})

describe('pages', () => {
  it('writes one page for two URLs that share a canonical, and follows redirects', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/dups.html`], level: 1 })
    await crawl(opts)
    const pages = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    const written = pages.filter((p) => p.error === null).map((p) => new URL(p.finalUrl).pathname)
    expect(written.filter((p) => p.startsWith('/canon-'))).toHaveLength(1)
    expect(written.filter((p) => p === '/chain/1.html')).toHaveLength(1)
  })

  const writtenPaths = async (seed: string) => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}${seed}`], level: 1 })
    await crawl(opts)
    const pages = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    return pages
      .filter((p) => p.error === null)
      .map((p) => new URL(p.finalUrl).pathname)
      .sort()
  }

  it('writes every page when pages with different text share one canonical', async () => {
    const paths = await writtenPaths('/canonicals.html')
    expect(paths.filter((p) => p.startsWith('/shared-root-'))).toEqual([
      '/shared-root-1.html',
      '/shared-root-2.html',
    ])
  })

  it('writes pages whose canonical is on another host, even when their text is the same', async () => {
    const paths = await writtenPaths('/canonicals.html')
    expect(paths.filter((p) => p.startsWith('/syndicated-'))).toEqual([
      '/syndicated-1.html',
      '/syndicated-2.html',
    ])
  })

  it('writes a page crawled after another page named it as canonical, when its text differs', async () => {
    expect(await writtenPaths('/points-ahead.html')).toEqual([
      '/pointed-at.html',
      '/points-ahead.html',
    ])
  })

  it('writes one page for a canonical pair when the copy is crawled before the original', async () => {
    expect(await writtenPaths('/canon-b.html')).toEqual(['/canon-b.html'])
  })

  it('records a redirected page under where it landed', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/moved`] })
    await crawl(opts)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page?.finalUrl).toBe(`${server.url}/chain/1.html`)
    expect(page?.title).toBe('Chain 1')
  })

  it('writes a page whose path climbs with dot segments inside pages/', async () => {
    server = await startFixture()
    const base = await tempDir()
    const outDir = join(base, 'one', 'two', 'run')
    await crawl(await options({ seeds: [`${server.url}/..-/..-/..-/escape`], outDir }))
    const all = (await readdir(base, { recursive: true })).filter((f) => f.endsWith('.md'))
    expect(all).toHaveLength(1)
    expect(all[0]).toBe(join('one', 'two', 'run', 'pages', '-', '-', '-', 'escape.md'))
  })

  it('caps an endless run of query variants at 25 and records what it left out', async () => {
    server = await startFixture()
    const lines: string[] = []
    const result = await crawl(
      await options({
        seeds: [`${server.url}/trap?page=1`],
        level: 1000,
        log: (line) => lines.push(line),
      }),
    )
    expect(result.pages).toBe(25)
    expect(result.skipped).toEqual([
      {
        url: `${server.url}/trap?page=26`,
        reason: `query variant cap (25) for ${server.url}/trap`,
      },
    ])
    expect(lines.filter((line) => line.includes('query variants'))).toEqual([
      `note ${server.url}/trap: over 25 query variants, skipping the rest`,
    ])
  })

  it('stops adding pages at --max-pages', async () => {
    server = await startFixture()
    const result = await crawl(
      await options({ seeds: [`${server.url}/chain/0.html`], level: 3, maxPages: 2 }),
    )
    expect(result.pages).toBe(2)
    expect(result.capped).toBe(true)
  })

  it('spends no --max-pages slot on a link robots.txt rules out', async () => {
    server = await startFixture()
    const result = await crawl(
      await options({ seeds: [`${server.url}/robots-heavy.html`], level: 1, maxPages: 3 }),
    )
    expect(result.pages).toBe(3)
    expect(result.skipped.filter((s) => s.reason === 'disallowed by robots.txt')).toHaveLength(3)
  })

  it('gives a --max-pages slot back when a link redirects to a page already written', async () => {
    server = await startFixture()
    const result = await crawl(
      await options({ seeds: [`${server.url}/bounces.html`], level: 1, maxPages: 3 }),
    )
    expect(result.pages).toBe(3)
    expect(result.capped).toBe(true)
    expect(
      result.skipped.filter((s) => s.reason === 'duplicate of a page already written'),
    ).toHaveLength(2)
  })

  it('is not capped when every page fits once slots come back', async () => {
    server = await startFixture()
    const result = await crawl(
      await options({ seeds: [`${server.url}/bounces.html`], level: 1, maxPages: 4 }),
    )
    expect(result.pages).toBe(4)
    expect(result.capped).toBe(false)
  })

  it('decodes a windows-1252 page', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/latin1.html`] })
    await crawl(opts)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page?.text).toContain('Café crème – naïve façade')
  })

  it('writes Markdown with front matter and run.json', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/chain/0.html`], level: 1 })
    await crawl(opts)
    const markdown = await readFile(join(opts.outDir, 'pages', 'chain', '0.md'), 'utf8')
    expect(markdown).toMatch(/^---\nurl: ".*\/chain\/0\.html"\ntitle: "Chain 0"/)
    expect(markdown).toContain('This is page 0 of a chain')
    const run = JSON.parse(await readFile(join(opts.outDir, 'run.json'), 'utf8'))
    expect(run.counts.pages).toBe(2)
  })

  it("serves a second run's pages from the cache, asking only for robots.txt", async () => {
    server = await startFixture()
    const cacheDir = await tempDir()
    await crawl(await options({ seeds: [`${server.url}/chain/0.html`], level: 1, cacheDir }))
    const first = pagePaths(server).length
    const result = await crawl(
      await options({ seeds: [`${server.url}/chain/0.html`], level: 1, cacheDir }),
    )
    expect(result.pages).toBe(2)
    expect(pagePaths(server)).toHaveLength(first)
    expect(server.requests.filter((r) => r.path === '/robots.txt')).toHaveLength(2)
  })

  it('reads the cache once for each address, on a miss and on a hit', async () => {
    server = await startFixture()
    const cacheDir = await tempDir()
    const seed = `${server.url}/chain/0.html`
    const reads = vi.spyOn(DiskCache.prototype, 'get')
    // HTTP cache reads by address since the last call, then the count starts again.
    const readsByUrl = () => {
      const counts: Record<string, number> = {}
      for (const [namespace, url] of reads.mock.calls) {
        if (namespace === RESPONSES) counts[url] = (counts[url] ?? 0) + 1
      }
      reads.mockClear()
      return counts
    }
    const once = {
      [`${server.url}/robots.txt`]: 1,
      [seed]: 1,
      [`${server.url}/chain/1.html`]: 1,
    }
    try {
      await crawl(await options({ seeds: [seed], level: 1, cacheDir }))
      expect(readsByUrl()).toEqual(once)
      const result = await crawl(await options({ seeds: [seed], level: 1, cacheDir }))
      expect(result.pages).toBe(2)
      expect(readsByUrl()).toEqual(once)
    } finally {
      reads.mockRestore()
    }
  })

  it('notes a page body cut at the page byte cap', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/evidence.html`], maxPageBytes: 1024 })
    await crawl(opts)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page).toMatchObject({ via: 'http', error: null })
    expect(page?.notes).toContain('Page body was over 1024 bytes; only the first 1024 were kept.')
  })

  it('adds no cut note to a page body under the page byte cap', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/evidence.html`] })
    await crawl(opts)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page?.notes.filter((note) => note.startsWith('Page body was over'))).toEqual([])
  })
})

describe('revalidation', () => {
  it('asks with If-None-Match under --refresh and serves a 304 from the cache', async () => {
    server = await startFixture()
    const cacheDir = await tempDir()
    await crawl(await options({ seeds: [`${server.url}/etag.html`], cacheDir }))
    const opts = await options({ seeds: [`${server.url}/etag.html`], cacheDir, refresh: true })
    const result = await crawl(opts)
    expect(result.pages).toBe(1)
    const asked = server.requests.filter((r) => r.path === '/etag.html')
    expect(asked.map((r) => r.ifNoneMatch)).toEqual(['', '"r1"'])
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page).toMatchObject({ status: 200, cached: true })
    expect(page?.text).toContain('Revision 1 of a page')
  })

  it('asks with If-Modified-Since when the server sent a date and no ETag', async () => {
    const date = 'Mon, 01 Dec 2025 00:00:00 GMT'
    const asked: (string | undefined)[] = []
    const site = await serve((req, res) => {
      asked.push(req.headers['if-modified-since'])
      if (req.headers['if-modified-since'] === date) return res.writeHead(304).end()
      res.writeHead(200, { 'content-type': 'text/html', 'last-modified': date })
      res.end('<main><h1>Dated</h1><p>A page with a date and no ETag.</p></main>')
    })
    try {
      const seeds = [`${site.url}/dated`]
      const cacheDir = await tempDir()
      await crawl(await options({ seeds, cacheDir }))
      const opts = await options({ seeds, cacheDir, refresh: true })
      await crawl(opts)
      expect(asked).toEqual([undefined, date])
      const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
      expect(page).toMatchObject({ status: 200, cached: true })
    } finally {
      await site.close()
    }
  })

  it('replaces the cached page when the ETag has changed', async () => {
    server = await startFixture()
    const cacheDir = await tempDir()
    await crawl(await options({ seeds: [`${server.url}/etag.html`], cacheDir }))
    server.revision = 2
    const refreshed = await options({ seeds: [`${server.url}/etag.html`], cacheDir, refresh: true })
    await crawl(refreshed)
    const [fresh] = await jsonl<PageRecord>(join(refreshed.outDir, 'pages.jsonl'))
    expect(fresh).toMatchObject({ status: 200, cached: false })
    expect(fresh?.text).toContain('Revision 2 of a page')
    // A later run without --refresh reads the new copy from the cache and asks nothing.
    const later = await options({ seeds: [`${server.url}/etag.html`], cacheDir })
    await crawl(later)
    const [kept] = await jsonl<PageRecord>(join(later.outDir, 'pages.jsonl'))
    expect(kept).toMatchObject({ cached: true })
    expect(kept?.text).toContain('Revision 2 of a page')
    expect(server.hits('/etag.html')).toBe(2)
  })
})

describe('scope, skip and seeds', () => {
  let other: FixtureServer | undefined
  afterEach(async () => {
    await other?.close()
    other = undefined
  })

  /** Host name and path of every request but robots.txt, sorted. */
  const visited = (s: FixtureServer) =>
    s.requests
      .filter((r) => r.path !== '/robots.txt')
      .map((r) => `${r.host.split(':')[0]}${r.path}`)
      .sort()

  it.each([
    [
      'host',
      [
        'www.trawl.localhost/area/inside.html',
        'www.trawl.localhost/area/start.html',
        'www.trawl.localhost/chain/0.html',
      ],
    ],
    [
      'domain',
      [
        'docs.trawl.localhost/chain/1.html',
        'www.trawl.localhost/area/inside.html',
        'www.trawl.localhost/area/start.html',
        'www.trawl.localhost/chain/0.html',
      ],
    ],
    ['path', ['www.trawl.localhost/area/inside.html', 'www.trawl.localhost/area/start.html']],
  ] as const)('--scope %s follows exactly the links it covers', async (scope, expected) => {
    server = await startFixture()
    const seed = `http://www.trawl.localhost:${new URL(server.url).port}/area/start.html`
    const result = await crawl(await options({ seeds: [seed], level: 1, scope }))
    expect(visited(server)).toEqual(expected)
    expect(result.pages).toBe(expected.length)
  })

  it('--scope domain follows links on a start host that is an IP address', async () => {
    server = await startFixture()
    const seed = `${server.url}/area/start.html`
    const result = await crawl(await options({ seeds: [seed], level: 1, scope: 'domain' }))
    expect(visited(server)).toEqual([
      '127.0.0.1/area/inside.html',
      '127.0.0.1/area/start.html',
      '127.0.0.1/chain/0.html',
    ])
    expect(result.pages).toBe(3)
  })

  it('leaves out links that match --skip, but never a start page', async () => {
    server = await startFixture()
    const result = await crawl(
      await options({ seeds: [`${server.url}/area/start.html`], level: 1, skip: ['/area/*'] }),
    )
    expect(pagePaths(server).sort()).toEqual(['/area/start.html', '/chain/0.html'])
    expect(result.pages).toBe(2)
  })

  it('leaves links marked nofollow alone, and names each one it left out once', async () => {
    const pages: Record<string, string> = {
      '/': '<a href="/plain">p</a> <a rel="nofollow" href="/marked">m</a> <a rel="noopener nofollow" href="/marked.pdf">f</a> <a rel="nofollow" href="/both">b</a> <a rel="nofollow" href="https://elsewhere.test/">e</a> <a rel="nofollow" href="/marked.mp4">v</a>',
      '/plain':
        '<a rel="nofollow" href="/marked">m</a> <a rel="nofollow" href="/m%61rked">m</a> <a href="/both">b</a>',
    }
    const site = await serve((req, res) => {
      const path = String(req.url)
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(`<main><h1>${path}</h1><p>The page at ${path}.</p>${pages[path] ?? ''}</main>`)
    })
    try {
      const opts = await options({ seeds: [`${site.url}/`], level: 2 })
      const result = await crawl(opts)
      expect([...site.requests].sort()).toEqual(['/', '/both', '/plain', '/robots.txt'])
      const reason = 'the site marked the link nofollow'
      expect(result.skipped).toEqual([
        { url: `${site.url}/marked`, reason },
        { url: `${site.url}/marked.pdf`, reason },
      ])
      const run = JSON.parse(await readFile(join(opts.outDir, 'run.json'), 'utf8'))
      expect(run.skipped).toEqual(result.skipped)
      expect(run.counts.skipped).toBe(2)
      const [start] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
      expect(start?.links.slice(0, 2)).toEqual([
        { url: `${site.url}/plain`, text: 'p' },
        { url: `${site.url}/marked`, text: 'm', nofollow: true },
      ])
    } finally {
      await site.close()
    }
  })

  it('crawls each start page to the level, inside its own host, and each URL once', async () => {
    server = await startFixture()
    other = await startFixture()
    const opts = await options({
      seeds: [
        `${server.url}/chain/0.html`,
        `${other.url}/chain/2.html`,
        `${server.url}/chain/0.html#again`,
      ],
      level: 1,
    })
    const result = await crawl(opts)
    expect(result.pages).toBe(5)
    expect(pagePaths(server).sort()).toEqual(['/chain/0.html', '/chain/1.html'])
    expect(pagePaths(other).sort()).toEqual(['/chain/0.html', '/chain/2.html', '/chain/3.html'])
    const records = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    const otherDir = `pages/127.0.0.1-${new URL(other.url).port}`
    expect(records.map((record) => record.file).sort()).toEqual([
      `${otherDir}/chain/0.md`,
      `${otherDir}/chain/2.md`,
      `${otherDir}/chain/3.md`,
      'pages/chain/0.md',
      'pages/chain/1.md',
    ])
  })
})

describe('redirects', () => {
  let other: FixtureServer | undefined
  afterEach(async () => {
    await other?.close()
    other = undefined
  })

  it('checks robots.txt for where a redirect leads and leaves a disallowed target unrequested', async () => {
    server = await startFixture()
    const seed = `${server.url}/go-private`
    const result = await crawl(await options({ seeds: [seed] }))
    expect(pagePaths(server)).toEqual(['/go-private'])
    expect(result.skipped).toEqual([{ url: seed, reason: 'disallowed by robots.txt' }])
    expect(result.pages).toBe(0)
  })

  it('serves a cached redirect only while robots.txt still allows where it landed', async () => {
    server = await startFixture()
    const cacheDir = await tempDir()
    const seed = `${server.url}/go-private`
    const first = await crawl(await options({ seeds: [seed], cacheDir, ignoreRobots: true }))
    expect(first.pages).toBe(1)
    const second = await crawl(await options({ seeds: [seed], cacheDir }))
    expect(second.pages).toBe(0)
    expect(second.skipped).toEqual([{ url: seed, reason: 'disallowed by robots.txt' }])
    expect(server.hits('/go-private')).toBe(1)
    expect(server.hits('/private/landing.html')).toBe(1)
  })

  it('gives up on a redirect loop after 10 redirects, without retrying', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/loop-a`] })
    const result = await crawl(opts)
    expect(result.failed).toBe(1)
    expect(server.hits('/loop-a') + server.hits('/loop-b')).toBe(11)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page?.error).toBe('more than 10 redirects')
  })

  it('blocks the host that sent a challenge after a redirect, not the one that redirected', async () => {
    server = await startFixture()
    other = await startFixture({ type: 'challenge', vendor: 'vercel' })
    const seed = `${server.url}/redirect?to=${encodeURIComponent(`${other.url}/chain/0.html`)}`
    const result = await crawl(await options({ seeds: [seed] }))
    expect(other.requests.map((r) => r.path)).toEqual(['/robots.txt'])
    expect(result.blockedHosts).toEqual([
      expect.objectContaining({
        host: new URL(other.url).host,
        reason: 'Vercel Security Checkpoint',
      }),
    ])
  })

  it('follows a seed that redirects to another host and crawls its links there', async () => {
    server = await startFixture()
    other = await startFixture()
    const seed = `${server.url}/redirect?to=${encodeURIComponent(`${other.url}/chain/0.html`)}`
    const result = await crawl(await options({ seeds: [seed], level: 1 }))
    expect(result.pages).toBe(2)
    expect(other.requests.map((r) => r.path)).toEqual([
      '/robots.txt',
      '/chain/0.html',
      '/chain/1.html',
    ])
  })

  it('skips a linked page that redirects out of scope', async () => {
    server = await startFixture()
    other = await startFixture()
    const target = `${other.url}/chain/0.html`
    const result = await crawl(
      await options({
        seeds: [`${server.url}/away.html?to=${encodeURIComponent(target)}`],
        level: 1,
      }),
    )
    expect(result.pages).toBe(1)
    expect(result.skipped).toContainEqual({
      url: expect.stringContaining('/redirect?to='),
      reason: `redirected out of scope to ${target}`,
    })
    expect(other.requests.map((r) => r.path)).toEqual(['/robots.txt', '/chain/0.html'])
  })

  it('keeps a linked file that redirects to another host', async () => {
    server = await startFixture()
    other = await startFixture()
    const target = `${other.url}/docs/report.pdf`
    const result = await crawl(
      await options({
        seeds: [`${server.url}/away.html?to=${encodeURIComponent(target)}`],
        level: 1,
      }),
    )
    expect(result.files).toBe(1)
    expect(other.requests.map((r) => r.path)).toEqual(['/robots.txt', '/docs/report.pdf'])
  })

  it('applies --skip to where a redirect leads, for pages and files', async () => {
    server = await startFixture()
    const result = await crawl(
      await options({ seeds: [`${server.url}/skip-hops.html`], level: 1, skip: ['/tag/*'] }),
    )
    expect(pagePaths(server)).not.toContain('/tag/1.html')
    expect(pagePaths(server)).not.toContain('/tag/data.csv')
    expect(result.skipped.map((s) => s.reason).sort()).toEqual([
      `redirected to skipped ${server.url}/tag/1.html`,
      `redirected to skipped ${server.url}/tag/data.csv`,
    ])
  })

  it('serves a redirected page from the cache on the next run without asking again', async () => {
    server = await startFixture()
    const cacheDir = await tempDir()
    await crawl(await options({ seeds: [`${server.url}/moved`], cacheDir }))
    const opts = await options({ seeds: [`${server.url}/moved`], cacheDir })
    const result = await crawl(opts)
    expect(result.pages).toBe(1)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page).toMatchObject({ finalUrl: `${server.url}/chain/1.html`, cached: true })
    expect(server.hits('/moved')).toBe(1)
    expect(server.hits('/chain/1.html')).toBe(1)
  })
})

describe('private addresses', () => {
  // TEST-NET-1 (RFC 5737): a public address that routes nowhere, so a test that wrongly
  // connected to it would hang rather than reach anything.
  const PUBLIC = '192.0.2.10'

  /** DNS for these tests: `public.test` is public, and every other name fails. */
  const resolve = async (hostname: string) => {
    if (hostname === 'public.test') return [{ address: PUBLIC, family: 4 }]
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' })
  }

  /**
   * DNS rebinding: public for the seed check, loopback for every lookup after. The tests
   * use a name under .localhost, which the system resolves to this machine, so a request
   * that skipped the check would reach the fixture.
   */
  const rebinding = () => {
    let calls = 0
    return async () => [{ address: calls++ === 0 ? PUBLIC : '127.0.0.1', family: 4 }]
  }
  const rebound = (s: FixtureServer) =>
    `http://rebind.trawl.localhost:${new URL(s.url).port}/chain/0.html`

  /** A public start page, served from the cache so no request leaves, that shows `image`. */
  async function publicSeed(image: string) {
    const cacheDir = await tempDir()
    const seed = 'http://public.test/start.html'
    await new DiskCache(cacheDir).put(RESPONSES, {
      url: seed,
      finalUrl: seed,
      status: 200,
      headers: { 'content-type': 'text/html' },
      storedAt: new Date().toISOString(),
      body: Buffer.from(
        `<!doctype html><html lang="en"><head><title>Public</title></head><body><main><h1>Public</h1><p>A page on a public site that shows an image from another address.</p><img src="${image}" alt="Chart" width="400" height="300"></main></body></html>`,
      ),
    })
    return { seed, cacheDir }
  }

  it('does not fetch an image on a loopback address for a public page', async () => {
    server = await startFixture()
    const image = `${server.url}/img/chart.png`
    const { seed, cacheDir } = await publicSeed(image)
    const result = await crawl(
      await options({ seeds: [seed], cacheDir, ignoreRobots: true, resolve }),
    )
    expect(result.pages).toBe(1)
    expect(result.images).toBe(0)
    expect(result.skipped).toEqual([{ url: image, reason: 'private address (loopback)' }])
    expect(server.requests).toEqual([])
  })

  it('fetches that image with --allow-private', async () => {
    server = await startFixture()
    const { seed, cacheDir } = await publicSeed(`${server.url}/img/chart.png`)
    const result = await crawl(
      await options({ seeds: [seed], cacheDir, ignoreRobots: true, resolve, allowPrivate: true }),
    )
    expect(result.images).toBe(1)
    expect(server.hits('/img/chart.png')).toBe(1)
  })

  it('checks every redirect hop: a loopback page that redirects to link-local is skipped', async () => {
    server = await startFixture()
    const metadata = 'http://169.254.169.254/latest/meta-data/'
    const seed = `${server.url}/redirect?to=${encodeURIComponent(metadata)}`
    // One short attempt, so a regression fails fast on an address that does not answer.
    const result = await crawl(
      await options({ seeds: [seed], ignoreRobots: true, attempts: 1, timeoutMs: 2_000 }),
    )
    expect(result.skipped).toEqual([{ url: seed, reason: 'private address (link-local)' }])
    expect(result.seedFailed).toBe(true)
    // Only the redirect itself: robots.txt is ignored, and the hop was never sent.
    expect(server.requests).toHaveLength(1)
  })

  it('checks the address as it connects, so a name that resolves elsewhere later is refused', async () => {
    server = await startFixture()
    const seed = rebound(server)
    const result = await crawl(
      await options({ seeds: [seed], ignoreRobots: true, resolve: rebinding() }),
    )
    expect(result.skipped).toEqual([{ url: seed, reason: 'private address (loopback)' }])
    expect(result.seedFailed).toBe(true)
    expect(server.requests).toEqual([])
  })

  it('checks the address of robots.txt too, and reads a refused one as unreachable', async () => {
    server = await startFixture()
    const seed = rebound(server)
    const result = await crawl(await options({ seeds: [seed], resolve: rebinding() }))
    expect(result.skipped).toEqual([{ url: seed, reason: 'disallowed by robots.txt' }])
    expect(server.requests).toEqual([])
  })

  it('does not open a page on a refused address in the browser', async () => {
    const seed = 'http://rebind.trawl.localhost/'
    let calls = 0
    const renderer = async (): Promise<Renderer> => ({
      render: async () => {
        calls++
        throw new Error('rendered a refused address')
      },
      fetchBytes: async () => {
        calls++
        throw new Error('downloaded a refused address')
      },
      close: async () => {},
    })
    const result = await crawl(
      await options({
        seeds: [seed],
        browser: true,
        ignoreRobots: true,
        resolve: rebinding(),
        renderer,
      }),
    )
    expect(calls).toBe(0)
    expect(result.skipped).toEqual([{ url: seed, reason: 'private address (loopback)' }])
  })
})

describe('tables', () => {
  it('reads values drawn as SVG icons and merges tables that share a header', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/evidence.html`] })
    await crawl(opts)
    const csv = await readFile(
      join(opts.outDir, 'tables', 'health-outcome-grade-effect.csv'),
      'utf8',
    )
    expect(csv.trim().split('\n')).toEqual([
      'page,heading,caption,Health Outcome,Grade,Effect',
      `${server.url}/evidence.html,Ashwagandha > Stress,,Cortisol,A,Strong decrease`,
      `${server.url}/evidence.html,Ashwagandha > Stress,,Stress Signs and Symptoms,C,Notable decrease`,
      `${server.url}/evidence.html,Ashwagandha > Sleep,,Sleep Quality,B,Slight increase`,
    ])
  })

  it('repeats a value that spans rows', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/evidence.html`] })
    await crawl(opts)
    const csv = await readFile(join(opts.outDir, 'tables', 'agent-level-of-evidence.csv'), 'utf8')
    expect(csv).toContain(',Sedatives,Possible')
    expect(csv).toContain(',Sedatives,Likely')
  })
})

describe('app shells', () => {
  it('hands an empty app shell to the browser and remembers the host', async () => {
    server = await startFixture()
    const cacheDir = await tempDir()
    const calls: string[] = []
    const renderer: Renderer = {
      async render(url) {
        calls.push(url)
        return {
          status: 200,
          finalUrl: url,
          html: '<!doctype html><html><body><main><h1>Rendered by script</h1><p>This paragraph only exists after the page script runs, so a plain fetch would miss it entirely.</p></main></body></html>',
          screenshots: [],
        }
      },
      async fetchBytes() {
        return { status: 404, headers: {}, body: Buffer.alloc(0) }
      },
      async close() {},
    }
    const opts = await options({
      seeds: [`${server.url}/app-shell.html`],
      cacheDir,
      renderer: async () => renderer,
    })
    await crawl(opts)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(calls).toEqual([`${server.url}/app-shell.html`])
    expect(page?.via).toBe('browser')
    expect(page?.text).toContain('only exists after the page script runs')
    const memory = JSON.parse(await readFile(join(cacheDir, 'hosts.json'), 'utf8'))
    expect(memory.render).toEqual([new URL(server.url).host])
  })

  it('skips a redirect to a page already written before extracting or rendering it', async () => {
    // An app shell that links to an address redirecting back to it.
    const site = createServer((req, res) => {
      if (req.url === '/bounce') {
        res.writeHead(302, { location: '/shell' })
        res.end()
      } else if (req.url === '/shell') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end(
          '<!doctype html><html><head><title>Shell</title></head><body><div id="root"></div><a href="/bounce">again</a></body></html>',
        )
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    const shell = `http://127.0.0.1:${(site.address() as AddressInfo).port}/shell`
    const calls: string[] = []
    // Every render fails, so the shell is written from HTTP and its host is not remembered.
    const renderer: Renderer = {
      async render(url) {
        calls.push(url)
        return { status: 404, finalUrl: url, html: '', screenshots: [] }
      },
      async fetchBytes() {
        return { status: 404, headers: {}, body: Buffer.alloc(0) }
      },
      async close() {},
    }
    try {
      const result = await crawl(
        await options({ seeds: [shell], level: 1, renderer: async () => renderer }),
      )
      expect(result.pages).toBe(1)
      expect(result.skipped).toEqual([
        { url: shell.replace('/shell', '/bounce'), reason: 'duplicate of a page already written' },
      ])
      expect(calls).toEqual([shell])
    } finally {
      site.closeAllConnections()
      await new Promise<void>((resolve) => site.close(() => resolve()))
    }
  })
})

describe('browser tier', () => {
  const SEED = 'https://example.test/page'
  const READY =
    '<!doctype html><html lang="en"><head><title>Rendered</title></head><body><main><h1>Rendered</h1><p>This text came from the browser, long enough for the extractor to keep it as the main content.</p></main></body></html>'

  /**
   * A stand-in for Chrome that answers render number `call` (from 1) with `answer`, over a
   * 200 page, and serves `robots` as robots.txt (404 when empty). No network is used.
   */
  function fake(
    answer: (url: string, call: number) => Partial<RenderResult>,
    robots = '',
    downloadType = 'image/png',
  ) {
    const calls: { url: string; at: number }[] = []
    const downloads: string[] = []
    const renderer: Renderer = {
      async render(url) {
        calls.push({ url, at: Date.now() })
        const base = { status: 200, finalUrl: url, html: READY, screenshots: [] }
        return { ...base, ...answer(url, calls.length) }
      },
      async fetchBytes(url): Promise<FetchedBytes> {
        if (url.endsWith('/robots.txt')) {
          return { status: robots ? 200 : 404, headers: {}, body: Buffer.from(robots) }
        }
        downloads.push(url)
        return {
          status: 200,
          headers: { 'content-type': downloadType },
          body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        }
      },
      async close() {},
    }
    return { calls, downloads, renderer: async () => renderer }
  }

  afterEach(() => {
    delete process.env.TRAWL_PROFILES_DIR
  })

  it('records the browser User-Agent in run.json, not the HTTP one', async () => {
    const { renderer } = fake(() => ({}))
    const withUserAgent = async (): Promise<Renderer> => ({
      ...(await renderer()),
      userAgent: 'Mozilla/5.0 Chrome/999.0',
    })
    const opts = await options({ seeds: [SEED], browser: true, renderer: withUserAgent })
    await crawl(opts)
    const run = JSON.parse(await readFile(join(opts.outDir, 'run.json'), 'utf8'))
    expect(run.options.userAgent).toBe('Mozilla/5.0 Chrome/999.0')
  })

  it('downloads a linked image through the browser, not HTTP', async () => {
    const html = READY.replace(
      '</main>',
      '<img src="https://example.test/img/chart.png" alt="Chart" width="400" height="300"></main>',
    )
    const { downloads, renderer } = fake((url) => (url === SEED ? { html } : {}))
    const result = await crawl(await options({ seeds: [SEED], browser: true, renderer }))
    expect(result.images).toBe(1)
    expect(downloads).toEqual(['https://example.test/img/chart.png'])
  })

  it('downloads a start page that names a file instead of rendering it', async () => {
    server = await startFixture()
    const { downloads, renderer } = fake(() => ({}), '', 'application/pdf')
    const opts = await options({
      seeds: [`${server.url}/docs/report.pdf`],
      browser: true,
      renderer,
    })
    const result = await crawl(opts)
    expect(downloads).toEqual([`${server.url}/docs/report.pdf`])
    expect(result).toMatchObject({ pages: 0, files: 1 })
    const files = await jsonl<{ url: string; kind: string }>(join(opts.outDir, 'files.jsonl'))
    expect(files).toEqual([
      expect.objectContaining({ url: `${server.url}/docs/report.pdf`, kind: 'files' }),
    ])
  })

  it('refuses a profile for a start page outside its sites, before opening Chrome', async () => {
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    await recordSite('work', 'https://other.test/login')
    const { calls, renderer } = fake(() => ({}))
    let opened = 0
    const opts = await options({
      seeds: [SEED],
      browser: true,
      profile: 'work',
      renderer: () => {
        opened++
        return renderer()
      },
    })
    await expect(crawl(opts)).rejects.toThrow(
      'Profile "work" is signed in to https://other.test, not https://example.test.',
    )
    expect(opened).toBe(0)
    expect(calls).toEqual([])
    const anySite = await crawl({ ...opts, profileAnySite: true })
    expect(anySite.pages).toBe(1)
    expect(calls.map((call) => call.url)).toEqual([SEED])
  })

  it('leaves sign-out, delete and unsubscribe links alone with a profile', async () => {
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    await recordSite('work', SEED)
    const links = ['/logout', '/auth/signout?next=/', '/account/delete', '/list/unsubscribe?id=1']
    const anchors = [...links, '/reports'].map((href) => `<a href="${href}">${href}</a>`).join('')
    const marked = ['/sign-out', '/help'].map((href) => `<a rel="nofollow" href="${href}">x</a>`)
    const html = READY.replace('</main>', `${anchors}${marked.join('')}</main>`)

    const signedIn = fake((url) => (url === SEED ? { html } : {}))
    const opts = await options({
      seeds: [SEED],
      level: 1,
      browser: true,
      profile: 'work',
      renderer: signedIn.renderer,
    })
    await crawl(opts)
    expect(signedIn.calls.map((call) => call.url)).toEqual([SEED, 'https://example.test/reports'])
    const run = JSON.parse(await readFile(join(opts.outDir, 'run.json'), 'utf8'))
    expect(run.options.skip).toEqual(PROFILE_SKIP)
    // A sign-out link that the site marked nofollow is listed once, as without the mark.
    expect(run.skipped).toEqual([
      ...[...links, '/sign-out'].map((href) => ({
        url: `https://example.test${href}`,
        reason: COULD_ACT,
      })),
      { url: 'https://example.test/help', reason: 'the site marked the link nofollow' },
    ])

    // Without a profile the same links are followed.
    const plain = fake((url) => (url === SEED ? { html } : {}))
    await crawl(await options({ seeds: [SEED], level: 1, browser: true, renderer: plain.renderer }))
    expect(plain.calls.map((call) => call.url)).toContain('https://example.test/logout')
  })

  it('lists once each link, image and file it left alone with a profile, and no other', async () => {
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    await recordSite('work', SEED)
    const anchors = (hrefs: string[]) => hrefs.map((href) => `<a href="${href}">x</a>`).join('')
    const body = (inside: string) => READY.replace('</main>', `${inside}</main>`)
    const first = [
      '/next',
      '/log%20out',
      '/log%20out#top',
      '/files/delete.pdf',
      '/search?q=delete',
      // Not listed: out of scope, an excluded kind, and the author's own --skip.
      'https://elsewhere.test/logout',
      '/delete.mp4',
      '/own/logout',
    ]
    const picture = '<img src="/img/icon-delete.png" alt="A bin" width="300" height="200">'
    const pages: Record<string, string> = {
      [SEED]: body(anchors(first) + picture),
      // Deeper than --level, but for the picture, which belongs to this page.
      'https://example.test/next': body(anchors(['/log%20out', '/deeper/logout']) + picture),
    }
    const { calls, downloads, renderer } = fake((url) => (pages[url] ? { html: pages[url] } : {}))
    const opts = await options({
      seeds: [SEED],
      level: 1,
      browser: true,
      profile: 'work',
      skip: ['/own/*'],
      renderer,
    })
    const result = await crawl(opts)
    expect(calls.map((call) => call.url).sort()).toEqual([
      'https://example.test/next',
      SEED,
      'https://example.test/search?q=delete',
    ])
    expect(downloads).toEqual([])
    expect(result.skipped.filter((left) => left.reason === COULD_ACT)).toEqual(
      ['/img/icon-delete.png', '/log%20out', '/files/delete.pdf'].map((path) => ({
        url: `https://example.test${path}`,
        reason: COULD_ACT,
      })),
    )
    expect(JSON.stringify(result.skipped)).not.toMatch(/elsewhere|mp4|own|deeper/)
  })

  it('follows no redirect to a sign-out address with a profile, for pages and files', async () => {
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    await recordSite('work', SEED)
    const moves: Record<string, string> = {
      '/a': '/log%20out',
      // What only the address as written says, and Chrome would open.
      '/b': '/app#/logout',
      '/c': '/app?utm_term=delete',
      '/d.csv': '/files/log+off.csv',
    }
    const anchors = Object.keys(moves).map((href) => `<a href="${href}">x</a>`)
    const html = READY.replace('</main>', `${anchors.join('')}</main>`)
    const { calls, renderer } = fake((url) => {
      if (url === SEED) return { html }
      return { status: 302, redirect: moves[new URL(url).pathname] }
    })
    const chrome = await renderer()
    const files: string[] = []
    const fetchBytes: Renderer['fetchBytes'] = async (url, limits) => {
      const { pathname } = new URL(url)
      if (pathname === '/robots.txt') return chrome.fetchBytes(url, limits)
      files.push(pathname)
      return { status: 302, headers: { location: moves[pathname] ?? '' }, body: Buffer.alloc(0) }
    }
    const opts = await options({
      seeds: [SEED],
      level: 1,
      browser: true,
      profile: 'work',
      renderer: async () => ({ ...chrome, fetchBytes }),
    })
    const { skipped } = await crawl(opts)
    const asked = calls.map((call) => new URL(call.url).pathname).sort()
    expect(asked).toEqual(['/a', '/b', '/c', '/page'])
    expect(files).toEqual(['/d.csv'])
    expect(skipped.sort((a, b) => (a.url < b.url ? -1 : 1))).toEqual(
      Object.entries(moves).map(([from, to]) => ({
        url: `https://example.test${from}`,
        reason: `redirected to skipped https://example.test${to}: ${COULD_ACT}`,
      })),
    )
  })

  it('renders with a profile only on its sites, unless --profile-any-site', async () => {
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    await recordSite('work', SEED)
    const links = [
      'https://example.test/reports',
      'https://docs.example.test/guide',
      'http://example.test/plain',
    ]
    const anchors = links.map((href) => `<a href="${href}">${href}</a>`).join('')
    const html = READY.replace('</main>', `${anchors}</main>`)
    const settings = { seeds: [SEED], level: 1, scope: 'domain' as const, browser: true }

    const signedIn = fake((url) => (url === SEED ? { html } : {}))
    const result = await crawl(
      await options({ ...settings, profile: 'work', renderer: signedIn.renderer }),
    )
    expect(signedIn.calls.map((call) => call.url)).toEqual([SEED, 'https://example.test/reports'])
    const reason = 'outside the sites of profile "work"'
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { url: 'https://docs.example.test/guide', reason },
        { url: 'http://example.test/plain', reason },
      ]),
    )
    expect(result.pages).toBe(2)

    // --profile-any-site lifts the binding for linked pages as it does for start pages.
    const anySite = fake((url) => (url === SEED ? { html } : {}))
    await crawl(
      await options({
        ...settings,
        profile: 'work',
        profileAnySite: true,
        renderer: anySite.renderer,
      }),
    )
    expect(anySite.calls.map((call) => call.url).sort()).toEqual([SEED, ...links].sort())
  })

  it('downloads files outside a profile’s sites in a Chrome without it, unless --profile-any-site', async () => {
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    await recordSite('work', SEED)
    const own = 'https://example.test/data/own.csv'
    const elsewhere = ['https://files.test/table.csv', 'http://example.test/plain.csv']
    const inside = 'http://10.0.0.1/inside.csv'
    const anchors = [own, ...elsewhere, inside].map((href) => `<a href="${href}">${href}</a>`)
    const html = READY.replace('</main>', `${anchors.join('')}</main>`)

    // Each Chrome the run opens, by profile, with every URL asked of it and whether it closed.
    const run = async (profileAnySite: boolean) => {
      const opened = new Map<string | null, { urls: string[]; closed: number }>()
      const result = await crawl(
        await options({
          seeds: [SEED],
          level: 1,
          browser: true,
          profile: 'work',
          profileAnySite,
          resolve: async () => [{ address: '93.184.216.34', family: 4 }],
          renderer: async (profile) => {
            expect(opened.has(profile)).toBe(false)
            const chrome = { urls: [] as string[], closed: 0 }
            opened.set(profile, chrome)
            const inner = await fake(() => ({ html }), '', 'text/csv').renderer()
            return {
              render: inner.render,
              async fetchBytes(url, limits) {
                chrome.urls.push(url)
                return inner.fetchBytes(url, limits)
              },
              async close() {
                chrome.closed++
              },
            }
          },
        }),
      )
      const urls = (profile: string | null) => opened.get(profile)?.urls.sort()
      expect([...opened.values()].every((chrome) => chrome.closed === 1)).toBe(true)
      expect(result.files).toBe(3)
      expect(result.skipped).toEqual([
        { url: inside, reason: expect.stringContaining('private address') },
      ])
      return { signedIn: urls('work'), signedOut: urls(null) }
    }

    const robots = elsewhere.map((url) => new URL('/robots.txt', url).href)
    expect(await run(false)).toEqual({
      signedIn: ['https://example.test/robots.txt', own].sort(),
      signedOut: [...elsewhere, ...robots].sort(),
    })
    expect(await run(true)).toEqual({
      signedIn: ['https://example.test/robots.txt', own, ...elsewhere, ...robots].sort(),
      signedOut: undefined,
    })
  })

  it('counts chart screenshots against --max-bytes', async () => {
    const shot = (fill: number) => ({
      kind: 'canvas' as const,
      png: Buffer.alloc(1000, fill),
      width: 100,
      height: 50,
      label: '',
    })
    const { renderer } = fake(() => ({ screenshots: [shot(1), shot(2)] }))
    const result = await crawl(
      await options({
        seeds: [SEED],
        browser: true,
        screenshots: true,
        maxBytes: 1500,
        renderer,
      }),
    )
    expect(result.images).toBe(1)
    expect(result.leafCapped).toBe('--max-bytes')
    expect(result.skipped).toContainEqual({
      url: `${SEED}#canvas-2`,
      reason: '--max-bytes (1500 bytes) reached',
    })
  })

  it('retries a 503 from the browser after backing off, then writes the page', async () => {
    const { calls, renderer } = fake((_, call) => (call === 1 ? { status: 503, html: 'busy' } : {}))
    const result = await crawl(
      await options({ seeds: [SEED], browser: true, backoffMs: 400, renderer }),
    )
    expect(result.pages).toBe(1)
    expect(calls).toHaveLength(2)
    // Backoff with jitter: attempt 1 waits 300–500 ms.
    expect((calls[1]?.at ?? 0) - (calls[0]?.at ?? 0)).toBeGreaterThanOrEqual(290)
  })

  it('stops a host whose Retry-After from the browser is longer than the limit', async () => {
    const { calls, renderer } = fake(() => ({
      status: 429,
      html: 'slow down',
      headers: { 'retry-after': '3600' },
    }))
    const result = await crawl(await options({ seeds: [SEED], browser: true, renderer }))
    expect(calls).toHaveLength(1)
    expect(result.blockedHosts).toEqual([
      expect.objectContaining({ host: 'example.test', reason: expect.stringMatching(/3600 s/) }),
    ])
  })

  it('stops a host whose browser response carries a challenge header', async () => {
    const { calls, renderer } = fake(() => ({
      status: 403,
      html: '<html><body>Checking your browser</body></html>',
      headers: { 'cf-mitigated': 'challenge' },
    }))
    const result = await crawl(await options({ seeds: [SEED], browser: true, renderer }))
    expect(calls).toHaveLength(1)
    expect(result.blockedHosts).toEqual([
      expect.objectContaining({ host: 'example.test', reason: 'Cloudflare challenge' }),
    ])
  })

  it('does not render for a host stopped while its robots.txt loaded', async () => {
    const { calls, renderer } = fake(() => ({}), 'User-agent: *\nCrawl-delay: 3600\n')
    const result = await crawl(await options({ seeds: [SEED], browser: true, renderer }))
    expect(calls).toHaveLength(0)
    expect(result.skipped).toContainEqual({
      url: SEED,
      reason: expect.stringMatching(/^host stopped: Crawl-delay of 3600 s/),
    })
  })

  it('cuts rendered HTML at the page byte cap and notes it', async () => {
    const filler = `<p>${'word '.repeat(2000)}</p>`
    const { renderer } = fake(() => ({ html: READY.replace('</main>', `${filler}</main>`) }))
    const opts = await options({ seeds: [SEED], browser: true, maxPageBytes: 4096, renderer })
    await crawl(opts)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page?.notes).toContainEqual(expect.stringMatching(/over 4096 bytes/))
    expect(page?.text.length ?? Infinity).toBeLessThan(4096)
  })

  it('records a rendered page under its normalised final URL', async () => {
    const { renderer } = fake((url) => ({ finalUrl: `${url}?utm_source=feed#access_token=abc` }))
    const opts = await options({ seeds: [SEED], browser: true, renderer })
    await crawl(opts)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page?.finalUrl).toBe(SEED)
  })

  it('keeps the notes the browser reports, such as a failed screenshot', async () => {
    const note = 'A chart screenshot failed and was skipped: element is not attached'
    const { renderer } = fake(() => ({ notes: [note] }))
    const opts = await options({ seeds: [SEED], browser: true, renderer })
    await crawl(opts)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page?.notes).toContain(note)
  })

  it('keeps the HTTP page and forgets the host when the app-shell render is a 404', async () => {
    server = await startFixture()
    const cacheDir = await tempDir()
    const lines: string[] = []
    const { calls, renderer } = fake(() => ({
      status: 404,
      html: '<html><body><h1>Not found</h1></body></html>',
    }))
    const opts = await options({
      seeds: [`${server.url}/app-shell.html`],
      cacheDir,
      renderer,
      log: (line) => lines.push(line),
    })
    await crawl(opts)
    expect(calls).toHaveLength(1)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page).toMatchObject({ status: 200, via: 'http' })
    expect(lines).toContainEqual(
      expect.stringMatching(/looks like an app shell, render failed: HTTP 404/),
    )
    const memory = await readFile(join(cacheDir, 'hosts.json'), 'utf8').catch(() => null)
    expect(memory).toBeNull()
  })

  it('holds a render already waiting for the host through a Retry-After pause', async () => {
    const { calls, renderer } = fake((_, call) =>
      call === 1 ? { status: 503, html: 'busy', headers: { 'retry-after': '1' } } : {},
    )
    // Each render takes 100 ms, so the second start page is already waiting for the slot
    // when the first one's 503 comes back.
    const slow = async (): Promise<Renderer> => {
      const inner = await renderer()
      return {
        ...inner,
        async render(url, renderOptions) {
          await new Promise((resolve) => setTimeout(resolve, 100))
          return inner.render(url, renderOptions)
        },
      }
    }
    const second = 'https://example.test/second'
    const result = await crawl(
      await options({ seeds: [SEED, second], browser: true, concurrency: 1, renderer: slow }),
    )
    expect(result.pages).toBe(2)
    // Either start page may take the slot first; the one that gets the 503 is rendered twice.
    expect(calls).toHaveLength(3)
    expect(new Set(calls.map((call) => call.url))).toEqual(new Set([SEED, second]))
    // Every render after the 503 waits out its Retry-After: 1, the queued one included.
    const [first, ...rest] = calls
    for (const call of rest) {
      expect(call.at - (first?.at ?? 0)).toBeGreaterThanOrEqual(950)
    }
  })

  it('skips a linked page whose render lands out of scope', async () => {
    const html = READY.replace('</main>', '<a href="/out">out</a></main>')
    const { calls, renderer } = fake((url) => {
      if (url === SEED) return { html }
      if (url === 'https://example.test/out') return { finalUrl: 'https://elsewhere.test/landing' }
      return {}
    })
    const opts = await options({ seeds: [SEED], level: 1, browser: true, renderer })
    const result = await crawl(opts)
    expect(calls.map((call) => call.url)).toEqual([SEED, 'https://example.test/out'])
    expect(result.pages).toBe(1)
    expect(result.skipped).toContainEqual({
      url: 'https://example.test/out',
      reason: 'redirected out of scope to https://elsewhere.test/landing',
    })
    const pages = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(pages.map((page) => page.finalUrl)).toEqual([SEED])
  })

  it('applies --skip to where the render of a linked page lands', async () => {
    const html = READY.replace('</main>', '<a href="/out">out</a></main>')
    const { renderer } = fake((url) => {
      if (url === SEED) return { html }
      if (url === 'https://example.test/out') return { finalUrl: 'https://example.test/tag/1' }
      return {}
    })
    const result = await crawl(
      await options({ seeds: [SEED], level: 1, browser: true, skip: ['/tag/*'], renderer }),
    )
    expect(result.pages).toBe(1)
    expect(result.skipped).toContainEqual({
      url: 'https://example.test/out',
      reason: 'redirected to skipped https://example.test/tag/1',
    })
  })

  it('follows a seed whose render lands on another host and crawls its links there', async () => {
    const html = READY.replace('</main>', '<a href="/next">next</a></main>')
    const lines: string[] = []
    const { calls, renderer } = fake((url) =>
      url === SEED ? { html, finalUrl: 'https://elsewhere.test/home' } : {},
    )
    const result = await crawl(
      await options({
        seeds: [SEED],
        level: 1,
        browser: true,
        renderer,
        log: (line) => lines.push(line),
      }),
    )
    expect(result.pages).toBe(2)
    expect(calls.map((call) => call.url)).toEqual([SEED, 'https://elsewhere.test/next'])
    expect(lines).toContain(
      `note ${SEED}: redirected to https://elsewhere.test/home; following its links there`,
    )
  })

  it('keeps the scope of a profile seed whose render lands on another host', async () => {
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    await recordSite('work', SEED)
    const html = READY.replace('</main>', '<a href="/next">next</a></main>')
    const lines: string[] = []
    const { calls, renderer } = fake((url) =>
      url === SEED ? { html, finalUrl: 'https://elsewhere.test/home' } : {},
    )
    const result = await crawl(
      await options({
        seeds: [SEED],
        level: 1,
        browser: true,
        profile: 'work',
        renderer,
        log: (line) => lines.push(line),
      }),
    )
    expect(result.pages).toBe(1)
    expect(calls.map((call) => call.url)).toEqual([SEED])
    expect(lines).toContain(
      `note ${SEED}: redirected to https://elsewhere.test/home; with a profile, links stay in the start page's scope`,
    )
  })

  it('skips a linked app shell whose render lands out of scope', async () => {
    server = await startFixture()
    const { calls, renderer } = fake(() => ({ finalUrl: 'https://elsewhere.test/landing' }))
    const opts = await options({
      seeds: [`${server.url}/away.html?to=${encodeURIComponent('/app-shell.html')}`],
      level: 1,
      renderer,
    })
    const result = await crawl(opts)
    const shell = `${server.url}/redirect?to=${encodeURIComponent('/app-shell.html')}`
    expect(calls.map((call) => call.url)).toEqual([shell])
    expect(result.pages).toBe(1)
    expect(result.skipped).toContainEqual({
      url: shell,
      reason: 'redirected out of scope to https://elsewhere.test/landing',
    })
    const pages = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(pages.map((page) => page.via)).toEqual(['http'])
  })

  it('follows a seed whose app shell renders onto another host and crawls its links there', async () => {
    server = await startFixture()
    // A sibling host on the same server, so the linked page is there to fetch over HTTP.
    const sibling = `http://docs.trawl.localhost:${new URL(server.url).port}`
    const html = READY.replace('</main>', '<a href="/chain/1.html">next</a></main>')
    const seed = `${server.url}/app-shell.html`
    const { calls, renderer } = fake(() => ({ html, finalUrl: `${sibling}/home` }))
    const opts = await options({ seeds: [seed], level: 1, renderer })
    await crawl(opts)
    const pages = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(calls.map((call) => call.url)).toEqual([seed])
    expect(pages.map((page) => [page.finalUrl, page.via])).toEqual([
      [`${sibling}/home`, 'browser'],
      [`${sibling}/chain/1.html`, 'http'],
    ])
  })

  it('drops the HTTP cut note when an app shell is rendered instead', async () => {
    server = await startFixture()
    const { calls, renderer } = fake(() => ({}))
    const opts = await options({
      seeds: [`${server.url}/app-shell.html`],
      maxPageBytes: 300,
      renderer,
    })
    await crawl(opts)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(calls).toHaveLength(1)
    expect(page?.via).toBe('browser')
    expect(page?.notes.filter((note) => note.startsWith('Page body was over'))).toEqual([])
  })
})

describe('failures', () => {
  it('counts a start page that answers 404 as failed, and still crawls the other start page', async () => {
    server = await startFixture()
    const missing = `${server.url}/missing.html`
    const opts = await options({ seeds: [missing, `${server.url}/chain/0.html`] })
    const result = await crawl(opts)
    expect(result).toMatchObject({ pages: 1, failed: 1, seedFailed: true })
    const records = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(records.find((record) => record.url === missing)).toMatchObject({
      status: 404,
      error: 'HTTP 404',
      file: null,
    })
  })

  it('counts a start page whose browser cannot launch as failed', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/chain/0.html`], browser: true })
    const result = await crawl(opts)
    expect(result.seedFailed).toBe(true)
    expect(result.failed).toBe(1)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page?.error).toMatch(/no browser in this test/)
  })

  it('counts the same failure the same way with --ignore-robots', async () => {
    server = await startFixture()
    const result = await crawl(
      await options({ seeds: [`${server.url}/chain/0.html`], browser: true, ignoreRobots: true }),
    )
    expect(result.seedFailed).toBe(true)
    expect(result.failed).toBe(1)
  })

  it('counts a start page that cannot be written as failed', async () => {
    const outDir = await tempDir()
    const site = await serve((_req, res) => {
      // A file where the pages/ folder should be makes writing the page throw. It comes after the
      // run has claimed its folder, which would be refused with it.
      void writeFile(join(outDir, 'pages'), 'not a directory').then(() => {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<main><h1>Page</h1><p>Text.</p></main>')
      })
    })
    const opts = await options({ seeds: [`${site.url}/`], outDir })
    const result = await crawl(opts).finally(site.close)
    expect(result.seedFailed).toBe(true)
    expect(result.failed).toBe(1)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page?.error).toMatch(/ENOTDIR|EEXIST/)
  })
})

describe('retries', () => {
  /** A local server that answers each request with `answer(path, hit)`; `hit` counts from 1. */
  async function scripted(
    answer: (path: string, hit: number) => { status: number; headers?: Record<string, string> },
  ) {
    const log: { path: string; at: number }[] = []
    const site = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://scripted').pathname
      log.push({ path, at: Date.now() })
      const { status, headers = {} } = answer(path, log.filter((r) => r.path === path).length)
      res.writeHead(status, { 'content-type': 'text/html', ...headers })
      res.end(
        status === 200
          ? '<!doctype html><html lang="en"><head><title>Ready</title></head><body><main><h1>Ready</h1><p>Answered at last, once the server had stopped being busy.</p></main></body></html>'
          : 'busy',
      )
    })
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    const { port } = site.address() as AddressInfo
    return {
      url: `http://127.0.0.1:${port}`,
      times: (path: string) => log.filter((r) => r.path === path).map((r) => r.at),
      close: () =>
        new Promise<void>((resolve) => {
          site.closeAllConnections()
          site.close(() => resolve())
        }),
    }
  }

  it('backs off even when Retry-After says 0', async () => {
    const site = await scripted((path, hit) => {
      if (path !== '/busy') return { status: 404 }
      return hit <= 2 ? { status: 503, headers: { 'retry-after': '0' } } : { status: 200 }
    })
    try {
      const result = await crawl(await options({ seeds: [`${site.url}/busy`], backoffMs: 400 }))
      expect(result.pages).toBe(1)
      const [first = 0, second = 0, third = 0] = site.times('/busy')
      expect(site.times('/busy')).toHaveLength(3)
      // Backoff with jitter: attempt 1 waits 300–500 ms, attempt 2 waits 600–1000 ms.
      expect(second - first).toBeGreaterThanOrEqual(290)
      expect(third - second).toBeGreaterThanOrEqual(590)
    } finally {
      await site.close()
    }
  })

  it('does not sleep after the last attempt', async () => {
    const site = await scripted(() => ({ status: 404 }))
    const url = `${site.url}/gone`
    await site.close()
    const started = Date.now()
    const result = await crawl(
      await options({ seeds: [url], ignoreRobots: true, attempts: 1, backoffMs: 1_000 }),
    )
    expect(result.seedFailed).toBe(true)
    // A sleep after the only attempt would take 750–1250 ms.
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('does not pause the host after the last attempt', async () => {
    const site = await scripted((path) => {
      if (path === '/a') return { status: 503 }
      return path === '/b' ? { status: 200 } : { status: 404 }
    })
    try {
      // Fetcher directly, one request after the other: in a crawl, a request already waiting
      // for the slot can start before the pause is set, which would hide it.
      const fetcher = new Fetcher({
        hosts: new Hosts({ concurrency: 1, delayMs: 0 }),
        cache: null,
        userAgent: 'test-agent/0',
        timeoutMs: 10_000,
        refresh: false,
        ignoreRobots: true,
        backoffMs: 1_000,
        maxRetryAfterMs: 5_000,
        attempts: 1,
        renderer: () => Promise.reject(new Error('no browser in this test')),
        runningRenderer: () => null,
      })
      const first = await fetcher.get(`${site.url}/a`, { maxBytes: 1024 * 1024 })
      expect(first).toMatchObject({ type: 'failed', status: 503 })
      const started = Date.now()
      const second = await fetcher.get(`${site.url}/b`, { maxBytes: 1024 * 1024 })
      expect(second.type).toBe('ok')
      // A pause after /a's only attempt would hold /b back 750–1250 ms.
      expect(Date.now() - started).toBeLessThan(500)
    } finally {
      await site.close()
    }
  })

  it('does not retry a host whose name does not resolve', async () => {
    const lines: string[] = []
    const started = Date.now()
    const result = await crawl(
      await options({
        seeds: ['http://does-not-exist.invalid/'],
        ignoreRobots: true,
        attempts: 2,
        backoffMs: 1_000,
        log: (line) => lines.push(line),
      }),
    )
    expect(result.seedFailed).toBe(true)
    expect(lines).toContainEqual(expect.stringMatching(/^fail .*ENOTFOUND/))
    // A retry would first sleep 750–1250 ms.
    expect(Date.now() - started).toBeLessThan(700)
  })

  it('holds a request already waiting for the host through a Retry-After pause', async () => {
    // The first page request, whichever it is, gets a 503 with Retry-After: 1.
    let served = 0
    const site = await scripted((path) => {
      if (path !== '/a' && path !== '/b') return { status: 404 }
      served++
      return served === 1 ? { status: 503, headers: { 'retry-after': '1' } } : { status: 200 }
    })
    try {
      // One slot for the host, and both start pages queued at once: the other page is
      // already waiting for the slot when the 503 comes back.
      const result = await crawl(
        await options({
          seeds: [`${site.url}/a`, `${site.url}/b`],
          concurrency: 1,
          ignoreRobots: true,
        }),
      )
      expect(result.pages).toBe(2)
      const starts = [...site.times('/a'), ...site.times('/b')].sort((x, y) => x - y)
      expect(starts).toHaveLength(3)
      // Retry-After: 1 pauses the host for a second; without the pause the waiting page
      // starts at once.
      const [first = 0, ...rest] = starts
      for (const at of rest) expect(at - first).toBeGreaterThanOrEqual(950)
    } finally {
      await site.close()
    }
  })

  it('does not send a waiting request to a host that just answered with a challenge', async () => {
    // The first page request, whichever it is, gets a challenge.
    let served = 0
    const site = await scripted((path) => {
      if (path !== '/a' && path !== '/b') return { status: 404 }
      served++
      return served === 1
        ? { status: 403, headers: { 'cf-mitigated': 'challenge' } }
        : { status: 200 }
    })
    try {
      const result = await crawl(
        await options({
          seeds: [`${site.url}/a`, `${site.url}/b`],
          concurrency: 1,
          ignoreRobots: true,
        }),
      )
      expect(served).toBe(1)
      expect(result.skipped.map((s) => s.reason)).toEqual(['host stopped: Cloudflare challenge'])
    } finally {
      await site.close()
    }
  })
})

describe('a Chrome that starts slowly', () => {
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  /** Stand-in Chromes that take `startMs` to open and note when each request is sent. */
  const slowChromes = (
    startMs: number,
    onSent: (chrome: { number: number; die: () => void }, sent: number) => void = () => {},
  ) => {
    const sent: { url: string; at: number; chrome: number }[] = []
    let opened = 0
    const open = async (): Promise<Renderer> => {
      const number = ++opened
      await wait(startMs)
      let dead = false
      const note = (url: string) => {
        if (dead) throw new Error('Chrome has gone')
        sent.push({ url, at: Date.now(), chrome: number })
        onSent({ number, die: () => (dead = true) }, sent.length)
      }
      return {
        userAgent: `Chrome ${number}`,
        async render(url) {
          note(url)
          const text = `<main><h1>${url}</h1><p>The text of ${url}.</p></main>`
          return { status: 200, finalUrl: url, html: text, screenshots: [] }
        },
        async fetchBytes(url) {
          note(url)
          const robots = url.endsWith('/robots.txt')
          return {
            status: 200,
            headers: { 'content-type': robots ? 'text/plain' : 'image/png' },
            body: Buffer.from(robots ? 'User-agent: *\nAllow: /\n' : 'x'),
          }
        },
        closed: () => dead,
        async close() {},
      }
    }
    return { sent, open, opened: () => opened }
  }

  /** The time between each request and the one before it. */
  const gaps = (sent: { at: number }[]) =>
    sent.slice(1).map((request, n) => request.at - (sent[n]?.at ?? 0))

  const pages = ['1', '2', '3'].map((name) => `https://example.test/${name}`)
  // The gap is 0.75 to 1.25 times the delay; 20 ms are left for the timers.
  const paced = { browser: true, delayMs: 200, allowPrivate: true }
  const SHORTEST_GAP_MS = 130

  it('keeps the delay between start pages that waited for it', async () => {
    const chrome = slowChromes(700)
    const settings = { ...paced, ignoreRobots: true, renderer: chrome.open }
    const result = await crawl(await options({ seeds: pages, ...settings }))
    expect(result.pages).toBe(3)
    expect(Math.min(...gaps(chrome.sent))).toBeGreaterThan(SHORTEST_GAP_MS)
  })

  it('keeps the delay between two robots.txt files of one host', async () => {
    const chrome = slowChromes(700)
    const seeds = ['http://example.test/1', 'https://example.test/2']
    await crawl(await options({ seeds, ...paced, renderer: chrome.open }))
    expect(chrome.sent.filter((request) => request.url.endsWith('/robots.txt'))).toHaveLength(2)
    expect(Math.min(...gaps(chrome.sent))).toBeGreaterThan(SHORTEST_GAP_MS)
  })

  it('keeps the delay when it dies and another one starts', async () => {
    const chrome = slowChromes(700, ({ die }, sent) => {
      if (sent === 1) die()
    })
    const settings = { ...paced, ignoreRobots: true, renderer: chrome.open }
    const seeds = [...pages, 'https://example.test/4']
    const result = await crawl(await options({ seeds, ...settings }))
    expect(result.pages).toBe(4)
    expect(chrome.sent.map((request) => request.chrome)).toEqual([1, 2, 2, 2])
    expect(Math.min(...gaps(chrome.sent))).toBeGreaterThan(SHORTEST_GAP_MS)
  })

  it('keeps the delay between files that need a second one, without the profile', async () => {
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    try {
      await recordSite('work', 'https://example.test/')
      const chrome = slowChromes(700)
      const images = [1, 2, 3].map((n) => `<img src="https://files.test/${n}.png">`).join('')
      const open = async (): Promise<Renderer> => ({
        ...(await chrome.open()),
        render: async (url) => ({
          status: 200,
          finalUrl: url,
          html: `<main><h1>Page</h1><p>Text.</p>${images}</main>`,
          screenshots: [],
        }),
      })
      const settings = { ...paced, ignoreRobots: true, profile: 'work', renderer: open }
      await crawl(await options({ seeds: ['https://example.test/'], ...settings }))
      expect(chrome.opened()).toBe(2)
      expect(chrome.sent.map((request) => request.chrome)).toEqual([2, 2, 2])
      expect(Math.min(...gaps(chrome.sent))).toBeGreaterThan(SHORTEST_GAP_MS)
    } finally {
      delete process.env.TRAWL_PROFILES_DIR
    }
  })

  it('asks a new one for robots.txt when the first dies while it reads it', async () => {
    const chrome = slowChromes(0, ({ die }, sent) => {
      if (sent > 1) return
      die()
      throw new Error('Chrome has gone')
    })
    const seeds = ['https://example.test/1']
    const settings = { ...paced, delayMs: 0, renderer: chrome.open }
    expect(await crawl(await options({ seeds, ...settings }))).toMatchObject({ pages: 1 })
    expect(chrome.sent.map(({ url, chrome }) => [new URL(url).pathname, chrome])).toEqual([
      ['/robots.txt', 1],
      ['/robots.txt', 2],
      ['/1', 2],
    ])
  })

  it('fails the pages, and ends, when every Chrome dies before it is used', async () => {
    const opts = await options({
      seeds: pages,
      ...paced,
      delayMs: 20,
      ignoreRobots: true,
      renderer: async () => {
        const inner = await slowChromes(5).open()
        const usableUntil = Date.now()
        return { ...inner, closed: () => Date.now() >= usableUntil }
      },
    })
    expect(await crawl(opts)).toMatchObject({ pages: 0, failed: 3 })
  })

  it('records the User-Agent it sent when it dies and cannot start again', async () => {
    const chrome = slowChromes(0, ({ die }) => die())
    let starts = 0
    const opts = await options({
      seeds: pages,
      ...paced,
      delayMs: 0,
      concurrency: 1,
      ignoreRobots: true,
      userAgent: null,
      renderer: () =>
        ++starts === 1 ? chrome.open() : Promise.reject(new Error('Chrome cannot start')),
    })
    expect(await crawl(opts)).toMatchObject({ pages: 1, failed: 2 })
    const run = JSON.parse(await readFile(join(opts.outDir, 'run.json'), 'utf8'))
    expect(run.options.userAgent).toBe('Chrome 1')
  })
})

describe('interrupting', () => {
  it('stops a Retry-After wait at once and does not count the seed as failed', async () => {
    server = await startFixture()
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 300)
    const started = Date.now()
    const result = await crawl(
      await options({ seeds: [`${server.url}/busy`], signal: controller.signal }),
    )
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(server.requests.filter((r) => r.path === '/busy')).toHaveLength(1)
    expect(result.interrupted).toBe(true)
    expect(result.seedFailed).toBe(false)
  })

  it('sends nothing that was still waiting for its turn when the run was aborted', async () => {
    server = await startFixture()
    const controller = new AbortController()
    let abortedAt = 0
    setTimeout(() => {
      abortedAt = Date.now()
      controller.abort()
    }, 1_400)
    await crawl(
      await options({
        seeds: [0, 1, 2, 3].map((n) => `${server.url}/chain/${n}.html`),
        delayMs: 1_000,
        concurrency: 1,
        signal: controller.signal,
      }),
    )
    expect(server.requests.length).toBeGreaterThan(0)
    for (const request of server.requests) expect(request.at).toBeLessThanOrEqual(abortedAt + 50)
  })
})
