import { writeFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DiskCache, RESPONSES } from '../src/cache.ts'
import { crawl } from '../src/crawl.ts'
import type { FetchedBytes, Renderer } from '../src/renderer.ts'
import type { PageRecord } from '../src/types.ts'
import { parseKinds } from '../src/url.ts'
import { available, hasChrome, jsonl, options, tempDir } from './helpers.ts'
import { serve, tinyPdf } from './server.ts'

const chrome = available('chrome', hasChrome())

let site: Awaited<ReturnType<typeof serve>>
afterEach(async () => {
  await site?.close()
})

const html = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><title>${title}</title></head><body><main><h1>${title}</h1><p>This is the text of ${title}, long enough to be kept as the main text of the page.</p>${body}</main></body></html>`

const reply = (res: ServerResponse, status: number, type: string, body: string | Buffer) => {
  res.writeHead(status, { 'content-type': type })
  res.end(body)
}

/** A start page that links to a PDF, JSON and an attached CSV, none with a file ending. */
function papers(req: IncomingMessage, res: ServerResponse) {
  if (req.url === '/') {
    const links = ['/pdf/2401.00001', '/export?id=7', '/api/rows', '/missing', '/about']
    return reply(
      res,
      200,
      'text/html',
      html('Home', links.map((href) => `<a href="${href}">${href}</a>`).join(' ')),
    )
  }
  if (req.url === '/pdf/2401.00001') return reply(res, 200, 'application/pdf', tinyPdf('A paper'))
  if (req.url === '/api/rows') return reply(res, 200, 'application/json', '{"rows":[1,2]}')
  if (req.url === '/export?id=7') {
    res.setHeader('content-disposition', 'attachment; filename="rows.csv"')
    return reply(res, 200, 'text/csv', 'a,b\n1,2\n')
  }
  if (req.url === '/about') return reply(res, 200, 'text/html', html('About', ''))
  reply(res, 404, 'application/json', '{"error":"no such address"}')
}

describe.skipIf(!chrome)('files whose address has no file ending', () => {
  it.each([true, false])(
    'are saved as files, not written as pages (Chrome: %s)',
    async (browser) => {
      site = await serve(papers)
      const opts = await options({
        seeds: [`${site.url}/`],
        level: 1,
        browser,
        renderer: undefined,
      })
      const result = await crawl(opts)
      const names = await readdir(join(opts.outDir, 'files'))
      expect(names.filter((name) => !name.endsWith('.txt')).sort()).toEqual([
        '2401.00001.pdf',
        'export.csv',
        'rows.json',
      ])
      const rows = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
      expect(
        rows.map((row) => [new URL(row.url).pathname, row.status, row.error, row.via]).sort(),
      ).toEqual([
        ['/', 200, null, browser ? 'browser' : 'http'],
        ['/about', 200, null, browser ? 'browser' : 'http'],
        ['/missing', 404, 'HTTP 404', browser ? 'browser' : 'http'],
      ])
      expect(result).toMatchObject({ pages: 2, failed: 1, files: 3, seedFailed: false })
      // A page and a file cost one request each.
      expect(site.requests.filter((path) => path !== '/favicon.ico').sort()).toEqual([
        '/',
        '/about',
        '/api/rows',
        '/export?id=7',
        '/missing',
        '/pdf/2401.00001',
        '/robots.txt',
      ])
    },
    60_000,
  )

  it('are asked for once and left out with --exclude', async () => {
    site = await serve(papers)
    const opts = await options({
      seeds: [`${site.url}/`],
      level: 1,
      exclude: parseKinds('files,data'),
      browser: true,
      renderer: undefined,
    })
    const result = await crawl(opts)
    expect(result.files).toBe(0)
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { url: `${site.url}/pdf/2401.00001`, reason: 'excluded files' },
        { url: `${site.url}/export?id=7`, reason: 'excluded data' },
        { url: `${site.url}/api/rows`, reason: 'excluded data' },
      ]),
    )
    expect(site.requests.filter((path) => path === '/pdf/2401.00001')).toHaveLength(1)
  }, 60_000)

  it('are saved when they are the start page', async () => {
    site = await serve(papers)
    const opts = await options({
      seeds: [`${site.url}/pdf/2401.00001`],
      browser: true,
      renderer: undefined,
    })
    const result = await crawl(opts)
    expect(result).toMatchObject({ pages: 0, files: 1, seedFailed: false })
  }, 60_000)
})

describe('the size limit of a file', () => {
  const big = 'x'.repeat(3000)

  it.each(['/report.pdf', '/dl/5'])('is the one for files when a page task gets %s', async (at) => {
    site = await serve((_req, res) => reply(res, 200, 'application/pdf', big))
    const opts = await options({
      seeds: [`${site.url}${at}`],
      maxPageBytes: 1000,
      maxFileBytes: 5000,
    })
    await crawl(opts)
    const rows = await jsonl(join(opts.outDir, 'files.jsonl'))
    expect(rows).toMatchObject([{ bytes: 3000, truncated: false }])
  })

  it('stays the one for files when the one for pages is larger', async () => {
    site = await serve((_req, res) => reply(res, 200, 'application/pdf', big))
    const seeds = [`${site.url}/dl/5`]
    const opts = await options({ seeds, maxPageBytes: 5000, maxFileBytes: 1000 })
    await crawl(opts)
    const rows = await jsonl(join(opts.outDir, 'files.jsonl'))
    expect(rows).toMatchObject([{ bytes: 1000, truncated: true }])
  })

  it('does not apply to a page, which is cut to the one for pages with a note', async () => {
    const page = html('Page', `<p>${big}</p><p>The end.</p>`)
    site = await serve((_req, res) => reply(res, 200, 'text/html', page))
    const seeds = [`${site.url}/`]
    const opts = await options({ seeds, maxPageBytes: 1000, maxFileBytes: 5000 })
    await crawl(opts)
    const [row] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(row?.notes).toContain('Page body was over 1000 bytes; only the first 1000 were kept.')
    expect(row?.text).not.toContain('The end.')
  })

  it.each(chrome ? [true, false] : [false])(
    'ends the reading of a page at its own limit, however much more would come (Chrome: %s)',
    async (browser) => {
      // The page stops for good after 3 MB, so a reader that waits for more runs into --timeout.
      const start = html('Page', `<a href="/next">Next</a>${big.repeat(1000)}`)
      site = await serve((req, res) => {
        if (req.url === '/next') return reply(res, 200, 'text/html', html('Next', ''))
        res.writeHead(200, { 'content-type': 'text/html' })
        res.write(start)
      })
      const cacheDir = await tempDir()
      const limits = { maxPageBytes: 1000, maxFileBytes: 5_000_000, timeoutMs: 5000, attempts: 1 }
      // Chrome downloads an address that names a file, also when it then gives a page.
      const seeds = [`${site.url}/page.pdf`]
      const settings = { seeds, level: 1, cacheDir, browser, renderer: undefined, ...limits }
      const opts = await options(settings)
      const result = await crawl(opts)
      expect(result).toMatchObject({ pages: 2, failed: 0, seedFailed: false })
      const [row] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
      expect(row?.notes).toContain('Page body was over 1000 bytes; only the first 1000 were kept.')
      const cache = new DiskCache(cacheDir)
      expect(await cache.get(RESPONSES, `${seeds[0]}`)).toBeNull()
    },
    20_000,
  )

  it('is named on screen and in the row of an image or file that passed it', async () => {
    site = await serve((req, res) => {
      if (req.url === '/') {
        const links = '<img src="/big.png" width="300" height="300"><a href="/big.pdf">Report</a>'
        return reply(res, 200, 'text/html', html('Home', links))
      }
      reply(res, 200, req.url === '/big.png' ? 'image/png' : 'application/pdf', big)
    })
    const lines: string[] = []
    const opts = await options({
      seeds: [`${site.url}/`],
      level: 1,
      maxFileBytes: 1000,
      log: (line) => lines.push(line),
    })
    await crawl(opts)
    for (const [list, path] of [
      ['images.jsonl', '/big.png'],
      ['files.jsonl', '/big.pdf'],
    ] as const) {
      expect(await jsonl(join(opts.outDir, list))).toMatchObject([{ bytes: 1000, truncated: true }])
      expect(lines).toContain(
        `note ${site.url}${path}: larger than 1000 bytes; only the first 1000 were saved`,
      )
    }
  })
})

/** A stand-in for Chrome that finds the same PDF at every address. */
const pdfChrome = async (): Promise<Renderer> => {
  const file: FetchedBytes = {
    status: 200,
    headers: { 'content-type': 'application/pdf' },
    body: Buffer.from('x'.repeat(100)),
  }
  return {
    render: async (url) => ({ status: 200, finalUrl: url, html: '', screenshots: [], file }),
    fetchBytes: async (url) =>
      url.endsWith('/robots.txt') ? { status: 404, headers: {}, body: Buffer.alloc(0) } : file,
    close: async () => {},
  }
}

describe('a start page that is a file', () => {
  const limits = [
    ['--exclude', { exclude: parseKinds('files') }],
    ['--max-bytes', { maxBytes: 10 }],
    ['--max-files', { maxFiles: 0 }],
  ] as const
  const cases = limits.flatMap(([name, limit]) =>
    ['/report.pdf', '/report'].flatMap((path) =>
      [true, false].map((browser) => ({ name, limit, path, browser })),
    ),
  )
  it.each(cases)(
    'fails the run when $name leaves out $path (Chrome: $browser)',
    async ({ limit, path, browser }) => {
      site = await serve((_req, res) => reply(res, 200, 'application/pdf', tinyPdf('A report')))
      const seeds = [`${site.url}${path}`]
      const result = await crawl(await options({ seeds, browser, renderer: pdfChrome, ...limit }))
      expect(result).toMatchObject({ pages: 0, files: 0, seedFailed: true })
      expect(result.skipped).toMatchObject([{ url: seeds[0] }])
    },
  )

  it('fails no run when only a linked file is left out', async () => {
    site = await serve(papers)
    const seeds = [`${site.url}/`]
    const result = await crawl(await options({ seeds, level: 1, exclude: parseKinds('files') }))
    expect(result).toMatchObject({ files: 2, seedFailed: false })
  })

  it('fails no run when only a linked file has no room under --max-bytes', async () => {
    site = await serve(papers)
    const result = await crawl(await options({ seeds: [`${site.url}/`], level: 1, maxBytes: 1 }))
    expect(result).toMatchObject({ pages: 2, files: 0, seedFailed: false })
  })
})

describe('the row of a page that failed in Chrome', () => {
  const failing = async (seed: string, renderer: Renderer, outDir: string) => {
    const seeds = [seed]
    const settings = { seeds, browser: true, attempts: 1, allowPrivate: true, outDir }
    await crawl(await options({ ...settings, renderer: async () => renderer }))
    return jsonl<PageRecord>(join(outDir, 'pages.jsonl'))
  }
  const missing: FetchedBytes = { status: 404, headers: {}, body: Buffer.alloc(0) }

  it.each([
    ['answered with an error', '/page', 'HTTP 404'],
    ['could not be loaded', '/broken', 'net::ERR_FAILED'],
    ['named a file that is missing', '/report.pdf', 'HTTP 404'],
  ])('says so when it %s', async (_name, path, error) => {
    const renderer: Renderer = {
      render: async (url) => {
        if (url.endsWith('/broken')) throw new Error('net::ERR_FAILED')
        return { status: 404, finalUrl: url, html: '', screenshots: [] }
      },
      fetchBytes: async () => missing,
      close: async () => {},
    }
    const rows = await failing(`https://example.test${path}`, renderer, await tempDir())
    expect(rows).toMatchObject([{ error, via: 'browser' }])
  })

  it('says so when it could not be written', async () => {
    const outDir = await tempDir()
    const renderer: Renderer = {
      render: async (url) => {
        // A file where the folder for pages belongs, so the write fails.
        writeFileSync(join(outDir, 'pages'), 'in the way')
        return { status: 200, finalUrl: url, html: html('Page', ''), screenshots: [] }
      },
      fetchBytes: async () => missing,
      close: async () => {},
    }
    const rows = await failing('https://example.test/page', renderer, outDir)
    expect(rows).toMatchObject([{ error: expect.any(String), via: 'browser' }])
  })

  it('says so when Chrome read it after HTTP and it could not be written', async () => {
    const outDir = await tempDir()
    const shell = '<!doctype html><title>App</title><body><div id="root"></div></body>'
    site = await serve((_req, res) => reply(res, 200, 'text/html', shell))
    const renderer = async (): Promise<Renderer> => ({
      render: async (url) => {
        writeFileSync(join(outDir, 'pages'), 'in the way')
        return { status: 200, finalUrl: url, html: html('App', ''), screenshots: [] }
      },
      fetchBytes: async () => missing,
      close: async () => {},
    })
    await crawl(await options({ seeds: [`${site.url}/`], renderer, allowPrivate: true, outDir }))
    const rows = await jsonl<PageRecord>(join(outDir, 'pages.jsonl'))
    expect(rows).toMatchObject([{ error: expect.any(String), via: 'browser' }])
  })
})

