import { readFile } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { crawl, PROFILE_SKIP } from '../src/crawl.ts'
import { recordSite } from '../src/profiles.ts'
import type { Renderer } from '../src/renderer.ts'
import type { PageRecord } from '../src/types.ts'
import { addressKey, normalizeUrl, skipMatcher } from '../src/url.ts'
import { jsonl, options, tempDir } from './helpers.ts'
import { serve } from './server.ts'

let site: Awaited<ReturnType<typeof serve>>
afterEach(async () => {
  await site?.close()
  delete process.env.TRAWL_PROFILES_DIR
})

const html = (title: string, links: string[] = []) =>
  `<!doctype html><html lang="en"><head><title>${title}</title></head><body><main><h1>${title}</h1><p>This is the text of ${title}, long enough to be kept as the main text of the page.</p>${links.map((href) => `<a href="${href}">${href}</a>`).join(' ')}</main></body></html>`

const reply = (res: ServerResponse, status: number, body: string) => {
  res.writeHead(status, { 'content-type': 'text/html' })
  res.end(body)
}

describe('an address', () => {
  it('is requested as the page wrote it, less its tracking parameters', async () => {
    const written = [
      '/index.php?/category/12',
      '/show?b=2&a=x%20y',
      '/service?wsdl',
      '/search?q=caf%E9',
      '/search?q=caf%E8',
      '/caf%c3%a9',
    ]
    site = await serve((req, res) => {
      const at = String(req.url)
      if (at === '/') {
        const tracked = ['/file?sig=a%2Fb&utm_source=mail&id=7']
        return reply(res, 200, html('Home', [...written, ...tracked]))
      }
      const known = [...written, '/file?sig=a%2Fb&id=7'].includes(at)
      reply(res, known ? 200 : 404, html(at))
    })
    const result = await crawl(await options({ seeds: [`${site.url}/`], level: 1 }))
    expect(site.requests.slice(2).sort()).toEqual([...written, '/file?sig=a%2Fb&id=7'].sort())
    expect(result).toMatchObject({ pages: 8, failed: 0 })
  })

  it('is one address in two orders of its query or two spellings of a letter', async () => {
    site = await serve((req, res) =>
      reply(
        res,
        200,
        req.url === '/'
          ? html('Home', ['/list?a=1&b=2', '/list?b=2&a=1', '/caf%C3%A9', '/caf%c3%a9'])
          : html(String(req.url)),
      ),
    )
    const opts = await options({ seeds: [`${site.url}/`], level: 1 })
    await crawl(opts)
    const rows = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(rows.map((row) => row.url.replace(site.url, '')).sort()).toEqual([
      '/',
      '/caf%C3%A9',
      '/list?a=1&b=2',
    ])
    expect(site.requests.filter((path) => path.startsWith('/list'))).toEqual(['/list?a=1&b=2'])
  })

  it('keeps a query that starts with a question mark of its own', () => {
    const written = 'https://a.test/page??id=1'
    expect(normalizeUrl(written)).toBe(written)
    expect(normalizeUrl(`${written}&utm_source=mail`)).toBe(written)
    expect(addressKey(written)).not.toBe(addressKey('https://a.test/page?id=1'))
  })

  it('takes one place under the limit for each path, however its query is spelled', async () => {
    const filters = Array.from({ length: 20 }, (_, i) => i + 1)
    const links = filters.flatMap((n) => [`/list?f[]=${n}`, `/list?f%5B%5D=${n}`])
    site = await serve((req, res) =>
      reply(res, 200, html(String(req.url), req.url === '/' ? links : [])),
    )
    const result = await crawl(await options({ seeds: [`${site.url}/`], level: 1 }))
    expect(site.requests.slice(2).sort()).toEqual(filters.map((n) => `/list?f[]=${n}`).sort())
    expect(result).toMatchObject({ pages: 21, skipped: [] })
  })

  it.each([
    ['/list?f[]=1', '/list?f%5b%5D=1'],
    ['/list?at=10:30', '/list?at=10%3A30'],
    ['/search?q=a+b', '/search?q=a%20b'],
    ['/go?to=/a', '/go?to=%2Fa'],
    ['/search?q=x:%E9', '/search?q=x%3A%e9'],
    ['/%7Eanna/%61', '/~anna/a'],
    ['/s?%c3%a9=1&%D0%B0=2', '/s?%C3%A9=1&%d0%b0=2'],
    ['/s?b=2&%61=1', '/s?a=1&b=2'],
  ])('%s is the address %s', (one, other) => {
    expect(addressKey(`https://a.test${one}`)).toBe(addressKey(`https://a.test${other}`))
  })

  it.each([
    ['/a%2Fb', '/a/b'],
    ['/a+b', '/a%20b'],
    ['/s?a=1%26b=2', '/s?a=1&b=2'],
    ['/s?q=a%3Db', '/s?q=a=b'],
    ['/s?q%3Da', '/s?q=a'],
    ['/s?q=a%2Bb', '/s?q=a+b'],
    ['/s?q=a%3Bb', '/s?q=a;b'],
    ['/s?q=%2526', '/s?q=%26'],
    ['/s?q=%E9', '/s?q=%E8'],
    ['/s?q=%E9', '/s?q=%C3%A9'],
    ['/s?wsdl', '/s?wsdl='],
    ['/s?a=1&a=2', '/s?a=2&a=1'],
  ])('%s is not the address %s', (one, other) => {
    expect(addressKey(`https://a.test${one}`)).not.toBe(addressKey(`https://a.test${other}`))
  })
})

