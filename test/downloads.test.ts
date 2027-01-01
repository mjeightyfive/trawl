import { readdir, readFile, truncate, writeFile } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { DiskCache, RESPONSES } from '../src/cache.ts'
import { crawl } from '../src/crawl.ts'
import { recordSite } from '../src/profiles.ts'
import type { FetchedBytes, Renderer } from '../src/renderer.ts'
import { parseKinds } from '../src/url.ts'
import { available, hasChrome, jsonl, options, tempDir } from './helpers.ts'
import { html, serve } from './serve.ts'

const chrome = available('chrome', hasChrome())

let site: Awaited<ReturnType<typeof serve>> | undefined
afterEach(async () => {
  delete process.env.TRAWL_PROFILES_DIR
  await site?.close()
  site = undefined
})

interface FileRow {
  url: string
  file: string
  bytes: number
  truncated: boolean
}

/** Sends `text`, and then nothing until the reader goes away. */
const endless = (res: ServerResponse, type: string, text: string): true => {
  res.writeHead(200, { 'content-type': type })
  const more = () => {
    while (!res.destroyed && res.write(text));
  }
  res.on('drain', more)
  more()
  return true
}

describe.skipIf(!chrome)('a file downloaded through Chrome', () => {
  it('is whole, or tried again and then listed as skipped, and half of it is never cached', async () => {
    const row = '1,2\n'
    const half = (res: ServerResponse): true => {
      res.writeHead(200, { 'content-type': 'text/csv', 'content-length': row.length * 200 })
      res.write(row.repeat(100))
      setTimeout(() => res.destroy(), 100)
      return true
    }
    site = await serve((path, res) => {
      if (path === '/start')
        return html(res, '<a href="/always.csv">a</a><a href="/once.csv">b</a>')
      if (path === '/always.csv') return half(res)
      if (path === '/once.csv') {
        if (site?.hits(path) === 1) return half(res)
        res.writeHead(200, { 'content-type': 'text/csv' }).end(row.repeat(200))
        return true
      }
    })
    const cacheDir = await tempDir()
    const opts = await options({
      seeds: [`${site.url}/start`],
      level: 1,
      browser: true,
      renderer: undefined,
      attempts: 2,
      cacheDir,
    })
    const result = await crawl(opts)
    expect(result.skipped).toEqual([
      { url: `${site.url}/always.csv`, reason: 'the connection closed after 400 of 800 bytes' },
    ])
    expect(await jsonl<FileRow>(join(opts.outDir, 'files.jsonl'))).toMatchObject([
      { url: `${site.url}/once.csv`, bytes: 800, truncated: false },
    ])
    const cached = await new DiskCache(cacheDir).get(RESPONSES, `${site.url}/always.csv`)
    expect(cached).toBeNull()
  })

  it('is asked for again when the server was busy', async () => {
    site = await serve((path, res) => {
      if (path === '/start') return html(res, '<a href="/a.csv">a</a>')
      if (path !== '/a.csv') return
      const status = site?.hits(path) === 1 ? 503 : 200
      res.writeHead(status, { 'content-type': 'text/csv' }).end('1,2\n')
      return true
    })
    const seeds = [`${site.url}/start`]
    const opts = await options({ seeds, level: 1, browser: true, renderer: undefined })
    expect(await crawl(opts)).toMatchObject({ files: 1, skipped: [] })
    expect(site.hits('/a.csv')).toBe(2)
  })

  it('stops at the size limit, and is not read at all when its kind is excluded', async () => {
    site = await serve((path, res) => {
      if (path === '/start') return html(res, '<a href="/big.csv">a</a><a href="/clip.zip">b</a>')
      if (path === '/big.csv') return endless(res, 'text/csv', '1,2\n'.repeat(4_096))
      if (path === '/clip.zip') return endless(res, 'video/mp4', 'x'.repeat(16_384))
    })
    const opts = await options({
      seeds: [`${site.url}/start`],
      level: 1,
      browser: true,
      renderer: undefined,
      attempts: 1,
      timeoutMs: 4_000,
      maxFileBytes: 100_000,
    })
    const result = await crawl(opts)
    expect(result.skipped).toEqual([{ url: `${site.url}/clip.zip`, reason: 'excluded media' }])
    expect(await jsonl<FileRow>(join(opts.outDir, 'files.jsonl'))).toMatchObject([
      { url: `${site.url}/big.csv`, bytes: 100_000, truncated: true },
    ])
  })

  it('is not refused for a length that counts packed bytes, or that a chunked answer adds', async () => {
    const row = '1,2\n'
    const packed = gzipSync(row)
    expect(packed.byteLength).toBeGreaterThan(row.length)
    site = await serve((path, res) => {
      if (path === '/start')
        return html(res, '<a href="/packed.csv">a</a><a href="/chunked.csv">b</a>')
      if (path === '/packed.csv') {
        res.writeHead(200, {
          'content-type': 'text/csv',
          'content-encoding': 'gzip',
          'content-length': packed.byteLength,
        })
        res.end(packed)
        return true
      }
      if (path === '/chunked.csv') {
        // Written by hand, because Node does not send both headers.
        res.socket?.end(
          'HTTP/1.1 200 OK\r\nContent-Type: text/csv\r\nContent-Length: 900\r\n' +
            `Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n4\r\n${row}\r\n0\r\n\r\n`,
        )
        return true
      }
    })
    const seeds = [`${site.url}/start`]
    const settings = { seeds, level: 1, browser: true, renderer: undefined, attempts: 1 }
    const opts = await options(settings)
    expect((await crawl(opts)).skipped).toEqual([])
    const files = await jsonl<FileRow>(join(opts.outDir, 'files.jsonl'))
    expect(files.map((file) => [file.url, file.bytes]).sort()).toEqual([
      [`${site.url}/chunked.csv`, 4],
      [`${site.url}/packed.csv`, 4],
    ])
  })
})

