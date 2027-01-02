import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type CrawlOptions, crawl } from '../src/crawl.ts'
import { Output } from '../src/output.ts'
import type { PageRecord } from '../src/types.ts'
import { parseKinds } from '../src/url.ts'
import { available, hasChrome, jsonl, options } from './helpers.ts'
import { serve } from './serve.ts'

const chrome = available('chrome', hasChrome())
const COPY = 'duplicate of a page already written'

let site: Awaited<ReturnType<typeof serve>>
afterEach(async () => {
  vi.restoreAllMocks()
  await site?.close()
})

const image = (src: string) => `<img src="${src}" width="300" height="300">`
const link = (to: string) => `<a href="${to}">Next</a>`

/** A page whose text is the same at every address, and whose main address is `/main`. */
const alike = (res: ServerResponse, body: string): true => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(
    `<!doctype html><title>List</title><link rel="canonical" href="/main"><main><h1>List</h1><p>The same words stand on each of these pages, and only the pictures can differ.</p>${body}</main>`,
  )
  return true
}
/** A page of its own, with no main address. */
const other = (res: ServerResponse, title: string, body: string): true => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(`<!doctype html><title>${title}</title><main><h1>${title}</h1>${body}</main>`)
  return true
}
const picture = (res: ServerResponse, bytes: string): true => {
  res.writeHead(200, { 'content-type': 'image/jpeg' })
  res.end(bytes)
  return true
}

