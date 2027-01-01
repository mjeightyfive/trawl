import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { crawl } from '../src/crawl.ts'
import type { Renderer } from '../src/renderer.ts'
import type { PageRecord } from '../src/types.ts'
import { jsonl, options } from './helpers.ts'
import { serve } from './server.ts'

let site: Awaited<ReturnType<typeof serve>>
afterEach(async () => {
  await site?.close()
})

const html = (title: string, body = '', head = '') =>
  `<!doctype html><html lang="en"><head><title>${title}</title>${head}</head><body><main><h1>${title}</h1><p>This is the text of ${title}, long enough to be kept as the main text of the page.</p>${body}</main></body></html>`

const links = (paths: string[]) => paths.map((path) => `<a href="${path}">${path}</a>`).join(' ')

const reply = (res: ServerResponse, body: string | Buffer, type = 'text/html') => {
  res.writeHead(200, { 'content-type': type })
  res.end(body)
}
const redirect = (res: ServerResponse, location: string) => {
  res.writeHead(302, { location })
  res.end()
}

const rowsOf = (outDir: string) => jsonl<PageRecord>(join(outDir, 'pages.jsonl'))

describe('--level', () => {
  it.each([0, 300])('reaches the same pages when one answers after %i ms', async (slow) => {
    // /hub is two links away through /slow, and three through /fast and /mid.
    const tree: Record<string, string[]> = {
      '/': ['/slow', '/fast'],
      '/slow': ['/hub'],
      '/fast': ['/mid'],
      '/mid': ['/hub'],
      '/hub': ['/leaf'],
    }
    site = await serve((req, res) => {
      const at = String(req.url)
      const answer = () => reply(res, html(at, links(tree[at] ?? [])))
      setTimeout(answer, at === '/slow' ? slow : 0)
    })
    const opts = await options({ seeds: [`${site.url}/`], level: 3 })
    await crawl(opts)
    const rows = await rowsOf(opts.outDir)
    expect(
      Object.fromEntries(rows.map((row) => [row.url.replace(site.url, ''), row.depth])),
    ).toEqual({ '/': 0, '/slow': 1, '/fast': 1, '/mid': 2, '/hub': 2, '/leaf': 3 })
    expect(site.requests).toHaveLength(7)
  })
})

describe('a link marked nofollow', () => {
  it('is not listed when the run came to its address in another way', async () => {
    const targets = ['/landed', '/gone', '/busy', '/clip', '/passed', '/saved.csv']
    const marked = [...targets, '/shown.png', '/q?b=2&a=1', '/only']
    const body = [
      ...marked.map((path) => `<a rel="nofollow" href="${path}">marked</a>`),
      links([...targets.map((path) => `/go?to=${path}`), '/q?a=1&b=2']),
      '<img src="/shown.png" alt="A chart">',
    ].join(' ')
    site = await serve((req, res) => {
      const url = new URL(String(req.url), site.url)
      const to = url.searchParams.get('to')
      if (to) return redirect(res, to)
      if (url.pathname === '/passed') return redirect(res, '/end')
      if (url.pathname === '/gone') return res.writeHead(404).end()
      if (url.pathname === '/busy') return res.writeHead(503).end()
      if (url.pathname === '/clip') return reply(res, 'x', 'video/mp4')
      if (url.pathname === '/saved.csv') return reply(res, 'a,b\n', 'text/csv')
      if (url.pathname === '/shown.png') return reply(res, 'x', 'image/png')
      reply(res, html(String(req.url), url.pathname === '/' ? body : ''))
    })
    const result = await crawl(await options({ seeds: [`${site.url}/`], level: 1, attempts: 1 }))
    expect(result).toMatchObject({ pages: 4, failed: 2, files: 1, images: 1 })
    expect(result.skipped).toEqual([
      { url: `${site.url}/go?to=/clip`, reason: 'excluded media' },
      { url: `${site.url}/only`, reason: 'the site marked the link nofollow' },
    ])
  })
})