describe('a run with a profile', () => {
  const own = 'https://example.test'
  const other = 'https://files.test'

  /**
   * Runs that share one cache, over a page with `links`. Chrome is a stand-in: a file of `own`
   * says who is signed in, a file of `other` says its path, and `moved` names a redirect.
   */
  const runs = async (
    links: string[],
    moved: (url: string, profile: string | null) => string | undefined,
  ) => {
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    for (const name of ['anna', 'ben']) await recordSite(name, own)
    const asked: string[] = []
    const renderer = async (profile: string | null): Promise<Renderer> => ({
      render: async (url) => ({
        status: 200,
        finalUrl: url,
        html: `<main><h1>Reports</h1>${links.map((link) => `<a href="${link}">file</a>`)}</main>`,
        screenshots: [],
      }),
      fetchBytes: async (url): Promise<FetchedBytes> => {
        if (url.endsWith('/robots.txt')) return { status: 404, headers: {}, body: Buffer.alloc(0) }
        asked.push(url)
        const location = moved(url, profile)
        if (location) return { status: 302, headers: { location }, body: Buffer.alloc(0) }
        const text = url.startsWith(own) ? (profile ?? 'public') : new URL(url).pathname
        return { status: 200, headers: { 'content-type': 'text/csv' }, body: Buffer.from(text) }
      },
      close: async () => {},
    })
    const cacheDir = await tempDir()
    const run = async (profile: string | null) => {
      const seeds = [`${own}/start`]
      const settings = { seeds, level: 1, browser: true, allowPrivate: true, cacheDir }
      const opts = await options({ ...settings, profile, renderer })
      await crawl(opts)
      const files = await jsonl<FileRow>(join(opts.outDir, 'files.jsonl'))
      return Promise.all(files.map((row) => readFile(join(opts.outDir, row.file), 'utf8')))
    }
    return { asked, run }
  }

  it('gets the file of its own sign-in, whatever is in the cache', async () => {
    const { run } = await runs([`${own}/report.csv`, `${other}/moved.csv`], (url) =>
      url.startsWith(other) ? `${own}/moved.csv` : undefined,
    )
    expect(await run('anna')).toEqual(['anna', 'anna'])
    expect(await run('ben')).toEqual(['ben', 'ben'])
    expect(await run(null)).toEqual(['public', 'public'])
    expect(await run('anna')).toEqual(['anna', 'anna'])
  })

  it('asks its own site again where a file is, after a run without a sign-in', async () => {
    const link = `${own}/pick.csv`
    const { asked, run } = await runs([link], (url, profile) =>
      url === link ? `${other}/for-${profile ?? 'public'}.csv` : undefined,
    )
    expect(await run(null)).toEqual(['/for-public.csv'])
    expect(await run('anna')).toEqual(['/for-anna.csv'])
    asked.length = 0
    expect(await run(null)).toEqual(['/for-public.csv'])
    expect(asked).toEqual([])
  })

  it('does so too when a link of another site only passes through its own', async () => {
    const link = `${other}/go.csv`
    const { asked, run } = await runs([link], (url, profile) => {
      if (url === link) return `${own}/pick.csv`
      return url === `${own}/pick.csv` ? `${other}/for-${profile ?? 'public'}.csv` : undefined
    })
    expect(await run(null)).toEqual(['/for-public.csv'])
    expect(await run('anna')).toEqual(['/for-anna.csv'])
    asked.length = 0
    expect(await run(null)).toEqual(['/for-public.csv'])
    expect(asked).toEqual([])
  })

  it('does so too when that way leads back to the link itself', async () => {
    const link = `${other}/go.csv`
    // Like a site that sets a cookie on another address first: each second request is answered.
    let returning = true
    const { asked, run } = await runs([link], (url) => {
      if (url !== link) return link
      returning = !returning
      return returning ? undefined : `${own}/pass.csv`
    })
    const steps = [link, `${own}/pass.csv`, link]
    expect(await run(null)).toEqual(['/go.csv'])
    expect(asked.splice(0)).toEqual(steps)
    expect(await run('anna')).toEqual(['/go.csv'])
    expect(asked).toEqual(steps)
  })
})