/** `/g/1/` to `/g/<last>/`, each with the next page and a photo of its own under one name. */
const gallery = (last: number) =>
  serve((path, res) => {
    const n = Number(/^\/g\/(\d+)\//.exec(path)?.[1])
    if (path.endsWith('.jpg')) return picture(res, `photo ${n}`)
    if (n) return alike(res, image(`/g/${n}/photo.jpg`) + link(`/g/${Math.min(n + 1, last)}/`))
  })

const run = async (start: string, more: Partial<CrawlOptions> = {}) => {
  const opts = await options({ seeds: [site.url + start], level: 20, maxPages: 15, ...more })
  const result = await crawl(opts)
  const rows = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
  const images = await jsonl<{ src: string; file: string }>(join(opts.outDir, 'images.jsonl'))
  const short = (url: string) => url.replace(site.url, '')
  return {
    result,
    pages: rows.map((row) => short(row.url)),
    images: images.map((row) => ({ src: short(row.src), file: row.file })),
    skipped: result.skipped.map((row) => ({ ...row, url: short(row.url) })),
  }
}

/** The pictures asked for more than once. */
const askedAgain = () => {
  const paths = site.seen.map((request) => request.path).filter((path) => path.includes('.jpg'))
  return paths.filter((path, i) => paths.indexOf(path) !== i)
}

const numbers = (count: number) => Array.from({ length: count }, (_, i) => i + 1)

describe('a gallery whose pages share a main address and their text', () => {
  const expectWhole = ({ result, pages, images }: Awaited<ReturnType<typeof run>>, n: number) => {
    expect(pages).toEqual(numbers(n).map((i) => `/g/${i}/`))
    expect(images.map((row) => row.src).sort()).toEqual(numbers(n).map((i) => `/g/${i}/photo.jpg`))
    expect(new Set(images.map((row) => row.file)).size).toBe(n)
    expect(result.skipped).toEqual([])
  }

  it('is written whole, and asks for each picture once', async () => {
    site = await gallery(6)
    expectWhole(await run('/g/1/'), 6)
    expect(askedAgain()).toEqual([])
  })

  it.skipIf(!chrome)('is written whole in Chrome', { timeout: 60_000 }, async () => {
    site = await gallery(3)
    expectWhole(await run('/g/1/', { browser: true, renderer: undefined }), 3)
  })
})

describe('a site that gives every link a new number', () => {
  /** Each page links to the next number, and shows the same pictures at addresses with its own. */
  const endless = (pictures: (n: number) => string[]) => {
    let last = 1
    return serve((path, res) => {
      if (path.includes('.jpg')) return picture(res, path.replace(/\d+/g, ''))
      const n = Number(/^\/s(\d+)\/pages\/$/.exec(path)?.[1])
      if (n) return alike(res, pictures(n).map(image).join('') + link(`/s${++last}/pages/`))
    })
  }

  it.each([
    ['beside the folder of the page', () => ['../img/a.jpg']],
    ['with the number in their query', (n: number) => [`/a.jpg?t=${n}`]],
  ])('ends when its pictures are %s', async (_name, pictures) => {
    site = await endless(pictures)
    const { pages, images, skipped, result } = await run('/s1/pages/')
    expect(pages).toEqual(['/s1/pages/'])
    expect(images).toHaveLength(1)
    expect(skipped).toEqual([{ url: '/s2/pages/', reason: COPY }])
    expect(result.capped).toBe(false)
    expect(askedAgain()).toEqual([])
  })

  it('ends when two kinds of page share a picture, each written once', async () => {
    site = await serve((path, res) => {
      if (path.startsWith('/logo.jpg')) return picture(res, 'logo')
      const [, n, kind] = /^\/s(\d+)\/(home|about)$/.exec(path) ?? []
      if (!n) return
      const next = `/s${Number(n) + 1}`
      const body = image(`/logo.jpg?t=${n}`) + link(`${next}/home`) + link(`${next}/about`)
      // The copy of the first kind is decided before the first page of the second kind is read.
      setTimeout(
        () => {
          res.writeHead(200, { 'content-type': 'text/html' })
          res.end(
            `<!doctype html><title>${kind}</title><link rel="canonical" href="/${kind}"><main><h1>${kind}</h1><p>These are the words of the page ${kind}, the same at every address.</p>${body}</main>`,
          )
        },
        kind === 'about' ? 60 : 0,
      )
      return true
    })
    const { pages, result } = await run('/s1/home')
    expect(pages).toEqual(['/s1/home', '/s2/about'])
    expect(result.capped).toBe(false)
  })

  it('has at most three pictures of a copy asked for', async () => {
    site = await endless((n) => ['a', 'b', 'c', 'd', 'e'].map((name) => `/${name}.jpg?t=${n}`))
    const { pages, images } = await run('/s1/pages/')
    expect(pages).toEqual(['/s1/pages/'])
    expect(images).toHaveLength(5)
    expect(site.seen.filter((request) => request.path.endsWith('.jpg?t=2'))).toHaveLength(3)
  })

  it.each([
    ['', 'one picture', ['/s0/pages/']],
    [', also when they differ from the first page', 'another', ['/s0/pages/', 'one of them']],
  ])('has one page written for many read at the same moment%s', async (_name, bytes, written) => {
    const copies = numbers(8).map((n) => `/s${n}/pages/`)
    site = await serve((path, res) => {
      if (path === '/s0/img/a.jpg') return picture(res, 'one picture')
      if (path.endsWith('.jpg')) {
        // Long enough for all of the pages to wait for their pictures together.
        setTimeout(() => picture(res, bytes), 300)
        return true
      }
      return alike(res, image('../img/a.jpg') + copies.map(link).join(' '))
    })
    const { pages, skipped, images } = await run('/s0/pages/', { concurrency: 8 })
    expect(pages.map((path) => (copies.includes(path) ? 'one of them' : path))).toEqual(written)
    expect(images).toHaveLength(written.length)
    expect(skipped.map((row) => row.reason)).toEqual(Array(9 - written.length).fill(COPY))
    expect(askedAgain()).toEqual([])
  })

  it('has its picture saved when --max-files leaves room for one', async () => {
    const copies = numbers(8).map((n) => `/s${n}/pages/`)
    // The first page is still being written when the others are compared with it.
    const write = Output.prototype.writePage
    vi.spyOn(Output.prototype, 'writePage').mockImplementation(async function (this: Output, row) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      return write.call(this, row)
    })
    site = await serve((path, res) => {
      if (path === '/') return other(res, 'Start', copies.map(link).join(' '))
      if (!path.endsWith('.jpg')) return alike(res, image('a.jpg'))
      setTimeout(() => picture(res, 'one picture'), 400)
      return true
    })
    const { pages, images } = await run('/', { concurrency: 8, maxFiles: 1 })
    expect(pages).toHaveLength(2)
    expect(images).toHaveLength(1)
  })

  it('has the picture of a copy listed, not asked for again, when another page shows it', async () => {
    site = await serve((path, res) => {
      if (path === '/s1/pages/') return alike(res, image('/a.jpg?t=1') + link('/s2/pages/'))
      if (path === '/s2/pages/') return alike(res, image('/a.jpg?t=2') + link('/s2/pages/'))
      if (path.startsWith('/a.jpg')) return picture(res, 'one picture')
      // Three links away, so it is read after the copy.
      const next = { '/': '/one', '/one': '/two', '/two': '/last' }[path]
      if (next) return other(res, path, link(next) + (path === '/' ? link('/s1/pages/') : ''))
      if (path === '/last') return other(res, 'Last', image('/a.jpg?t=2'))
    })
    const { pages, images, skipped } = await run('/')
    expect(pages).toContain('/last')
    expect(images.map((row) => row.src)).toEqual(['/a.jpg?t=1'])
    expect(skipped).toEqual([
      { url: '/s2/pages/', reason: COPY },
      { url: '/a.jpg?t=2', reason: `the same picture as ${site.url}/a.jpg?t=1` },
    ])
    expect(askedAgain()).toEqual([])
  })

  it('does not use up --max-files with the pictures of its copies', async () => {
    site = await serve((path, res) => {
      if (path.endsWith('/b.jpg')) return picture(res, 'another picture')
      if (path.startsWith('/a.jpg')) return picture(res, 'one picture')
      const n = Number(/^\/s(\d+)\/$/.exec(path)?.[1])
      if (n) return alike(res, image(`/a.jpg?t=${n}`))
      if (path === '/last') return other(res, 'Last', image('/b.jpg'))
      return other(
        res,
        'Start',
        numbers(5)
          .map((i) => link(`/s${i}/`))
          .join(' ') + link('/last'),
      )
    })
    const { images } = await run('/', { maxFiles: 2, concurrency: 1 })
    expect(images.map((row) => row.src).sort()).toEqual(['/a.jpg?t=1', '/b.jpg'])
  })

  it('has equal pictures listed also when a missing one makes the addresses decide', async () => {
    site = await serve((path, res) => {
      if (path === '/g/2/b.jpg') return
      if (path.endsWith('.jpg')) return picture(res, path.slice(-5))
      const n = Number(/^\/g\/(\d)\/$/.exec(path)?.[1])
      if (n) return alike(res, image('a.jpg') + image('b.jpg') + link('/g/2/'))
      const next = { '/': '/one', '/one': '/two', '/two': '/last' }[path]
      if (next) return other(res, path, link(next) + (path === '/' ? link('/g/1/') : ''))
      if (path === '/last') return other(res, 'Last', image('/g/2/a.jpg'))
    })
    const { images, skipped } = await run('/')
    expect(images.map((row) => row.src).sort()).toEqual(['/g/1/a.jpg', '/g/1/b.jpg'])
    expect(skipped).toContainEqual({
      url: '/g/2/a.jpg',
      reason: `the same picture as ${site.url}/g/1/a.jpg`,
    })
  })
})

