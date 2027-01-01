import { mkdir, readdir, readFile, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AddressGuard, addressClass, RefusedAddressError, refusedReason } from '../src/address.ts'
import { DiskCache } from '../src/cache.ts'
import { detectChallenge, looksLikeAppShell } from '../src/detect.ts'
import { type FetchedResponse, parseRetryAfter } from '../src/fetch-http.ts'
import { challengeText, isPermanentError } from '../src/fetcher.ts'
import { HostQueue } from '../src/hosts.ts'
import { Output, urlToPath } from '../src/output.ts'
import { profileRefusal, profileSites, recordSite, stopPreloading } from '../src/profiles.ts'
import { robotsFrom } from '../src/robots.ts'
import type { PageRecord } from '../src/types.ts'
import {
  inScope,
  kindOfContentType,
  kindOfUrl,
  normalizeUrl,
  parseKinds,
  skipMatcher,
} from '../src/url.ts'
import { available, hasBinary, jsonl, tempDir } from './helpers.ts'
import { tinyPdf } from './server.ts'

const pdftotext = available('pdftotext', hasBinary('pdftotext'))

describe('normalizeUrl', () => {
  it.each([
    ['https://Example.com/a?b=2&a=1#top', 'https://example.com/a?b=2&a=1'],
    ['https://example.com/a?utm_source=x&id=3&fbclid=y', 'https://example.com/a?id=3'],
    ['https://example.com:443/', 'https://example.com/'],
    ['mailto:a@example.com', null],
    ['javascript:void(0)', null],
    ['not a url', null],
  ])('%s → %s', (input, expected) => {
    expect(normalizeUrl(input)).toBe(expected)
  })

  it('resolves relative links against a base', () => {
    expect(normalizeUrl('../b.html', 'https://example.com/x/y/a.html')).toBe(
      'https://example.com/x/b.html',
    )
  })
})

describe('kinds', () => {
  it.each([
    ['https://e.com/report.PDF', 'files'],
    ['https://e.com/data.csv', 'data'],
    ['https://e.com/pic.webp', 'images'],
    ['https://e.com/clip.mp4', 'media'],
    ['https://e.com/page', 'page'],
    ['https://e.com/v1.2/guide', 'page'],
    ['https://e.com/page.html', 'page'],
  ])('%s is %s', (url, kind) => {
    expect(kindOfUrl(url)).toBe(kind)
  })

  it.each([
    ['text/html; charset=utf-8', 'page'],
    ['application/pdf', 'files'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'data'],
    ['image/png', 'images'],
    ['video/mp4', 'media'],
  ])('Content-Type %s is %s', (type, kind) => {
    expect(kindOfContentType(type)).toBe(kind)
  })

  it('rejects an unknown kind', () => {
    expect(() => parseKinds('files,pictures')).toThrow('Unknown kind "pictures"')
  })
})

describe('inScope', () => {
  const seed = 'https://www.example.com/docs/guide/'
  it.each([
    ['https://example.com/blog', 'host', true],
    ['https://shop.example.com/', 'host', false],
    ['https://shop.example.com/', 'domain', true],
    ['https://example.org/', 'domain', false],
    ['https://www.example.com/docs/guide/intro', 'path', true],
    ['https://www.example.com/blog', 'path', false],
  ] as const)('%s with --scope %s → %s', (url, scope, expected) => {
    expect(inScope(url, seed, scope)).toBe(expected)
  })

  // A host with no registrable domain (an IP address, localhost, a single-label name, a bare
  // public suffix) is its own site under --scope domain.
  it.each([
    ['http://127.0.0.1:8080/a', 'http://127.0.0.1:8080/', true],
    ['http://127.0.0.1:9090/a', 'http://127.0.0.1:8080/', true],
    ['http://127.0.0.2:8080/a', 'http://127.0.0.1:8080/', false],
    ['http://[::1]:8080/a', 'http://[::1]:8080/', true],
    ['http://[::2]:8080/a', 'http://[::1]:8080/', false],
    ['http://localhost:3000/a', 'http://localhost:3000/', true],
    ['http://localhost:3000/a', 'http://127.0.0.1:3000/', false],
    ['http://docs.localhost:3000/a', 'http://localhost:3000/', false],
    ['http://intranet/a', 'http://intranet/', true],
    ['https://github.io/a', 'https://github.io/', true],
    ['https://user.github.io/', 'https://github.io/', false],
    ['https://example.com/', 'http://127.0.0.1/', false],
  ])('%s from %s with --scope domain → %s', (url, start, expected) => {
    expect(inScope(url, start, 'domain')).toBe(expected)
  })
})

