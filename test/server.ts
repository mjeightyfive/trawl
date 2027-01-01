import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

const SITE = join(import.meta.dirname, 'fixtures', 'site')

export interface FixtureRequest {
  path: string
  at: number
  userAgent: string
  cookie: string
  /** The Host header, port included. */
  host: string
  ifNoneMatch: string
}

export interface FixtureServer {
  url: string
  requests: FixtureRequest[]
  hits: (path: string) => number
  /** Which revision `/etag.html` serves. A test raises it to change the page and its ETag. */
  revision: number
  close: () => Promise<void>
}

export type Variant =
  | { type: 'site'; crawlDelay?: number }
  | { type: 'challenge'; vendor: 'vercel' | 'cloudflare' }

/** A one-page PDF whose text layer says `text`, with a correct cross-reference table. */
export function tinyPdf(text: string): Buffer {
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((object, i) => {
    offsets.push(body.length)
    body += `${i + 1} 0 obj\n${object}\nendobj\n`
  })
  const xref = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(body, 'latin1')
}

// The PNG signature and nothing else: trawl stores images without decoding them.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

function send(
  res: ServerResponse,
  status: number,
  type: string,
  body: string | Buffer,
  headers = {},
) {
  res.writeHead(status, { 'content-type': type, ...headers })
  res.end(body)
}