describe('--skip', () => {
  it.each([
    ['/café*', 'https://a.test/caf%C3%A9/menu'],
    ['/café*', 'https://a.test/caf%c3%a9/menu'],
    ['/caf%c3%a9*', 'https://a.test/caf%C3%A9/menu'],
    ['/my files/*', 'https://a.test/my%20files/a'],
  ])('%s matches %s', (pattern, url) => {
    expect(skipMatcher([pattern])(url)).toBe(true)
  })

  it('still tells upper from lower case', () => {
    expect(skipMatcher(['/Tag/*'])('https://a.test/tag/x')).toBe(false)
  })
})

describe('a crawl with a profile', () => {
  it('opens no link that signs out, deletes or unsubscribes, however it is spelled', async () => {
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    const seed = 'https://example.test/page'
    await recordSite('work', seed)
    const acts = [
      '/logout',
      '/Account/Logout',
      '/Account/LogOff',
      '/log-out',
      '/users/sign_out',
      '/Sign-Off?now=1',
      '/session?do=log_off',
      '/users/5/Delete',
      '/item?action=delete&id=5',
      '/Unsubscribe/7',
      '/session?do=log%6Fut',
      '/%6Cogout',
      '/log%2Dout',
      '/sign%5Fout',
      '/go?next=%2Fusers%2Fsign_out',
      '/go?next=%2Fsession%3Fdo%3Dlog_off',
      '/item?delete=5',
      '/item?id=5&Delete=1',
      '/?log-out=1',
      '/?logoff',
    ]
    // The author's own patterns keep upper and lower case apart: `/Reports` leaves `/reports` open.
    const own = ['/Reports', '/Private/*']
    // Good pages whose names hold the same letters.
    const reads = [
      '/blog-outline',
      '/catalog-offers',
      '/design-office',
      '/blog%2Doutline-2',
      '/search?q=blog-outline',
      '/reports',
    ]
    const opened: string[] = []
    const renderer: Renderer = {
      async render(url) {
        opened.push(url.replace('https://example.test', ''))
        const links = url === seed ? [...acts, '/Private/a', ...reads] : []
        return { status: 200, finalUrl: url, html: html(url, links), screenshots: [] }
      },
      async fetchBytes(url) {
        if (url.endsWith('/robots.txt')) return { status: 404, headers: {}, body: Buffer.alloc(0) }
        throw new Error('no file in this test')
      },
      async close() {},
    }
    const opts = await options({
      seeds: [seed],
      level: 1,
      browser: true,
      profile: 'work',
      skip: own,
      renderer: async () => renderer,
    })
    await crawl(opts)
    expect(opened.sort()).toEqual(['/page', ...reads].sort())
    const run = JSON.parse(await readFile(join(opts.outDir, 'run.json'), 'utf8'))
    expect(run.options.skip).toEqual([...PROFILE_SKIP, ...own])
  })
})
