import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { afterEach, describe, expect, it } from 'vitest'
import { AddressGuard } from '../src/address.ts'
import { crawl } from '../src/crawl.ts'
import { openRenderer } from '../src/fetch-browser.ts'
import { profileDir, recordSite } from '../src/profiles.ts'
import type { PageRecord } from '../src/types.ts'
import { available, hasChrome, jsonl, options, quarantineOf, tempDir } from './helpers.ts'
import { type FixtureServer, startFixture } from './server.ts'

const chrome = available('chrome', hasChrome())

let server: FixtureServer
afterEach(async () => {
  await server?.close()
  delete process.env.TRAWL_PROFILES_DIR
})

describe.skipIf(!chrome)('Chrome', () => {
  it('renders an app shell that plain HTTP sees as empty', async () => {
    server = await startFixture()
    const opts = await options({ seeds: [`${server.url}/app-shell.html`], renderer: undefined })
    await crawl(opts)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page?.via).toBe('browser')
    expect(page?.text).toContain('only exists after the page script runs')
  })

  it('renders a cookie-gated page through a saved profile', async () => {
    server = await startFixture()
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    await recordSite('test', server.url)
    // Stands in for `trawl login`: a session cookie saved in the profile.
    const context = await chromium.launchPersistentContext(profileDir('test'), {
      channel: 'chrome',
      headless: true,
    })
    await context.addCookies([
      {
        name: 'session',
        value: 'ok',
        url: server.url,
        expires: Math.floor(Date.now() / 1000) + 3600,
      },
    ])
    await context.close()

    const opts = await options({
      seeds: [`${server.url}/members.html`],
      browser: true,
      profile: 'test',
      renderer: undefined,
      userAgent: null,
    })
    await crawl(opts)
    const [page] = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
    expect(page?.title).toBe('Members')
    expect(page?.text).toContain('Only signed-in members')
    const members = server.requests.find((r) => r.path === '/members.html')
    expect(members?.cookie).toContain('session=ok')
    expect(members?.userAgent).toMatch(/Chrome\//)
    expect(members?.userAgent).not.toContain('trawl')
  })

  it('sends a profile’s cookies to its own site only when it downloads files', async () => {
    // Cookies ignore the port, so Chrome would send this one to both servers.
    const other = await startFixture()
    const links = ['/data/own.csv', '/data/moved.csv']
    const seen: { path: string; cookie: string }[] = []
    const agents = new Set<string>()
    const own = createServer((req, res) => {
      const path = req.url ?? '/'
      seen.push({ path, cookie: req.headers.cookie ?? '' })
      agents.add(req.headers['user-agent'] ?? '')
      if (path === '/robots.txt') return res.writeHead(404).end('none')
      if (path === links[0])
        return res.writeHead(200, { 'content-type': 'text/csv' }).end('a,b\n1,2\n')
      if (path === links[1])
        return res.writeHead(302, { location: `${other.url}/data/table.csv?hop=1` }).end()
      const hrefs = path === '/moved' ? [links[1]] : [...links, `${other.url}/data/table.csv`]
      const anchors = hrefs.map((href) => `<a href="${href}">${href}</a>`)
      return res
        .writeHead(200, { 'content-type': 'text/html' })
        .end(`<main><h1>Reports</h1><p>Three files to download.</p>${anchors.join(' ')}</main>`)
    })
    await new Promise<void>((resolve) => own.listen(0, '127.0.0.1', resolve))
    const seed = `http://127.0.0.1:${(own.address() as AddressInfo).port}/reports`
    try {
      process.env.TRAWL_PROFILES_DIR = await tempDir()
      await recordSite('test', seed)
      const context = await chromium.launchPersistentContext(profileDir('test'), {
        channel: 'chrome',
        headless: true,
      })
      await context.addCookies([
        {
          name: 'session',
          value: 'ok',
          url: seed,
          expires: Math.floor(Date.now() / 1000) + 3600,
        },
      ])
      await context.close()

      const settings = {
        seeds: [seed],
        level: 1,
        browser: true,
        profile: 'test',
        renderer: undefined,
        userAgent: null,
        cacheDir: await tempDir(),
      }
      expect(await crawl(await options(settings))).toMatchObject({ pages: 1, files: 3 })
      expect(seen.find((request) => request.path === links[0])?.cookie).toContain('session=ok')
      expect(other.requests.map((request) => request.path).sort()).toEqual([
        '/data/table.csv',
        '/data/table.csv?hop=1',
        '/robots.txt',
      ])

      // The profile's own site chose where this file is, so nothing of it comes from the cache.
      const before = other.requests.length
      const again = { ...settings, seeds: [new URL('/moved', seed).href] }
      expect(await crawl(await options(again))).toMatchObject({ pages: 1, files: 1 })
      expect(other.requests.slice(before).map((request) => request.path)).toEqual([
        '/robots.txt',
        '/data/table.csv?hop=1',
      ])
      expect(other.requests.map((request) => request.cookie).filter(Boolean)).toEqual([])
      // One browser for the sites, and a bot check that refuses the trawl token is not tripped.
      expect(new Set(other.requests.map((request) => request.userAgent))).toEqual(agents)
    } finally {
      await other.close()
      await new Promise((resolve) => own.close(resolve))
    }
  })

  it('downloads images and files through Chrome, and every request ends with the trawl token', async () => {
    server = await startFixture()
    const opts = await options({
      seeds: [`${server.url}/kinds.html`],
      level: 1,
      browser: true,
      renderer: undefined,
      userAgent: null,
    })
    const result = await crawl(opts)
    expect(result.images).toBe(1)
    expect(result.files).toBe(2)
    const leaves = server.requests.filter((r) =>
      ['/docs/report.pdf', '/data/table.csv', '/img/chart.png'].includes(r.path),
    )
    // The chart is asked for twice: once by the rendered page itself, once to download it.
    expect([...new Set(leaves.map((r) => r.path))].sort()).toEqual([
      '/data/table.csv',
      '/docs/report.pdf',
      '/img/chart.png',
    ])
    const page = server.requests.find((r) => r.path === '/kinds.html')
    expect(page?.userAgent).toMatch(
      / trawl\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/mjeightyfive\/trawl\)$/,
    )
    for (const request of server.requests) {
      expect(request.userAgent).toMatch(/Chrome\//)
      expect(request.userAgent).toMatch(
        / trawl\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/mjeightyfive\/trawl\)$/,
      )
      expect(request.userAgent).not.toContain('test-agent')
    }
  })

  it('screenshots canvas and unlabelled SVG charts, not labelled icons', async () => {
    server = await startFixture()
    const opts = await options({
      seeds: [`${server.url}/charts.html`],
      browser: true,
      screenshots: true,
      renderer: undefined,
    })
    const result = await crawl(opts)
    expect(result.images).toBe(2)
    const images = await jsonl<{ src: string; file: string; caption: string }>(
      join(opts.outDir, 'images.jsonl'),
    )
    expect(images.map((i) => i.src.split('#')[1])).toEqual(['canvas-1', 'svg-2'])
    expect(images[0]?.caption).toBe('canvas screenshot, 400×300')
    for (const image of images) expect(quarantineOf(join(opts.outDir, image.file))).toBeNull()
  })

  it('gives up on a page after --timeout, not after 30 s', async () => {
    // A server that accepts the request and never answers.
    const silent = createServer(() => {})
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    const { port } = silent.address() as AddressInfo
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 1_000 })
    const started = Date.now()
    try {
      await expect(
        renderer.render(`http://127.0.0.1:${port}/`, { screenshots: false }),
      ).rejects.toThrow(/Timeout 1000ms/)
      expect(Date.now() - started).toBeLessThan(10_000)
    } finally {
      await renderer.close()
      silent.closeAllConnections()
      await new Promise<void>((resolve) => silent.close(() => resolve()))
    }
  })

  it("passes the main response's headers through, with no notes on a clean render", async () => {
    server = await startFixture()
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 10_000 })
    try {
      const result = await renderer.render(`${server.url}/chain/0.html`, { screenshots: true })
      expect(result.headers?.['content-type']).toMatch(/text\/html/)
      expect(result.notes).toEqual([])
      expect(renderer.userAgent).toMatch(/Chrome\//)
      expect(renderer.userAgent).toMatch(
        / trawl\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/mjeightyfive\/trawl\)$/,
      )
    } finally {
      await renderer.close()
    }
  })

  it('keeps a rendered page from installing a service worker', async () => {
    server = await startFixture()
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 10_000 })
    try {
      const result = await renderer.render(`${server.url}/service-worker.html`, {
        screenshots: false,
      })
      expect(result.html).toContain('<p id="out">asked</p>')
      expect(server.hits('/sw.js')).toBe(0)
    } finally {
      await renderer.close()
    }
  })

  it('aborts a request to an address the run refuses, before Chrome sends it', async () => {
    server = await startFixture()
    // A run whose seeds were all public: the fixture's loopback address is refused.
    const addresses = new AddressGuard([])
    const renderer = await openRenderer({
      profile: null,
      headless: true,
      timeoutMs: 10_000,
      addresses,
    })
    try {
      await expect(
        renderer.render(`${server.url}/chain/0.html`, { screenshots: false }),
      ).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/)
      expect(server.requests).toEqual([])
    } finally {
      await renderer.close()
      await addresses.close()
    }
  })

  it('fetches bytes through Chrome’s own network stack, with Sec-Fetch headers and no redirects followed', async () => {
    const seen: { path: string; secFetchMode: string }[] = []
    const site = createServer((req, res) => {
      seen.push({
        path: req.url ?? '',
        secFetchMode: String(req.headers['sec-fetch-mode'] ?? ''),
      })
      if (req.url === '/hop') {
        res.writeHead(302, { location: '/landed' })
        res.end()
        return
      }
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="report.pdf"',
      })
      res.end(Buffer.from('%PDF-1.4 body'))
    })
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    const { port } = site.address() as AddressInfo
    const base = `http://127.0.0.1:${port}`
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 10_000 })
    try {
      const redirect = await renderer.fetchBytes(`${base}/hop`, { maxBytes: 1_000 })
      expect(redirect.status).toBe(302)
      expect(redirect.headers.location).toBe('/landed')
      expect(redirect.body.byteLength).toBe(0)

      const pdf = await renderer.fetchBytes(`${base}/report.pdf`, { maxBytes: 1_000 })
      expect(pdf.status).toBe(200)
      expect(pdf.headers['content-type']).toBe('application/pdf')
      expect(pdf.body.toString('utf8')).toBe('%PDF-1.4 body')

      expect(seen).toEqual([
        { path: '/hop', secFetchMode: 'navigate' },
        { path: '/report.pdf', secFetchMode: 'navigate' },
      ])
    } finally {
      await renderer.close()
      site.closeAllConnections()
      await new Promise<void>((resolve) => site.close(() => resolve()))
    }
  })

  it('gives up on fetchBytes after --timeout when the response body never finishes', async () => {
    const silent = createServer((_, res) => {
      res.writeHead(200, { 'content-type': 'application/pdf' })
      res.flushHeaders()
      res.write('%PDF-1.4 partial')
    })
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    const { port } = silent.address() as AddressInfo
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 1_000 })
    const started = Date.now()
    try {
      await expect(
        renderer.fetchBytes(`http://127.0.0.1:${port}/file.pdf`, { maxBytes: 1_000 }),
      ).rejects.toThrow(/Timeout 1000ms/)
      expect(Date.now() - started).toBeLessThan(10_000)
    } finally {
      await renderer.close()
      silent.closeAllConnections()
      await new Promise<void>((resolve) => silent.close(() => resolve()))
    }
  })

  it('expands content disclosures without activating page controls', async () => {
    const body = `<!doctype html><html><body>
      <nav>
        <details id="nav-details"><summary>Navigation details</summary><p>Navigation text</p></details>
        <button id="nav" type="button" aria-expanded="false" aria-controls="nav-panel">Menu</button>
      </nav>
      <main>
        <details id="content-details"><summary>Summary</summary><p>Inside details</p></details>
        <section>
          <h2 id="outer" tabindex="0" aria-expanded="false" aria-controls="outer-panel" data-state="closed">Section</h2>
          <div id="outer-panel"></div>
        </section>
        <button id="stuck" type="button" aria-expanded="false" aria-controls="stuck-panel">Stuck disclosure</button>
        <button id="plain" type="button" aria-expanded="false">Plain control</button>
        <div id="state" aria-expanded="false" data-state="closed">Generic stateful element</div>
        <h3 id="rolelink" role="link" tabindex="0" aria-expanded="false" data-state="closed">Linked heading</h3>
        <button id="dialog" type="button" aria-expanded="false" aria-controls="dialog-panel" aria-haspopup="dialog">Disclaimer</button>
        <button id="combo" type="button" role="combobox" aria-expanded="false" aria-controls="options">Sort</button>
        <a id="link" href="/moved" aria-expanded="false" data-state="closed">Related page</a>
        <form action="/submitted">
          <button id="form" aria-expanded="false" aria-controls="form-panel" data-state="closed">Form disclosure</button>
        </form>
        <div hidden>
          <button id="hidden" type="button" aria-expanded="false" aria-controls="hidden-panel">Hidden disclosure</button>
        </div>
        <table><tr><td><button id="table" type="button" aria-expanded="false" aria-controls="studies">11 Studies</button></td></tr></table>
      </main>
      <script>
        const mark = (name) => {
          document.body.dataset[name] = 'clicked'
        }
        for (const name of ['nav', 'plain', 'state', 'rolelink', 'dialog', 'combo', 'link', 'form', 'hidden', 'table']) {
          document.getElementById(name).addEventListener('click', () => mark(name))
        }
        const stuck = document.getElementById('stuck')
        stuck.addEventListener('click', () => {
          document.body.dataset.stuck = String(Number(document.body.dataset.stuck ?? '0') + 1)
        })
        const outer = document.getElementById('outer')
        outer.addEventListener('click', () => {
          mark('outer')
          outer.setAttribute('aria-expanded', 'true')
          outer.dataset.state = 'open'
          const inner = document.createElement('button')
          inner.id = 'inner'
          inner.type = 'button'
          inner.textContent = 'Question'
          inner.setAttribute('aria-expanded', 'false')
          inner.setAttribute('aria-controls', 'inner-panel')
          inner.dataset.state = 'closed'
          const panel = document.createElement('div')
          panel.id = 'inner-panel'
          inner.addEventListener('click', () => {
            mark('inner')
            inner.setAttribute('aria-expanded', 'true')
            inner.dataset.state = 'open'
            panel.textContent = 'Nested answer'
          })
          document.getElementById('outer-panel').replaceChildren(inner, panel)
        })
      </script>
    </body></html>`
    const site = createServer((_, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(body)
    })
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    const { port } = site.address() as AddressInfo
    const base = `http://127.0.0.1:${port}`
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 10_000 })
    try {
      const result = await renderer.render(`${base}/`, { screenshots: false })
      expect(result.finalUrl).toBe(`${base}/`)
      expect(result.html).toContain('<details id="content-details" open="">')
      expect(result.html).toContain('<details id="nav-details">')
      expect(result.html).toContain('Nested answer')
      expect(result.html).toContain('data-outer="clicked"')
      expect(result.html).toContain('data-inner="clicked"')
      expect(result.html).toContain('data-stuck="1"')
      for (const name of [
        'nav',
        'plain',
        'state',
        'rolelink',
        'dialog',
        'combo',
        'link',
        'form',
        'hidden',
        'table',
      ]) {
        expect(result.html).not.toContain(`data-${name}="clicked"`)
      }
    } finally {
      await renderer.close()
      site.closeAllConnections()
      await new Promise<void>((resolve) => site.close(() => resolve()))
    }
  })

  it('caps disclosure expansion at 100 controls', async () => {
    const buttons = Array.from(
      { length: 101 },
      (_, index) =>
        `<button type="button" aria-expanded="false" aria-controls="panel-${index}">Disclosure ${index}</button>`,
    ).join('')
    const body = `<!doctype html><html><body><main>${buttons}</main>
      <script>
        for (const button of document.querySelectorAll('button')) {
          button.addEventListener('click', () => {
            document.body.dataset.clicks = String(
              Number(document.body.dataset.clicks ?? '0') + 1,
            )
            button.setAttribute('aria-expanded', 'true')
          })
        }
      </script>
    </body></html>`
    const site = createServer((_, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(body)
    })
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    const { port } = site.address() as AddressInfo
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 10_000 })
    try {
      const result = await renderer.render(`http://127.0.0.1:${port}/`, {
        screenshots: false,
      })
      expect(result.html).toContain('data-clicks="100"')
      expect(result.html).not.toContain('data-clicks="101"')
    } finally {
      await renderer.close()
      site.closeAllConnections()
      await new Promise<void>((resolve) => site.close(() => resolve()))
    }
  })

  it('expands a closed disclosure button inside a heading that has no aria-controls yet', async () => {
    const body = `<!doctype html><html><body>
<main>
  <section>
    <h3><button id="faq" type="button" aria-expanded="false" data-state="closed">What is it?</button></h3>
    <div id="faq-slot"></div>
  </section>
  <p><button id="more" type="button" aria-expanded="false" data-state="closed">Show more</button></p>
  <h2 id="both" aria-expanded="false" data-state="closed"><button id="inner-both" type="button" aria-expanded="false" data-state="closed">Both</button></h2>
</main>
<script>
  const faq = document.getElementById('faq')
  faq.addEventListener('click', () => {
    faq.setAttribute('aria-expanded', 'true')
    faq.dataset.state = 'open'
    faq.setAttribute('aria-controls', 'faq-panel')
    const panel = document.createElement('div')
    panel.id = 'faq-panel'
    panel.textContent = 'Mounted answer text'
    document.getElementById('faq-slot').replaceChildren(panel)
  })
  document.getElementById('more').addEventListener('click', () => { document.body.dataset.more = 'clicked' })
  const both = document.getElementById('both')
  both.addEventListener('click', () => {
    document.body.dataset.toggles = String(Number(document.body.dataset.toggles ?? '0') + 1)
  })
</script>
    </body></html>`
    const site = createServer((_, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(body)
    })
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    const { port } = site.address() as AddressInfo
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 10_000 })
    try {
      const result = await renderer.render(`http://127.0.0.1:${port}/`, { screenshots: false })
      expect(result.html).toContain('id="faq-panel"')
      expect(result.html).not.toContain('data-more="clicked"')
      expect(result.html).toContain('data-toggles="1"')
    } finally {
      await renderer.close()
      site.closeAllConnections()
      await new Promise<void>((resolve) => site.close(() => resolve()))
    }
  })

  it('leaves a heading button inside a heading in a form or table alone', async () => {
    const body = `<!doctype html><html><body>
<main>
  <form>
    <h3><button id="form-heading" type="button" aria-expanded="false" data-state="closed">Form question</button></h3>
  </form>
  <table><tr><td><h4><button id="table-heading" type="button" aria-expanded="false" data-state="closed">Table question</button></h4></td></tr></table>
</main>
<script>
  document.getElementById('form-heading').addEventListener('click', () => {
    document.body.dataset.formHeading = 'clicked'
  })
  document.getElementById('table-heading').addEventListener('click', () => {
    document.body.dataset.tableHeading = 'clicked'
  })
</script>
    </body></html>`
    const site = createServer((_, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(body)
    })
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    const { port } = site.address() as AddressInfo
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 10_000 })
    try {
      const result = await renderer.render(`http://127.0.0.1:${port}/`, { screenshots: false })
      expect(result.html).not.toContain('data-form-heading="clicked"')
      expect(result.html).not.toContain('data-table-heading="clicked"')
    } finally {
      await renderer.close()
      site.closeAllConnections()
      await new Promise<void>((resolve) => site.close(() => resolve()))
    }
  })

  // The class is concatenated so `animate-pulse` is absent from the page script. The rendered
  // HTML includes that script, and the assertion has to see the mounted skeleton only.
  function lazyDisclosureBody(refsPath: string): string {
    return `<!doctype html><html><body>
<main>
  <h1>Article</h1>
  <div style="height: 3000px">Long text</div>
  <h2 id="refs-trigger" aria-expanded="false" data-state="closed">References</h2>
  <div id="refs"></div>
</main>
<script>
  const trigger = document.getElementById('refs-trigger')
  const refs = document.getElementById('refs')
  trigger.addEventListener('click', () => {
    trigger.setAttribute('aria-expanded', 'true')
    trigger.dataset.state = 'open'
    const marker = 'animate-' + 'pulse'
    refs.innerHTML = '<div class="' + marker + '">.</div><div class="' + marker + '">.</div>'
    new IntersectionObserver((entries, observer) => {
      if (!entries.some((e) => e.isIntersecting)) return
      observer.disconnect()
      fetch('${refsPath}').then((r) => r.text()).then((html) => { refs.innerHTML = html })
    }).observe(refs)
  })
</script>
</body></html>`
  }

  it('reads lazily loaded disclosure content once its skeleton is replaced', async () => {
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const site = createServer((req, res) => {
      if (req.url === '/refs') {
        const timer = setTimeout(() => {
          timers.delete(timer)
          if (res.destroyed || res.writableEnded) return
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(
            '<ol><li><a href="https://pubmed.ncbi.nlm.nih.gov/12345678/">Ref one</a></li></ol>',
          )
        }, 1_000)
        timers.add(timer)
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(lazyDisclosureBody('/refs'))
    })
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    const { port } = site.address() as AddressInfo
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 10_000 })
    try {
      const result = await renderer.render(`http://127.0.0.1:${port}/`, { screenshots: false })
      expect(result.html).toContain('pubmed.ncbi.nlm.nih.gov/12345678')
      expect(result.html).not.toContain('animate-pulse')
      expect(result.notes).toEqual([])
    } finally {
      await renderer.close()
      for (const timer of timers) clearTimeout(timer)
      site.closeAllConnections()
      await new Promise<void>((resolve) => site.close(() => resolve()))
    }
  }, 30_000)

  it('gives up waiting on a lazy skeleton that never resolves, and says so', async () => {
    const site = createServer((req, res) => {
      if (req.url === '/never') return
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(lazyDisclosureBody('/never'))
    })
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    const { port } = site.address() as AddressInfo
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 10_000 })
    try {
      const started = Date.now()
      const result = await renderer.render(`http://127.0.0.1:${port}/`, { screenshots: false })
      expect(Date.now() - started).toBeLessThan(20_000)
      expect(result.html).toContain('animate-pulse')
      expect(result.notes).toEqual([
        expect.stringMatching(/^Some opened sections were still loading after/),
      ])
    } finally {
      await renderer.close()
      site.closeAllConnections()
      await new Promise<void>((resolve) => site.close(() => resolve()))
    }
  }, 30_000)
})