const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`

const withCanonical = (title: string, canonical: string, body: string) =>
  `<!doctype html><html lang="en"><head><title>${title}</title><link rel="canonical" href="${canonical}"></head><body><main><h1>${title}</h1>${body}</main></body></html>`

async function site(
  req: IncomingMessage,
  res: ServerResponse,
  variant: { crawlDelay?: number },
  hits: (p: string) => number,
  revision: number,
) {
  const url = new URL(req.url ?? '/', 'http://fixture')
  const path = url.pathname

  if (path === '/robots.txt') {
    const delay = variant.crawlDelay ? `Crawl-delay: ${variant.crawlDelay}\n` : ''
    return send(res, 200, 'text/plain', `User-agent: *\nDisallow: /private/\n${delay}`)
  }
  if (path === '/flaky.html') {
    if (hits(path) === 1) return send(res, 429, 'text/html', 'slow down', { 'retry-after': '1' })
    return send(
      res,
      200,
      'text/html',
      page(
        'Flaky',
        '<p>Second time lucky, after honouring the Retry-After header the server sent with its 429.</p>',
      ),
    )
  }
  if (path === '/etag.html') {
    const etag = `"r${revision}"`
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag })
      return res.end()
    }
    return send(
      res,
      200,
      'text/html',
      page(
        `Revision ${revision}`,
        `<p>Revision ${revision} of a page that sends an ETag and answers 304 while it is unchanged.</p>`,
      ),
      { etag },
    )
  }
  if (path === '/area/start.html') {
    // A sibling host on this server's port: every name under .localhost is this machine.
    const port = (req.headers.host ?? '').split(':')[1] ?? ''
    return send(
      res,
      200,
      'text/html',
      page(
        'Area',
        `<p>Links inside this folder, elsewhere on this host, and on a sibling host.</p><a href="/area/inside.html">inside</a> <a href="/chain/0.html">elsewhere</a> <a href="http://docs.trawl.localhost:${port}/chain/1.html">sibling</a>`,
      ),
    )
  }
  if (path === '/area/inside.html') {
    return send(
      res,
      200,
      'text/html',
      page('Inside', '<p>A page in the same folder as the start of the area.</p>'),
    )
  }
  if (path === '/moved') return send(res, 301, 'text/html', '', { location: '/chain/1.html' })
  if (path === '/redirect') {
    return send(res, 302, 'text/html', '', { location: url.searchParams.get('to') ?? '/' })
  }
  if (path === '/away.html') {
    const to = encodeURIComponent(url.searchParams.get('to') ?? '/')
    return send(
      res,
      200,
      'text/html',
      page(
        'Away',
        `<p>A page whose one link redirects somewhere else.</p><a href="/redirect?to=${to}">away</a>`,
      ),
    )
  }
  if (path === '/skip-hops.html') {
    return send(
      res,
      200,
      'text/html',
      page(
        'Skip hops',
        '<p>Links that redirect into a path the crawl was told to skip.</p><a href="/redirect?to=%2Ftag%2F1.html">tag</a> <a href="/moved-data.csv">data</a>',
      ),
    )
  }
  if (path === '/moved-data.csv') {
    return send(res, 302, 'text/html', '', { location: '/tag/data.csv' })
  }
  if (path === '/go-private') {
    return send(res, 302, 'text/html', '', { location: '/private/landing.html' })
  }
  if (path === '/private/landing.html') {
    return send(
      res,
      200,
      'text/html',
      page('Private', '<p>A page under a path that robots.txt disallows for every crawler.</p>'),
    )
  }
  if (path === '/loop-a') return send(res, 302, 'text/html', '', { location: '/loop-b' })
  if (path === '/loop-b') return send(res, 302, 'text/html', '', { location: '/loop-a' })
  if (path === '/canon-a.html' || path === '/canon-b.html') {
    return send(
      res,
      200,
      'text/html',
      `<!doctype html><html><head><title>Canon</title><link rel="canonical" href="/canon-a.html"></head><body><p>The same article under two addresses, which the canonical link says are one page.</p><p><a href="/canon-a.html">The original</a></p></body></html>`,
    )
  }
  if (path === '/canonicals.html') {
    return send(
      res,
      200,
      'text/html',
      page(
        'Canonicals',
        '<p><a href="/shared-root-1.html">one</a> <a href="/shared-root-2.html">two</a> <a href="/syndicated-1.html">first copy</a> <a href="/syndicated-2.html">second copy</a></p>',
      ),
    )
  }
  const sharedRoot = /^\/shared-root-([12])\.html$/.exec(path)
  if (sharedRoot) {
    const n = sharedRoot[1]
    return send(
      res,
      200,
      'text/html',
      withCanonical(
        `Shared root ${n}`,
        '/',
        `<p>Article ${n}, on a site that names its home page as every page's canonical.</p>`,
      ),
    )
  }
  if (path === '/syndicated-1.html' || path === '/syndicated-2.html') {
    return send(
      res,
      200,
      'text/html',
      withCanonical(
        'Syndicated',
        'https://elsewhere.example/article',
        '<p>A syndicated article whose canonical is the original on another site.</p>',
      ),
    )
  }
  if (path === '/points-ahead.html') {
    return send(
      res,
      200,
      'text/html',
      withCanonical(
        'Points ahead',
        '/pointed-at.html',
        '<p>A page that names another page as its canonical. <a href="/pointed-at.html">That page</a> says something else.</p>',
      ),
    )
  }
  if (path === '/pointed-at.html') {
    return send(
      res,
      200,
      'text/html',
      page(
        'Pointed at',
        '<p>The page another page named as its canonical, with text of its own.</p>',
      ),
    )
  }
  if (path === '/bounces.html') {
    return send(
      res,
      200,
      'text/html',
      page(
        'Bounces',
        '<p>Two links that redirect back here, then three real pages.</p><a href="/redirect?to=%2Fbounces.html&amp;via=1">back</a> <a href="/redirect?to=%2Fbounces.html&amp;via=2">again</a> <a href="/chain/1.html">one</a> <a href="/chain/2.html">two</a> <a href="/chain/3.html">three</a>',
      ),
    )
  }
  if (path === '/dups.html') {
    return send(
      res,
      200,
      'text/html',
      page(
        'Dups',
        '<p><a href="/canon-a.html">A</a> <a href="/canon-b.html">B</a> <a href="/moved">moved</a> <a href="/chain/1.html">one</a></p>',
      ),
    )
  }
  if (path === '/trap') {
    const n = Number(url.searchParams.get('page') ?? '1')
    return send(
      res,
      200,
      'text/html',
      page(
        `Trap ${n}`,
        `<p>An endless calendar that always has a next page to offer.</p><a href="/trap?page=${n + 1}">next</a>`,
      ),
    )
  }
  if (path === '/latin1.html') {
    const html = page('Latin', '<p>Café crème – naïve façade, served as windows-1252 bytes.</p>')
    return send(
      res,
      200,
      'text/html; charset=windows-1252',
      Buffer.from(html.replace('–', '\u0096'), 'latin1'),
    )
  }
  if (path === '/service-worker.html') {
    const script =
      '<script>document.getElementById("out").textContent = "asked"; navigator.serviceWorker.register("/sw.js").catch(() => {})</script>'
    return send(
      res,
      200,
      'text/html',
      page('Worker', `<p id="out">A page that asks to install a service worker.</p>${script}`),
    )
  }
  if (path === '/sw.js') return send(res, 200, 'text/javascript', '')
  if (path === '/members.html') {
    if (!/\bsession=ok\b/.test(req.headers.cookie ?? '')) {
      return send(res, 200, 'text/html', page('Sign in', '<form><input name="user"></form>'))
    }
    return send(
      res,
      200,
      'text/html',
      page(
        'Members',
        '<p>Only signed-in members see this paragraph about their saved reading list.</p>',
      ),
    )
  }
  if (path.startsWith('/..-/')) {
    return send(
      res,
      200,
      'text/html',
      page('Escape', '<p>A page whose address climbs out of the output folder.</p>'),
    )
  }
  if (path.startsWith('/limit/')) {
    return send(res, 429, 'text/html', 'come back later', { 'retry-after': '3600' })
  }
  if (path === '/download/report')
    return send(res, 200, 'application/pdf', tinyPdf('Cached report'))
  if (path === '/raw.html') {
    return send(
      res,
      200,
      'text/html',
      page(
        'Raw',
        '<p><a href="/raw/plain.csv">plain</a> <a href="/raw/octet.csv">octet</a> <a href="/raw/untyped.json">untyped</a> <a href="/raw/fake.pdf">fake</a></p>',
      ),
    )
  }
  if (path === '/raw/plain.csv') return send(res, 200, 'text/plain; charset=utf-8', 'a,b\n1,2\n')
  if (path === '/raw/octet.csv') return send(res, 200, 'application/octet-stream', 'a,b\n3,4\n')
  if (path === '/raw/untyped.json') {
    res.writeHead(200)
    return res.end('{"a":1}')
  }
  if (path === '/raw/fake.pdf')
    return send(res, 200, 'text/html', page('Fake', '<p>Not a PDF.</p>'))
  if (path === '/busy') return send(res, 503, 'text/html', 'busy', { 'retry-after': '3' })
  if (path === '/docs/report.pdf')
    return send(res, 200, 'application/pdf', tinyPdf('Annual report text'))
  if (path === '/data/table.csv') return send(res, 200, 'text/csv', 'week,cortisol\n1,20\n8,14\n')
  if (path === '/media/clip.mp4') return send(res, 200, 'video/mp4', Buffer.alloc(64))
  if (path === '/many-images.html') {
    const n = Number(url.searchParams.get('n') ?? '1')
    const images = Array.from(
      { length: n },
      (_, i) =>
        `<p><img src="/blob/${i + 1}.png" alt="Blob ${i + 1}" width="300" height="200"></p>`,
    ).join('')
    return send(
      res,
      200,
      'text/html',
      page(
        'Many images',
        `<p>A page with ${n} pictures of a thousand bytes each, for the download budget.</p>${images}`,
      ),
    )
  }
  // A thousand bytes, different for each n: the PNG signature, then n repeated.
  const blob = /^\/blob\/(\d+)\.png$/.exec(path)
  if (blob) {
    const body = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(992, Number(blob[1]))])
    return send(res, 200, 'image/png', body)
  }
  if (path.startsWith('/img/')) return send(res, 200, 'image/png', PNG)

  try {
    const file = path.endsWith('/') ? `${path}index.html` : path
    const html = await readFile(join(SITE, file))
    return send(res, 200, 'text/html; charset=utf-8', html)
  } catch {
    return send(res, 404, 'text/html', page('Not found', '<p>Nothing here.</p>'))
  }
}

