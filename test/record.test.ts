import { describe, expect, it } from 'vitest'
import { blankRecord, type RecordSource, toPageRecord } from '../src/record.ts'
import type { Extracted } from '../src/types.ts'

const source: RecordSource = {
  url: 'https://a.test/asked',
  finalUrl: 'https://a.test/landed',
  depth: 2,
  parent: 'https://a.test/',
  status: 203,
  via: 'browser',
  cached: true,
}

function extracted(): Extracted {
  return {
    title: 'Title',
    description: 'Description',
    lang: 'fi',
    author: 'Author',
    published: '2026-01-02',
    modified: '2026-03-04',
    canonical: 'https://a.test/canonical',
    meta: { 'og:type': 'article' },
    jsonld: [{ '@type': 'Article' }],
    markdown: '# Title\n\nBody',
    text: 'Title\n\nBody',
    wordCount: 2,
    links: [{ url: 'https://a.test/next', text: 'next' }],
    images: [
      {
        src: 'https://a.test/chart.png',
        alt: 'Chart',
        title: 'Chart title',
        caption: 'Caption',
        headings: ['Results'],
        context: 'Around the chart',
        width: 640,
        height: 480,
      },
    ],
    tables: [{ index: 0, caption: '', headings: [], header: ['week'], rows: [['1']] }],
    notes: ['from the extractor'],
    paywalled: [],
  }
}

/** The key order of a row in pages.jsonl, which every writer keeps. */
const KEYS = [
  'url',
  'finalUrl',
  'depth',
  'parent',
  'status',
  'via',
  'cached',
  'fetchedAt',
  'file',
  'title',
  'description',
  'lang',
  'author',
  'published',
  'modified',
  'canonical',
  'wordCount',
  'text',
  'markdown',
  'links',
  'images',
  'tables',
  'jsonld',
  'meta',
  'notes',
  'paywalled',
  'error',
]

describe('toPageRecord', () => {
  it('carries every extracted field into the record, in the pages.jsonl key order', () => {
    const tables = [{ csv: 'tables/week.csv', rows: 1 }]
    const record = toPageRecord(source, extracted(), tables, ['from the browser'])
    expect(record).toEqual({
      url: 'https://a.test/asked',
      finalUrl: 'https://a.test/landed',
      depth: 2,
      parent: 'https://a.test/',
      status: 203,
      via: 'browser',
      cached: true,
      fetchedAt: expect.any(String),
      file: null,
      title: 'Title',
      description: 'Description',
      lang: 'fi',
      author: 'Author',
      published: '2026-01-02',
      modified: '2026-03-04',
      canonical: 'https://a.test/canonical',
      wordCount: 2,
      text: 'Title\n\nBody',
      markdown: '# Title\n\nBody',
      links: [{ url: 'https://a.test/next', text: 'next' }],
      images: [{ src: 'https://a.test/chart.png', alt: 'Chart' }],
      tables,
      jsonld: [{ '@type': 'Article' }],
      meta: { 'og:type': 'article' },
      notes: ['from the extractor', 'from the browser'],
      paywalled: [],
      error: null,
    })
    expect(Object.keys(record)).toEqual(KEYS)
    expect(new Date(record.fetchedAt).toISOString()).toBe(record.fetchedAt)
    expect(record.paywalled).toEqual(extracted().paywalled)
  })

  it('adds notes to the record without changing the extracted page', () => {
    const page = extracted()
    expect(toPageRecord(source, page, [], ['first']).notes).toEqual(['from the extractor', 'first'])
    expect(toPageRecord(source, page, []).notes).toEqual(['from the extractor'])
    expect(page.notes).toEqual(['from the extractor'])
  })
})

describe('blankRecord', () => {
  it('records the error with nothing extracted, in the same key order', () => {
    const record = blankRecord(source, 'HTTP 404')
    expect(record).toEqual({
      ...source,
      fetchedAt: expect.any(String),
      file: null,
      title: '',
      description: '',
      lang: '',
      author: '',
      published: '',
      modified: '',
      canonical: '',
      wordCount: 0,
      text: '',
      markdown: '',
      links: [],
      images: [],
      tables: [],
      jsonld: [],
      meta: {},
      notes: [],
      paywalled: [],
      error: 'HTTP 404',
    })
    expect(Object.keys(record)).toEqual(KEYS)
    expect(record.paywalled).toEqual([])
  })
})