describe('a download through a stand-in for Chrome', () => {
  /** A run over a page that links to `/a.csv`. `answer` says what differs from a small CSV. */
  const run = async (
    answer: (path: string) => Partial<FetchedBytes>,
    extra: Partial<Parameters<typeof options>[0]> = {},
  ) => {
    const asked: string[] = []
    let robots = 0
    const page = '<main><h1>Files</h1><a href="/a.csv">a</a></main>'
    const renderer = async (): Promise<Renderer> => ({
      render: async (url) => ({ status: 200, finalUrl: url, html: page, screenshots: [] }),
      fetchBytes: async (url): Promise<FetchedBytes> => {
        const path = new URL(url).pathname
        if (path === '/robots.txt') {
          robots++
          return { status: 200, headers: {}, body: Buffer.from('User-agent: *\nAllow: /\n') }
        }
        asked.push(path)
        const file = { status: 200, headers: { 'content-type': 'text/csv' } }
        return { ...file, body: Buffer.from('1,2\n'), ...answer(path) }
      },
      close: async () => {},
    })
    const seeds = ['https://example.test/start']
    const settings = { seeds, level: 1, browser: true, allowPrivate: true, renderer }
    const opts = await options({ ...settings, ...extra })
    const { skipped } = await crawl(opts)
    const files = await jsonl<FileRow>(join(opts.outDir, 'files.jsonl'))
    return { asked, robots, skipped, files }
  }

  it('comes from the cache in a later run, unlike robots.txt, but not under --refresh', async () => {
    const cacheDir = await tempDir()
    await run(() => ({}), { cacheDir })
    const changed = () => ({ body: Buffer.from('1,2\n3,4\n') })
    const later = await run(changed, { cacheDir })
    expect(later).toMatchObject({ asked: [], robots: 1, files: [{ bytes: 4 }] })
    const refreshed = await run(changed, { cacheDir, refresh: true })
    expect(refreshed).toMatchObject({ asked: ['/a.csv'], files: [{ bytes: 8 }] })
  })

  it('is left out by its type also when it comes from the cache', async () => {
    const cacheDir = await tempDir()
    const pdf = () => ({ headers: { 'content-type': 'application/pdf' } })
    expect((await run(pdf, { cacheDir })).files).toHaveLength(1)
    const later = await run(pdf, { cacheDir, exclude: parseKinds('files') })
    expect(later).toEqual({
      asked: [],
      robots: 1,
      files: [],
      skipped: [{ url: 'https://example.test/a.csv', reason: 'excluded files' }],
    })
  })

  it('is not followed to an address that --skip names', async () => {
    const moved = { status: 302, headers: { location: '/logout.csv' }, body: Buffer.alloc(0) }
    const { asked, skipped } = await run(() => moved, { skip: ['*logout*'] })
    expect(asked).toEqual(['/a.csv'])
    expect(skipped).toEqual([
      {
        url: 'https://example.test/a.csv',
        reason: 'redirected to skipped https://example.test/logout.csv',
      },
    ])
  })
})