describe('skipMatcher', () => {
  const skip = skipMatcher([
    '/tag/*',
    'https://example.com/search*',
    '/wiki/Special:*',
    '/list?page=*',
  ])
  it.each([
    ['https://example.com/tag/herbs', true],
    ['https://other.com/tag/x', true],
    ['https://example.com/search?q=a', true],
    ['https://example.com/blog', false],
    ['https://en.wikipedia.org/wiki/Special:Random', true],
    ['https://en.wikipedia.org/wiki/Special', false],
    ['https://example.com/list?page=3', true],
    ['https://example.com/listing', false],
  ])('%s → %s', (url, expected) => {
    expect(skip(url)).toBe(expected)
  })
})

describe('parseRetryAfter', () => {
  it('reads seconds and HTTP dates', () => {
    const now = Date.parse('2026-10-30T10:00:00Z')
    expect(parseRetryAfter('120', now)).toBe(120)
    expect(parseRetryAfter('Fri, 30 Oct 2026 10:01:00 GMT', now)).toBe(60)
    expect(parseRetryAfter('soon', now)).toBeNull()
    expect(parseRetryAfter(undefined, now)).toBeNull()
  })

  it('reads 0, a past date and the RFC 850 form', () => {
    const now = Date.parse('2026-10-30T10:00:00Z')
    expect(parseRetryAfter('0', now)).toBe(0)
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:00 GMT', now)).toBe(0)
    expect(parseRetryAfter('Friday, 30-Oct-26 10:01:00 GMT', now)).toBe(60)
  })

  it('rejects what is neither delay-seconds nor an HTTP date', () => {
    const now = Date.parse('2026-10-30T10:00:00Z')
    expect(parseRetryAfter('1.5', now)).toBeNull()
    expect(parseRetryAfter('-1', now)).toBeNull()
    expect(parseRetryAfter('2026-10-30', now)).toBeNull()
    expect(parseRetryAfter('12/31/2001', now)).toBeNull()
  })
})