function challenge(res: ServerResponse, vendor: 'vercel' | 'cloudflare') {
  if (vendor === 'vercel') {
    return send(res, 429, 'text/html', '<!doctype html><title>Vercel Security Checkpoint</title>', {
      'x-vercel-mitigated': 'challenge',
    })
  }
  return send(res, 403, 'text/html', '<!doctype html><title>Just a moment...</title>', {
    'cf-mitigated': 'challenge',
  })
}

export async function startFixture(variant: Variant = { type: 'site' }): Promise<FixtureServer> {
  const requests: FixtureRequest[] = []
  const hits = (path: string) => requests.filter((r) => r.path === path).length
  const fixture: FixtureServer = { url: '', requests, hits, revision: 1, close: async () => {} }
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://fixture').pathname
    requests.push({
      path: `${path}${new URL(req.url ?? '/', 'http://fixture').search}`,
      at: Date.now(),
      userAgent: req.headers['user-agent'] ?? '',
      cookie: req.headers.cookie ?? '',
      host: req.headers.host ?? '',
      ifNoneMatch: req.headers['if-none-match'] ?? '',
    })
    const pathOnly = (p: string) => requests.filter((r) => r.path.split('?')[0] === p).length
    const handled =
      variant.type === 'challenge'
        ? challenge(res, variant.vendor)
        : site(req, res, variant, pathOnly, fixture.revision)
    Promise.resolve(handled).catch(() => send(res, 500, 'text/plain', 'fixture error'))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  fixture.url = `http://127.0.0.1:${port}`
  fixture.close = () =>
    new Promise((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  return fixture
}

/** A server for one test: `handler` answers every request except robots.txt, which is a 404. */
export async function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; requests: string[]; close: () => Promise<void> }> {
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(req.url ?? '')
    if (req.url === '/robots.txt') return send(res, 404, 'text/plain', 'none')
    handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
