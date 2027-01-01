import { join } from 'node:path'
import { expect, it } from 'vitest'
import { crawl } from '../src/crawl.ts'
import {
  BrokenFileError,
  type FetchedBytes,
  type Renderer,
  type RenderResult,
} from '../src/renderer.ts'
import type { PageRecord } from '../src/types.ts'
import { jsonl, options } from './helpers.ts'

const SEED = 'https://example.test/page'
const PARTNER = 'https://partner.test'

/** One load of a page: the address its script moves on to, a status, a file or a broken file. */
type Load = { to: string } | { status: number } | 'text' | 'file' | 'broken file'

const NO_FILE: FetchedBytes = { status: 404, headers: {}, body: Buffer.alloc(0) }
const WALL: FetchedBytes = {
  status: 403,
  headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
  body: Buffer.from('<title>Just a moment</title>'),
}

/** Crawls SEED with a stand-in for Chrome. Each address gives its loads in turn. */
async function run(pages: Record<string, Load[]>, robots: Record<string, FetchedBytes> = {}) {
  const loaded: string[] = []
  const renderer: Renderer = {
    async render(url) {
      loaded.push(url)
      const load = pages[url]?.shift()
      if (load === undefined) throw new Error(`no load left for ${url}`)
      if (load === 'broken file') throw new BrokenFileError('the file broke off')
      const result: RenderResult = { status: 200, finalUrl: url, html: '', screenshots: [] }
      if (load === 'file') {
        const headers = { 'content-type': 'text/csv' }
        return { ...result, file: { status: 200, headers, body: Buffer.from('a,b') } }
      }
      if (load === 'text') return { ...result, html: `<main><p>Text of ${url}</p></main>` }
      if ('to' in load) return { ...result, redirect: load.to, byPage: true }
      return { ...result, status: load.status }
    },
    fetchBytes: async (url) => robots[url] ?? NO_FILE,
    close: async () => {},
  }
  const opts = await options({
    seeds: [SEED],
    browser: true,
    attempts: 1,
    renderer: async () => renderer,
  })
  const { skipped } = await crawl(opts)
  const rows = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
  return {
    loaded,
    skipped,
    pages: rows.map(({ finalUrl, error, text }) => (error ? { error } : { finalUrl, text })),
  }
}

const read = (url: string) => ({ finalUrl: url, text: `Text of ${url}` })

it('reads the page itself when the robots.txt of its step answers with a bot check', async () => {
  const found = await run(
    { [SEED]: [{ to: `${PARTNER}/next` }, 'text'] },
    { [`${PARTNER}/robots.txt`]: WALL },
  )
  expect(found.pages).toEqual([read(SEED)])
  expect(found.loaded).toEqual([SEED, SEED])
})

it('reads the page itself when its step is a file that breaks off', async () => {
  const step = 'https://example.test/report'
  const found = await run({ [SEED]: [{ to: step }, 'text'], [step]: ['broken file'] })
  expect(found.pages).toEqual([read(SEED)])
  expect(found.skipped).toEqual([])
})

it('goes back over a chain of moves until a page can be read', async () => {
  const [second, third] = ['https://example.test/second', 'https://example.test/third']
  const found = await run({
    [SEED]: [{ to: second }, 'text'],
    [second]: [{ to: third }, { status: 404 }],
    [third]: [{ status: 404 }],
  })
  expect(found.loaded).toEqual([SEED, second, third, second, SEED])
  expect(found.pages).toEqual([read(SEED)])
})

it('names the failure of the page itself when its step was a file', async () => {
  const step = 'https://example.test/report'
  const found = await run({ [SEED]: [{ to: step }, { status: 500 }], [step]: ['file'] })
  expect(found.pages).toEqual([{ error: 'HTTP 500' }])
})