describe('addressClass', () => {
  it.each([
    ['8.8.8.8', 'public'],
    ['192.0.2.10', 'public'],
    ['172.32.0.1', 'public'],
    ['100.128.0.1', 'public'],
    ['2606:4700::1111', 'public'],
    ['::ffff:8.8.8.8', 'public'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['0.0.0.0', 'loopback'],
    ['::1', 'loopback'],
    ['::', 'loopback'],
    ['::ffff:127.0.0.1', 'loopback'],
    ['10.1.2.3', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.168.1.1', 'private'],
    ['100.64.0.1', 'private'],
    ['fd12:3456::1', 'private'],
    ['::ffff:192.168.0.1', 'private'],
    ['169.254.169.254', 'link-local'],
    ['fe80::1', 'link-local'],
    ['fe80::1%en0', 'link-local'],
  ] as const)('%s is %s', (ip, expected) => {
    expect(addressClass(ip)).toBe(expected)
  })
})

describe('AddressGuard', () => {
  /** DNS for these tests; any other name does not resolve. */
  const table: Record<string, string[]> = {
    'nas.test': ['192.168.1.20'],
    'site.test': ['192.0.2.10'],
    'mixed.test': ['192.168.1.20', '192.0.2.10'],
    'meta.test': ['169.254.169.254'],
  }
  const resolve = async (hostname: string) => {
    const found = table[hostname]
    if (!found) {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' })
    }
    return found.map((address) => ({ address, family: 4 }))
  }
  const guards: AddressGuard[] = []
  afterEach(async () => {
    await Promise.all(guards.splice(0).map((guard) => guard.close()))
  })
  const guardFor = async (seeds: string[]) => {
    const guard = await AddressGuard.forSeeds(seeds, resolve)
    guards.push(guard)
    return guard
  }

  it('allows public addresses and the classes its seeds resolve to', async () => {
    const guard = await guardFor(['http://nas.test/', 'http://[::1]:8080/', 'http://missing.test/'])
    expect([...guard.allowed].sort()).toEqual(['loopback', 'private', 'public'])
    expect(await guard.refusal('http://site.test/')).toBeNull()
    expect(await guard.refusal('http://127.0.0.1:3000/')).toBeNull()
    expect(await guard.refusal('http://meta.test/latest/')).toBe('private address (link-local)')
    expect(await guard.refusal('http://169.254.169.254/')).toBe('private address (link-local)')
  })

  it('refuses a host only when none of its addresses is allowed', async () => {
    const guard = await guardFor(['http://site.test/'])
    expect([...guard.allowed]).toEqual(['public'])
    expect(await guard.refusal('http://mixed.test/')).toBeNull()
    expect(await guard.refusal('http://nas.test/')).toBe('private address (private)')
    expect(await guard.refusal('http://[::1]/')).toBe('private address (loopback)')
    // A name that does not resolve is left to the request, which says why it failed.
    expect(await guard.refusal('http://missing.test/')).toBeNull()
  })

  it('reads the reason from an error a refused connection caused, and from no other', () => {
    const refused = new RefusedAddressError('loopback')
    expect(refusedReason(new TypeError('fetch failed', { cause: refused }))).toBe(
      'private address (loopback)',
    )
    expect(refusedReason(refused)).toBe('private address (loopback)')
    const other = new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') })
    expect(refusedReason(other)).toBeNull()
    expect(refusedReason(undefined)).toBeNull()
  })
})

describe('isPermanentError', () => {
  const failure = (code: string) =>
    new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) })

  it.each([
    ['ENOTFOUND', 1, true],
    ['EAI_AGAIN', 1, false],
    ['EAI_AGAIN', 2, true],
    ['CERT_HAS_EXPIRED', 1, true],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 1, true],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 1, true],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 1, true],
    ['SELF_SIGNED_CERT_IN_CHAIN', 1, true],
    ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 1, true],
    ['ECONNRESET', 1, false],
    ['ECONNREFUSED', 3, false],
    ['UND_ERR_CONNECT_TIMEOUT', 1, false],
  ] as const)('%s on attempt %i → %s', (code, attempt, expected) => {
    expect(isPermanentError(failure(code), attempt)).toBe(expected)
  })

  it('retries an error that carries no code', () => {
    expect(isPermanentError(new Error('The operation was aborted due to timeout'), 1)).toBe(false)
    const noCode = new TypeError('fetch failed', { cause: new Error('x') })
    expect(isPermanentError(noCode, 1)).toBe(false)
    expect(isPermanentError('boom', 1)).toBe(false)
    expect(isPermanentError(undefined, 1)).toBe(false)
  })
})

describe('challengeText', () => {
  // Four-byte characters after the title: the 80 000-byte cut falls inside one of them.
  const page = Buffer.from(`<title>Just a moment...</title>${'\u{1F600}'.repeat(30_000)}`)
  const full = page.toString('utf8')

  it.each([200, 404, 500])('is empty on a %i, whose body detectChallenge never reads', (status) => {
    expect(challengeText(status, 'text/html', page)).toBe('')
  })

  it('is empty for a body that is not HTML', () => {
    expect(challengeText(403, 'application/pdf', page)).toBe('')
  })

  it.each([
    [403, 'text/html; charset=utf-8'],
    [429, 'application/xhtml+xml'],
    [503, ''],
  ])('decodes only the start of a %i body, all that detectChallenge reads', (status, type) => {
    const text = challengeText(status, type, page)
    expect(text.length).toBeLessThan(full.length)
    expect(text.slice(0, 20_000)).toBe(full.slice(0, 20_000))
    expect(detectChallenge(status, {}, text)).toBe('Cloudflare challenge')
  })
})