it.each(chrome ? [true, false] : [false])(
  'stops a site whose bot check answers for a file (in Chrome: %s)',
  async (browser) => {
    site = await serve((path, res) => {
      if (path === '/start') return html(res, '<a href="/a.csv">a</a><a href="/b.csv">b</a>')
      if (path.endsWith('.csv')) {
        res.writeHead(403, { 'content-type': 'text/html' })
        res.end('<script src="https://ct.captcha-delivery.com/c.js"></script>')
        return true
      }
    })
    const seeds = [`${site.url}/start`]
    const settings = { seeds, level: 1, concurrency: 1, browser, renderer: undefined }
    const result = await crawl(await options(settings))
    expect(result.blockedHosts).toMatchObject([{ reason: 'DataDome challenge' }])
    expect(site.hits('/a.csv') + site.hits('/b.csv')).toBe(1)
  },
)

it('is tried again and then listed as skipped when it breaks off over HTTP', async () => {
  site = await serve((path, res) => {
    if (path === '/start') return html(res, '<a href="/half.csv">a</a>')
    if (path === '/half.csv') {
      res.writeHead(200, { 'content-type': 'text/csv', 'content-length': 800 })
      res.write('1,2\n'.repeat(100))
      setTimeout(() => res.destroy(), 100)
      return true
    }
  })
  const seeds = [`${site.url}/start`]
  const opts = await options({ seeds, level: 1, browser: false, attempts: 2 })
  const result = await crawl(opts)
  expect(result.skipped).toMatchObject([{ url: `${site.url}/half.csv` }])
  expect(site.hits('/half.csv')).toBe(2)
  expect(await jsonl<FileRow>(join(opts.outDir, 'files.jsonl'))).toEqual([])
})

const modes = chrome ? [true, false] : [false]
const bodies = [
  { status: 429, headers: { 'retry-after': '3600' }, text: 'Slow down.', hits: 1 },
  {
    status: 403,
    headers: {},
    text: '<script src="https://ct.captcha-delivery.com/c.js">',
    hits: 1,
  },
  { status: 404, headers: {}, text: 'Not here.', hits: 2 },
]
const errors = modes.flatMap((browser) =>
  bodies.flatMap((body) => [true, false].map((sized) => ({ ...body, browser, sized }))),
)

it.each(errors)(
  'judges a $status by its status when its body breaks off (in Chrome: $browser, with a length: $sized)',
  async ({ status, headers, text, hits, browser, sized }) => {
    site = await serve((path, res) => {
      if (path === '/start') return html(res, '<a href="/a.csv">a</a><a href="/b.csv">b</a>')
      if (path.endsWith('.csv')) {
        const length = sized ? { 'content-length': 5_000 } : {}
        res.writeHead(status, { 'content-type': 'text/html', ...headers, ...length })
        res.write(text)
        setTimeout(() => res.destroy(), 100)
        return true
      }
    })
    const seeds = [`${site.url}/start`]
    const settings = { seeds, level: 1, concurrency: 1, browser, renderer: undefined, attempts: 3 }
    const result = await crawl(await options(settings))
    expect(site.hits('/a.csv') + site.hits('/b.csv')).toBe(hits)
    expect(result.blockedHosts).toHaveLength(hits === 1 ? 1 : 0)
  },
)