describe('start pages', () => {
  it('are all crawled, also past 25 queries on one path', async () => {
    site = await serve((req, res) => reply(res, html(String(req.url))))
    const seeds = Array.from({ length: 30 }, (_, i) => `${site.url}/item?id=${i + 1}`)
    const result = await crawl(await options({ seeds }))
    expect(result).toMatchObject({ pages: 30, skipped: [], seedFailed: false })
  })

  it('keep --scope path in the folder they redirect to', async () => {
    site = await serve((req, res) => {
      if (req.url === '/docs') return redirect(res, '/docs/')
      const body = req.url === '/docs/' ? links(['/docs/a', '/shop']) : ''
      reply(res, html(String(req.url), body))
    })
    await crawl(await options({ seeds: [`${site.url}/docs`], level: 1, scope: 'path' }))
    expect(site.requests).toEqual(['/robots.txt', '/docs', '/docs/', '/docs/a'])
  })

  it('keep their --scope path when a linked page only gets a slash', async () => {
    site = await serve((req, res) => {
      if (req.url === '/docs/guide') return redirect(res, '/docs/guide/')
      const tree: Record<string, string[]> = {
        '/docs/': ['/docs/guide'],
        '/docs/guide/': ['/docs/api'],
      }
      reply(res, html(String(req.url), links(tree[String(req.url)] ?? [])))
    })
    await crawl(await options({ seeds: [`${site.url}/docs/`], level: 2, scope: 'path' }))
    expect(site.requests).toEqual([
      '/robots.txt',
      '/docs/',
      '/docs/guide',
      '/docs/guide/',
      '/docs/api',
    ])
  })

  it('keep the typed --scope path when they redirect deeper', async () => {
    site = await serve((req, res) => {
      if (req.url === '/docs/') return redirect(res, '/docs/intro/start')
      const body = req.url === '/docs/intro/start' ? links(['/docs/api', '/shop']) : ''
      reply(res, html(String(req.url), body))
    })
    await crawl(await options({ seeds: [`${site.url}/docs/`], level: 1, scope: 'path' }))
    expect(site.requests).toEqual(['/robots.txt', '/docs/', '/docs/intro/start', '/docs/api'])
  })

  it('have their links followed where Chrome read them, not where HTTP was sent', async () => {
    site = await serve((req: IncomingMessage, res) => {
      const port = String(req.headers.host).split(':')[1]
      if (req.url === '/') return redirect(res, `http://localhost:${port}/app`)
      if (req.url === '/app') {
        return reply(res, '<!doctype html><title>App</title><body><div id="root"></div></body>')
      }
      reply(res, html(String(req.url)))
    })
    const seed = `${site.url}/`
    const rendered: string[] = []
    const renderer = async (): Promise<Renderer> => ({
      render: async (url) => {
        rendered.push(url)
        const body = html(url, url === seed ? links(['/next']) : '')
        return { status: 200, finalUrl: url, html: body, screenshots: [] }
      },
      fetchBytes: async () => ({ status: 404, headers: {}, body: Buffer.alloc(0) }),
      close: async () => {},
    })
    await crawl(await options({ seeds: [seed], level: 1, renderer, allowPrivate: true }))
    expect(rendered).toEqual([seed, `${site.url}/next`])
  })

  it('name their new site once when HTTP and Chrome both land there', async () => {
    const shell = '<!doctype html><title>App</title><body><div id="root"></div></body>'
    let other = ''
    site = await serve((req, res) => (req.url === '/' ? redirect(res, other) : reply(res, shell)))
    other = `${site.url.replace('127.0.0.1', 'localhost')}/app`
    const seed = `${site.url}/`
    const renderer = async (): Promise<Renderer> => ({
      render: async () => ({
        status: 200,
        finalUrl: other,
        html: html('App'),
        screenshots: [],
      }),
      fetchBytes: async () => ({ status: 404, headers: {}, body: Buffer.alloc(0) }),
      close: async () => {},
    })
    const lines: string[] = []
    const log = (line: string) => lines.push(line)
    await crawl(await options({ seeds: [seed], renderer, allowPrivate: true, log }))
    expect(lines.filter((line) => line.includes('redirected to'))).toEqual([
      `note ${seed}: redirected to ${other}; following its links there`,
    ])
  })
})

describe('pages that share a canonical address', () => {
  it('are each followed when only their pictures differ', async () => {
    site = await serve((req, res) => {
      const url = new URL(String(req.url), 'http://site')
      if (url.pathname.endsWith('.png')) return reply(res, `png ${url.pathname}`, 'image/png')
      if (url.pathname !== '/gallery') return reply(res, html(url.pathname))
      const n = Number(url.searchParams.get('page') ?? 1)
      const next = n < 4 ? links([`/gallery?page=${n + 1}`]) : ''
      const picture = `<a href="/photo/${n}"><img src="/img/${n}.png" width="300" height="300"></a>`
      reply(
        res,
        html(
          'Gallery',
          picture + next.replace(/>.*</, '>Next<'),
          '<link rel="canonical" href="/gallery">',
        ),
      )
    })
    const opts = await options({ seeds: [`${site.url}/gallery`], level: 5 })
    const result = await crawl(opts)
    const paths = (await rowsOf(opts.outDir)).map((row) => new URL(row.url).pathname)
    expect(paths.filter((path) => path.startsWith('/photo/')).sort()).toEqual([
      '/photo/1',
      '/photo/2',
      '/photo/3',
      '/photo/4',
    ])
    expect(result.images).toBe(4)
  })

  it.each([
    ['beside the page', 'chart.png'],
    ['at one address', '/logo.png'],
  ])('are copies when each has a new folder and the same picture %s', async (_name, src) => {
    let sessions = 0
    site = await serve((req, res) => {
      if (req.url?.endsWith('.png')) return reply(res, 'png', 'image/png')
      const picture = `<img src="${src}" width="300" height="300">`
      const next = `<a href="/s/${++sessions}/list">Next</a>`
      reply(res, html('List', picture + next, '<link rel="canonical" href="/list">'))
    })
    const result = await crawl(
      await options({ seeds: [`${site.url}/list`], level: 20, maxPages: 10 }),
    )
    expect(site.requests.filter((path) => path.endsWith('/list'))).toEqual(['/list', '/s/1/list'])
    expect(result).toMatchObject({ pages: 1, images: 1 })
  })
})

describe('capped', () => {
  it('is false when the page left waiting was written after all', async () => {
    site = await serve((req, res) => {
      if (req.url === '/old') return redirect(res, '/new')
      reply(res, html(String(req.url), req.url === '/' ? links(['/old', '/new']) : ''))
    })
    const result = await crawl(await options({ seeds: [`${site.url}/`], level: 1, maxPages: 2 }))
    expect(result).toMatchObject({ pages: 2, capped: false })
  })
})