describe('detectChallenge', () => {
  it('trusts the vendor headers whatever the status', () => {
    expect(detectChallenge(429, { 'x-vercel-mitigated': 'challenge' }, '')).toBe(
      'Vercel Security Checkpoint',
    )
    expect(detectChallenge(403, { 'cf-mitigated': 'challenge' }, '')).toBe('Cloudflare challenge')
  })

  it('reads challenge pages only on blocking statuses', () => {
    const body = '<title>Just a moment...</title>'
    expect(detectChallenge(503, {}, body)).toBe('Cloudflare challenge')
    expect(detectChallenge(200, {}, body)).toBeNull()
  })

  it.each([
    [
      'the form widget script',
      '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async></script>',
    ],
    ['a rendered form widget', '<input type="hidden" id="cf-chl-widget-a1b2c_response">'],
  ])('treats a members-only page with %s as an ordinary 403', (_, widget) => {
    const body = `<title>Members only</title>${widget}<h1>Please sign in</h1>`
    expect(detectChallenge(403, {}, body)).toBeNull()
  })

  it('still knows a challenge page in another language by its own code', () => {
    const body =
      '<title>Einen Moment…</title><script src="https://challenges.cloudflare.com/x"></script><script>window._cf_chl_opt={cType:"managed"}</script>'
    expect(detectChallenge(403, {}, body)).toBe('Cloudflare challenge')
  })

  it('knows an older challenge page by its form, also beside a widget', () => {
    const form = '<form class="cf-chl-bypass"></form>'
    expect(detectChallenge(403, {}, form)).toBe('Cloudflare challenge')
    const widget = '<input id="cf-chl-widget-a1b2c_response">'
    expect(detectChallenge(403, {}, `${widget}${form}`)).toBe('Cloudflare challenge')
  })

  it.each([
    ['Imperva challenge', '<script src="/_Incapsula_Resource?a=1"></script>'],
    ['HUMAN challenge', '<div id="px-captcha"></div>'],
    ['Akamai challenge', '<!-- ak_bmsc -->'],
  ])('names the %s by its page', (reason, body) => {
    expect(detectChallenge(403, {}, body)).toBe(reason)
  })

  it('treats a plain rate limit as no challenge', () => {
    expect(detectChallenge(429, { 'retry-after': '5' }, 'Too many requests')).toBeNull()
  })
})

describe('looksLikeAppShell', () => {
  it('spots an empty mount point', () => {
    expect(looksLikeAppShell('<div id="root"></div>', 0)).toBe(true)
    expect(looksLikeAppShell('<div id="__next"></div>', 40)).toBe(true)
    expect(looksLikeAppShell('<noscript>Please enable JavaScript</noscript>', 10)).toBe(true)
    const styled = '<noscript class="notice">Please enable JavaScript</noscript>'
    expect(looksLikeAppShell(styled, 10)).toBe(true)
  })

  it('leaves pages with real text alone', () => {
    expect(looksLikeAppShell('<div id="root"><p>…</p></div>', 2000)).toBe(false)
    expect(looksLikeAppShell('<p>short page</p>', 50)).toBe(false)
  })
})

describe('robotsFrom', () => {
  it('allows everything when the file is missing and nothing when unreachable', () => {
    expect(robotsFrom('https://e.com', 404, '').isAllowed('https://e.com/a')).toBe(true)
    expect(robotsFrom('https://e.com', 503, '').isAllowed('https://e.com/a')).toBe(false)
    expect(robotsFrom('https://e.com', null, '').isAllowed('https://e.com/a')).toBe(false)
    expect(robotsFrom('https://e.com', 0, '').isAllowed('https://e.com/a')).toBe(false)
  })

  it('allows nothing when the server says it is too busy to answer', () => {
    expect(robotsFrom('https://e.com', 429, '').isAllowed('https://e.com/a')).toBe(false)
  })

  it('follows rules for its own token and for *', () => {
    const rules = robotsFrom(
      'https://e.com',
      200,
      'User-agent: trawl\nDisallow: /drafts/\n\nUser-agent: *\nDisallow: /private/\nCrawl-delay: 3\nSitemap: https://e.com/sitemap.xml',
    )
    expect(rules.isAllowed('https://e.com/drafts/a')).toBe(false)
    expect(rules.isAllowed('https://e.com/private/a')).toBe(true)
    expect(rules.sitemaps).toEqual(['https://e.com/sitemap.xml'])
  })
})

describe('urlToPath', () => {
  it.each([
    ['https://e.com/', 'index.md'],
    ['https://e.com/docs/', 'docs/index.md'],
    ['https://e.com/docs/intro.html', 'docs/intro.md'],
    ['https://other.com/a', 'other.com/a.md'],
    ['https://e.com/%2E%2E%2F/%2E%2E%2F/x', '-/-/x.md'],
    ['https://e.com/..-/..-/..-/README', '-/-/-/README.md'],
    ['https://e.com/a/.-/b', 'a/-/b.md'],
  ])('%s → %s', (url, expected) => {
    expect(urlToPath(url, 'e.com')).toBe(expected)
  })

  it('gives each query its own file', () => {
    const one = urlToPath('https://e.com/list?page=1', 'e.com')
    const two = urlToPath('https://e.com/list?page=2', 'e.com')
    expect(one).toMatch(/^list__[0-9a-f]{8}\.md$/)
    expect(one).not.toBe(two)
  })
})