it.each(modes)(
  'gives up after --timeout on an error page that never ends (in Chrome: %s)',
  async (browser) => {
    site = await serve((path, res) => {
      if (path === '/start') return html(res, '<a href="/a.csv">a</a>')
      if (path === '/a.csv') {
        res.writeHead(404, { 'content-type': 'text/html' })
        res.write('Not here.')
        return true
      }
    })
    const seeds = [`${site.url}/start`]
    const settings = { seeds, level: 1, browser, renderer: undefined, attempts: 1 }
    const result = await crawl(await options({ ...settings, timeoutMs: 2_000 }))
    expect(result.skipped).toMatchObject([
      { url: `${site.url}/a.csv`, reason: expect.stringMatching(/timeout/i) },
    ])
  },
)

describe('the cache', () => {
  it('costs a run no page when it cannot be written, and says so once', async () => {
    site = await serve((path, res) => {
      if (path === '/start') return html(res, '<p>Start.</p><a href="/next">next</a>')
      if (path === '/next') return html(res, '<p>Next.</p>')
    })
    const file = join(await tempDir(), 'file')
    await writeFile(file, '')
    const log: string[] = []
    const seeds = [`${site.url}/start`]
    const settings = { seeds, level: 1, cacheDir: join(file, 'cache') }
    const result = await crawl(await options({ ...settings, log: (line) => log.push(line) }))
    expect(result).toMatchObject({ pages: 2, failed: 0 })
    expect(log.filter((line) => line.startsWith('note cache: could not store'))).toHaveLength(1)
  })

  it('does not keep an answer whose redirects lead back to the link', async () => {
    site = await serve((path, res) => {
      if (path === '/start') return html(res, '<a href="/go.csv">a</a>')
      if (path === '/go.csv' && site?.hits(path) === 2) {
        res.writeHead(200, { 'content-type': 'text/csv' }).end('1,2\n')
        return true
      }
      if (path === '/go.csv' || path === '/pass.csv') {
        res.writeHead(302, { location: path === '/go.csv' ? '/pass.csv' : '/go.csv' }).end()
        return true
      }
    })
    const cacheDir = await tempDir()
    const result = await crawl(await options({ seeds: [`${site.url}/start`], level: 1, cacheDir }))
    expect(result.files).toBe(1)
    // A run with a profile could not tell that this answer passed through other addresses.
    expect(await new DiskCache(cacheDir).get(RESPONSES, `${site.url}/go.csv`)).toBeNull()
  })

  it.each([
    ['was missing', 404, 'text/csv', 'media'],
    ['was left out by its type', 200, 'application/pdf', 'files'],
  ])('asks again for a file that %s in an earlier run', async (_name, status, type, exclude) => {
    site = await serve((path, res) => {
      if (path === '/start') return html(res, '<a href="/a.csv">a</a>')
      if (path === '/a.csv') {
        res.writeHead(site?.hits(path) === 1 ? status : 200, { 'content-type': type }).end('1,2\n')
        return true
      }
    })
    const settings = { seeds: [`${site.url}/start`], level: 1, cacheDir: await tempDir() }
    const first = await crawl(await options({ ...settings, exclude: parseKinds(exclude) }))
    expect(first.files).toBe(0)
    const opts = await options(settings)
    await crawl(opts)
    expect(await jsonl<FileRow>(join(opts.outDir, 'files.jsonl'))).toMatchObject([{ bytes: 4 }])
  })

  it('does not hand out an entry whose body was cut', async () => {
    const dir = await tempDir()
    const cache = new DiskCache(dir)
    const url = 'https://example.test/report.csv'
    const body = Buffer.from('a,b\n1,2\n')
    const storedAt = '2026-01-01T00:00:00.000Z'
    await cache.put(RESPONSES, { url, finalUrl: url, status: 200, headers: {}, storedAt, body })
    expect((await cache.get(RESPONSES, url))?.body).toEqual(body)
    const files = await readdir(dir, { recursive: true })
    const stored = files.find((name) => name.endsWith('.body')) as string
    await truncate(join(dir, stored), 4)
    expect(await cache.get(RESPONSES, url)).toBeNull()
  })
})