describe('a download that gives nothing', () => {
  it('leaves no file, frees its --max-files slot and is listed', async () => {
    site = await serve((req, res) => {
      if (req.url === '/') {
        const images = ['/gone.png', '/ok.png']
        return reply(
          res,
          200,
          'text/html',
          html(
            'Home',
            images.map((src) => `<img src="${src}" width="300" height="300">`).join('') +
              '<a href="/next">Next</a>',
          ),
        )
      }
      if (req.url === '/next') {
        // Asked for only after the first two images have been answered.
        const answer = () =>
          reply(
            res,
            200,
            'text/html',
            html('Next', '<img src="/late.png" width="300" height="300">'),
          )
        return setTimeout(answer, 200)
      }
      reply(res, req.url === '/gone.png' ? 404 : 200, 'image/png', `png ${req.url}`)
    })
    const opts = await options({ seeds: [`${site.url}/`], level: 1, maxFiles: 2 })
    const result = await crawl(opts)
    expect(result.images).toBe(2)
    expect(await readdir(join(opts.outDir, 'images'))).toHaveLength(2)
    expect(result.skipped).toEqual([{ url: `${site.url}/gone.png`, reason: 'HTTP 404' }])
  })

  it('is listed under failures when it cannot be written', async () => {
    const outDir = await tempDir()
    site = await serve((req, res) => {
      if (req.url === '/') {
        const body = html('Home', '<img src="/a.png" width="300" height="300">')
        return reply(res, 200, 'text/html', body)
      }
      // A file where the folder for images belongs, so the write fails.
      writeFileSync(join(outDir, 'images'), 'in the way')
      reply(res, 200, 'image/png', 'png')
    })
    const opts = await options({ seeds: [`${site.url}/`], outDir })
    await crawl(opts)
    const run = JSON.parse(await readFile(join(opts.outDir, 'run.json'), 'utf8'))
    expect(run.failures).toEqual([{ url: `${site.url}/a.png`, error: expect.any(String) }])
  })
})