describe('table CSVs', () => {
  it('prefixes cells a spreadsheet would run as formulas, and leaves signed numbers alone', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    out.addTables('https://e.com/', [
      {
        index: 0,
        caption: '=HYPERLINK("x")',
        headings: ['@heading'],
        header: ['=SUM(A1)', 'value'],
        rows: [
          ['+cmd', '-5'],
          ['-x', '+3.2%'],
          ['\tTab', 'plain'],
        ],
      },
    ])
    await out.finish({})
    const [name] = await readdir(join(dir, 'tables'))
    const csv = await readFile(join(dir, 'tables', name ?? ''), 'utf8')
    expect(csv.split('\n')).toEqual([
      "page,heading,caption,'=SUM(A1),value",
      `https://e.com/,'@heading,"'=HYPERLINK(""x"")",'+cmd,-5`,
      `https://e.com/,'@heading,"'=HYPERLINK(""x"")",'-x,+3.2%`,
      `https://e.com/,'@heading,"'=HYPERLINK(""x"")",'\tTab,plain`,
      '',
    ])
  })
})

describe('table CSV quoting', () => {
  it('quotes a cell with a comma, a quote or a line break, and doubles its quotes', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    out.addTables('https://e.com/', [
      {
        index: 0,
        caption: '',
        headings: [],
        header: ['note'],
        rows: [['a,"b"\nc'], ['two\nlines'], ['plain']],
      },
    ])
    await out.finish({})
    const [name] = await readdir(join(dir, 'tables'))
    const csv = await readFile(join(dir, 'tables', name ?? ''), 'utf8')
    expect(csv).toBe(
      'page,heading,caption,note\nhttps://e.com/,,,"a,""b""\nc"\nhttps://e.com/,,,"two\nlines"\nhttps://e.com/,,,plain\n',
    )
  })
})

describe('Output names', () => {
  const record = (url: string): PageRecord => ({
    url,
    finalUrl: url,
    depth: 0,
    parent: null,
    status: 200,
    via: 'http',
    cached: false,
    fetchedAt: '2026-10-30T00:00:00.000Z',
    file: null,
    title: '',
    description: '',
    lang: '',
    author: '',
    published: '',
    modified: '',
    canonical: '',
    wordCount: 1,
    text: 'text',
    markdown: 'text',
    links: [],
    images: [],
    tables: [],
    jsonld: [],
    meta: {},
    notes: [],
    paywalled: [],
    error: null,
  })

  const pdf = (path: string): FetchedResponse => ({
    url: `https://e.com${path}`,
    finalUrl: `https://e.com${path}`,
    status: 200,
    headers: {},
    contentType: 'application/pdf',
    body: tinyPdf(path),
    cached: false,
    truncated: false,
    aborted: false,
  })

  it('gives /A and /a a file each, even on a case-insensitive disk', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    const upper = record('https://e.com/A')
    const lower = record('https://e.com/a')
    await out.writePage(upper)
    await out.writePage(lower)
    await out.finish({})
    expect(upper.file).toBe('pages/A.md')
    expect(lower.file).toMatch(/^pages\/a-[0-9a-f]{8}\.md$/)
    expect(await readdir(join(dir, 'pages'))).toHaveLength(2)
  })

  it('gives files of the same name from different paths a file each, whatever their case', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    const names = [
      await out.writeFile('files', pdf('/a/report.pdf'), { page: 'https://e.com/' }),
      await out.writeFile('files', pdf('/b/report.pdf'), { page: 'https://e.com/' }),
      await out.writeFile('files', pdf('/c/REPORT.pdf'), { page: 'https://e.com/' }),
    ]
    await out.finish({})
    expect(names[0]).toBe('files/report.pdf')
    expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(3)
    const pdfs = (await readdir(join(dir, 'files'))).filter((name) => /\.pdf$/i.test(name))
    expect(pdfs).toHaveLength(3)
  })
})