describe('pages that share a main address and their text, but are not copies', () => {
  it('are both written when one has a picture more', async () => {
    site = await serve((path, res) => {
      if (path.endsWith('.jpg')) return picture(res, path)
      if (path === '/g/1/') return alike(res, image('/a.jpg') + link('/g/2/'))
      if (path === '/g/2/') return alike(res, image('/a.jpg') + image('/b.jpg') + link('/g/2/'))
    })
    const { pages, images } = await run('/g/1/')
    expect(pages).toEqual(['/g/1/', '/g/2/'])
    expect(images.map((row) => row.src)).toEqual(['/a.jpg', '/b.jpg'])
  })

  it('never have a picture asked for that could sign a profile out', async () => {
    site = await serve((path, res) => {
      if (path.endsWith('.jpg')) return picture(res, 'one picture')
      if (path === '/g/1/') return alike(res, image('/a.jpg') + link('/g/2/'))
      if (path === '/g/2/') return alike(res, image('/log%20out/b.jpg') + link('/g/2/'))
    })
    const { pages } = await run('/g/1/', { profile: 'test', profileAnySite: true })
    expect(pages).toEqual(['/g/1/', '/g/2/'])
    expect(site.hits('/log%20out/b.jpg')).toBe(0)
  })
})

describe('when the pictures cannot be compared, their addresses decide', () => {
  const second = '/g/2/photo.jpg'
  /** `answer` is what the second photo gives. */
  const pair = (answer: (res: ServerResponse) => unknown, robots = '') =>
    serve((path, res) => {
      if (path === '/robots.txt') {
        res.end(`User-agent: *\n${robots}`)
        return true
      }
      if (path === second) {
        answer(res)
        return true
      }
      if (path.endsWith('.jpg')) return picture(res, 'photo 1')
      return alike(res, image(`${path}photo.jpg`) + link('/g/2/'))
    })
  const photo = (res: ServerResponse) => picture(res, 'photo 2')

  it.each<[string, number, Partial<CrawlOptions>, string, (res: ServerResponse) => unknown]>([
    ['--exclude images', 0, { exclude: parseKinds('images') }, '', photo],
    ['--skip', 0, { skip: ['/g/2/photo.jpg'] }, '', photo],
    ['--max-files', 0, { maxFiles: 1 }, '', photo],
    ['robots.txt', 0, {}, `Disallow: ${second}\n`, photo],
    ['an error', 1, {}, '', (res) => res.writeHead(404).end()],
    [
      'a check for robots',
      1,
      {},
      '',
      (res) => res.writeHead(403, { 'cf-mitigated': 'challenge' }).end(),
    ],
  ])('after %s', async (_name, requests, more, robots, answer) => {
    site = await pair(answer, robots)
    const { pages, skipped } = await run('/g/1/', more)
    expect(pages).toEqual(['/g/1/'])
    expect(skipped).toContainEqual({ url: '/g/2/', reason: COPY })
    expect(site.hits(second)).toBe(requests)
    expect(site.hits('/g/1/photo.jpg')).toBe(more.exclude ? 0 : 1)
    expect(askedAgain()).toEqual([])
  })

  it('but a stop leaves the page out as interrupted', async () => {
    const stop = new AbortController()
    site = await serve((path, res) => {
      if (!path.endsWith('.jpg')) return alike(res, image(`${path}photo.jpg`) + link('/g/2/'))
      // The second page waits for this photo when the run is stopped.
      setTimeout(() => stop.abort(), 300)
      setTimeout(() => picture(res, path), 400)
      return true
    })
    const { pages, skipped, result } = await run('/g/1/', { signal: stop.signal })
    expect(result.interrupted).toBe(true)
    expect(pages).toEqual(['/g/1/'])
    expect(skipped).toEqual([{ url: '/g/2/', reason: 'interrupted' }])
    expect(site.hits(second)).toBe(0)
  })
})