describe('Output appends', () => {
  const image = (name: string): FetchedResponse => ({
    url: `https://e.com/${name}.png`,
    finalUrl: `https://e.com/${name}.png`,
    status: 200,
    headers: {},
    contentType: 'image/png',
    body: Buffer.from(`image ${name}`),
    cached: false,
    truncated: false,
    aborted: false,
  })

  it('keeps writing after one append fails, and lists the failure in run.json', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    // A directory where the JSONL file should be makes the first append fail with EISDIR.
    await mkdir(join(dir, 'images.jsonl'))
    await expect(out.writeImage(image('a'), { page: 'https://e.com/' })).rejects.toThrow(/EISDIR/)
    await rmdir(join(dir, 'images.jsonl'))
    await out.writeImage(image('b'), { page: 'https://e.com/' })
    await out.finish({ tool: 'trawl' })

    const lines = (await readFile(join(dir, 'images.jsonl'), 'utf8')).trim().split('\n')
    expect(lines.map((line) => JSON.parse(line).src)).toEqual(['https://e.com/b.png'])
    const run = JSON.parse(await readFile(join(dir, 'run.json'), 'utf8'))
    expect(run.tool).toBe('trawl')
    expect(run.writeErrors).toEqual([
      { file: 'images.jsonl', error: expect.stringContaining('EISDIR') },
    ])
  })

  it('leaves writeErrors out of run.json when every append succeeded', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    await out.writeImage(image('a'), { page: 'https://e.com/' })
    await out.finish({ tool: 'trawl' })
    const run = JSON.parse(await readFile(join(dir, 'run.json'), 'utf8'))
    expect(run).toEqual({ tool: 'trawl' })
  })
})

describe('HostQueue', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('runs at most `concurrency` tasks at once', async () => {
    vi.useFakeTimers()
    const queue = new HostQueue('e.com', { concurrency: 2, delayMs: 0 })
    let running = 0
    let most = 0
    const task = () =>
      queue.run(async () => {
        running++
        most = Math.max(most, running)
        await new Promise((resolve) => setTimeout(resolve, 100))
        running--
      })
    const all = Promise.all(Array.from({ length: 6 }, task))
    await vi.runAllTimersAsync()
    await all
    expect(most).toBe(2)
  })

  it('starts each task at least three quarters of delayMs after the one before', async () => {
    vi.useFakeTimers()
    // Jitter of 0, 1/4, 1/2 and 3/4 gives whole-millisecond gaps, which fake timers can reach.
    vi.spyOn(Math, 'random')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0.25)
      .mockReturnValueOnce(0.5)
      .mockReturnValueOnce(0.75)
    const queue = new HostQueue('e.com', { concurrency: 4, delayMs: 1_000 })
    const starts: number[] = []
    const all = Promise.all(
      Array.from({ length: 5 }, () =>
        queue.run(async () => {
          starts.push(Date.now())
        }),
      ),
    )
    await vi.runAllTimersAsync()
    await all
    const gaps = starts.slice(1).map((at, i) => at - (starts[i] ?? 0))
    expect(gaps).toEqual([750, 875, 1_000, 1_125])
  })

  it('starts nothing while paused', async () => {
    vi.useFakeTimers()
    const queue = new HostQueue('e.com', { concurrency: 2, delayMs: 0 })
    queue.pause(5_000)
    const pausedAt = Date.now()
    let startedAt: number | null = null
    const next = queue.run(async () => {
      startedAt = Date.now()
    })
    await vi.advanceTimersByTimeAsync(4_999)
    expect(startedAt).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    await next
    expect(startedAt).toBe(pausedAt + 5_000)
  })

  it('stops waiting for its gap as soon as the run is aborted', async () => {
    const controller = new AbortController()
    const queue = new HostQueue('e.com', { concurrency: 1, delayMs: 10_000 }, controller.signal)
    await queue.acquire()
    queue.release()
    const started = Date.now()
    const second = queue.acquire()
    setTimeout(() => controller.abort(), 50)
    await second
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})

describe('DiskCache.prune', () => {
  // Same-length URLs and timestamps, so every entry takes the same number of bytes.
  const entry = (n: number, storedAt: string) => ({
    url: `https://a.test/${n}`,
    finalUrl: `https://a.test/${n}`,
    status: 200,
    headers: {},
    storedAt,
    body: Buffer.alloc(100, n),
  })

  it('removes the oldest responses first and leaves files it did not write', async () => {
    const dir = await tempDir()
    const cache = new DiskCache(dir)
    // Written out of order: storedAt decides, not the order of writes.
    await cache.put('http', entry(3, '2026-03-01T00:00:00.000Z'))
    await cache.put('http', entry(1, '2026-01-01T00:00:00.000Z'))
    await cache.put('http', entry(2, '2026-02-01T00:00:00.000Z'))
    await writeFile(join(dir, 'hosts.json'), '[]')
    await mkdir(join(dir, 'ocr'))
    await writeFile(join(dir, 'ocr', 'result.json'), '{}')

    const { bytes: total } = await cache.prune(Number.POSITIVE_INFINITY)
    expect(await cache.prune(total)).toEqual({ removed: 0, bytes: total })
    expect(await cache.prune(total - 1)).toEqual({ removed: 1, bytes: (total / 3) * 2 })
    expect(await cache.get('http', 'https://a.test/1')).toBeNull()
    expect(await cache.get('http', 'https://a.test/2')).not.toBeNull()
    expect(await cache.get('http', 'https://a.test/3')).not.toBeNull()
    expect(await readFile(join(dir, 'hosts.json'), 'utf8')).toBe('[]')
    expect(await readFile(join(dir, 'ocr', 'result.json'), 'utf8')).toBe('{}')
  })

  it('empties the cache at 0, and a missing directory is an empty cache', async () => {
    const dir = await tempDir()
    const cache = new DiskCache(dir)
    await cache.put('http', entry(1, '2026-01-01T00:00:00.000Z'))
    expect(await cache.prune(0)).toMatchObject({ removed: 1, bytes: 0 })
    expect(await cache.get('http', 'https://a.test/1')).toBeNull()
    expect(await new DiskCache(join(dir, 'none')).prune(0)).toEqual({ removed: 0, bytes: 0 })
  })
})

describe('Output file types', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  const response = (path: string, contentType: string, body: Buffer): FetchedResponse => ({
    url: `https://e.com${path}`,
    finalUrl: `https://e.com${path}`,
    status: 200,
    headers: {},
    contentType,
    body,
    cached: false,
    truncated: false,
    aborted: false,
  })

  it('stores the same JPEG once, whether typed image/jpeg or linked as .jpeg', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    const page = { page: 'https://e.com/' }
    const first = await out.writeImage(response('/a', 'image/jpeg', JPEG), page)
    const second = await out.writeImage(response('/x.jpeg', 'application/octet-stream', JPEG), page)
    await out.finish({})
    expect(first).toMatch(/^images\/[0-9a-f]{12}\.jpg$/)
    expect(second).toBe(first)
    expect(await readdir(join(dir, 'images'))).toHaveLength(1)
  })

  it.each([
    ['/photo', 'image/jpg', 'jpg', JPEG],
    ['/photo', 'image/pjpeg', 'jpg', JPEG],
    ['/favicon', 'image/x-icon', 'ico', PNG],
    ['/favicon', 'image/vnd.microsoft.icon', 'ico', PNG],
    ['/scan', 'image/tiff', 'tiff', PNG],
    ['/scan', 'image/bmp', 'bmp', PNG],
    ['/scan.tif', 'application/octet-stream', 'tiff', PNG],
    ['/img', 'application/octet-stream', 'png', PNG],
    ['/img', 'application/octet-stream', 'jpg', JPEG],
    ['/img', '', 'gif', Buffer.from('GIF89a0000')],
    ['/img', 'binary/octet-stream', 'webp', Buffer.from('RIFF0000WEBPVP8 ')],
    ['/img', 'application/octet-stream', 'bin', Buffer.from('not an image')],
  ])('saves %s typed %j as .%s', async (path, type, ext, body) => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    const file = await out.writeImage(response(path, type, body), { page: 'https://e.com/' })
    await out.finish({})
    expect(file).toMatch(new RegExp(`^images/[0-9a-f]{12}\\.${ext}$`))
  })

  it('names an extension-less PDF served as octet-stream .pdf', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    const body = tinyPdf('Quarterly report')
    const file = await out.writeFile(
      'files',
      response('/download/7', 'application/octet-stream', body),
      { page: 'https://e.com/' },
    )
    await out.finish({})
    expect(file).toBe('files/7.pdf')
  })

  it.skipIf(!pdftotext)('reads that PDF with pdftotext', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    const body = tinyPdf('Quarterly report')
    await out.writeFile('files', response('/download/7', 'application/octet-stream', body), {
      page: 'https://e.com/',
    })
    await out.finish({})
    const [row] = await jsonl<{ text?: string }>(join(dir, 'files.jsonl'))
    expect(row?.text).toContain('Quarterly report')
  })
})

describe('profile sites', () => {
  afterEach(() => {
    delete process.env.TRAWL_PROFILES_DIR
  })

  it('records each origin once and refuses start pages on any other', async () => {
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    expect(await profileRefusal('work', ['https://a.test/x'])).toBe(
      'Profile "work" is signed in to no sites yet, not https://a.test. Add a site with trawl login <url> --profile work, or pass --profile-any-site.',
    )
    await recordSite('work', 'https://a.test/login?next=/')
    await recordSite('work', 'https://a.test/account')
    await recordSite('work', 'https://b.test/')
    expect(await profileSites('work')).toEqual(['https://a.test', 'https://b.test'])
    expect(await profileRefusal('work', ['https://a.test/reports', 'https://b.test/'])).toBeNull()
    expect(
      await profileRefusal('work', ['https://a.test/', 'http://a.test/', 'https://c.test/x']),
    ).toBe(
      'Profile "work" is signed in to https://a.test, https://b.test, not http://a.test, https://c.test. Add a site with trawl login <url> --profile work, or pass --profile-any-site.',
    )
  })

  it('reads a missing or unreadable trawl.json as no sites', async () => {
    const dir = await tempDir()
    process.env.TRAWL_PROFILES_DIR = dir
    expect(await profileSites('old')).toEqual([])
    await mkdir(join(dir, 'old'))
    await writeFile(join(dir, 'old', 'trawl.json'), 'not json')
    expect(await profileSites('old')).toEqual([])
  })

  it('turns preloading off in Chrome and keeps every other setting', async () => {
    const dir = await tempDir()
    const saved = async () =>
      JSON.parse(await readFile(join(dir, 'Default', 'Preferences'), 'utf8'))
    await stopPreloading(dir)
    expect(await saved()).toEqual({ net: { network_prediction_options: 2 } })
    const own = { profile: { name: 'Work' }, net: { network_prediction_options: 0, other: 1 } }
    await writeFile(join(dir, 'Default', 'Preferences'), JSON.stringify(own))
    await stopPreloading(dir)
    expect(await saved()).toEqual({ ...own, net: { network_prediction_options: 2, other: 1 } })
    expect(await readdir(join(dir, 'Default'))).toEqual(['Preferences'])
    await writeFile(join(dir, 'Default', 'Preferences'), '{"half')
    await stopPreloading(dir)
    expect(await saved()).toEqual({ net: { network_prediction_options: 2 } })
    expect(await readFile(join(dir, 'Default', 'Preferences.bad'), 'utf8')).toBe('{"half')
  })

  it('turns preloading off for every Chrome user in the profile', async () => {
    const dir = await tempDir()
    const own = { profile: { name: 'Second' }, net: { other: 1 } }
    await mkdir(join(dir, 'Profile 1'))
    await writeFile(join(dir, 'Profile 1', 'Preferences'), JSON.stringify(own))
    await mkdir(join(dir, 'ShaderCache'))
    await stopPreloading(dir)
    const saved = async (user: string) =>
      JSON.parse(await readFile(join(dir, user, 'Preferences'), 'utf8'))
    expect(await saved('Default')).toEqual({ net: { network_prediction_options: 2 } })
    expect(await saved('Profile 1')).toEqual({
      ...own,
      net: { other: 1, network_prediction_options: 2 },
    })
    expect(await readdir(join(dir, 'ShaderCache'))).toEqual([])
  })

  it.each(['null', '3', '"text"', '[1]'])(
    'puts a settings file aside that holds only %s',
    async (content) => {
      const dir = await tempDir()
      const path = join(dir, 'Default', 'Preferences')
      await mkdir(join(dir, 'Default'))
      await writeFile(path, content)
      await stopPreloading(dir)
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
        net: { network_prediction_options: 2 },
      })
      expect(await readFile(`${path}.bad`, 'utf8')).toBe(content)
    },
  )

  it('turns preloading off when several runs start at the same moment', async () => {
    const dir = await tempDir()
    await Promise.all(Array.from({ length: 8 }, () => stopPreloading(dir)))
    const saved = await readFile(join(dir, 'Default', 'Preferences'), 'utf8')
    expect(JSON.parse(saved)).toEqual({ net: { network_prediction_options: 2 } })
    expect(await readdir(join(dir, 'Default'))).toEqual(['Preferences'])
  })
})
