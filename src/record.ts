import type { Extracted, PageRecord, Via } from './types.ts'

/** Where a page came from and how it was fetched: the fields extraction does not give. */
export interface RecordSource {
  url: string
  finalUrl: string
  depth: number
  parent: string | null
  status: number
  via: Via
  cached: boolean
}

/** A page's row in `pages.jsonl`. `notes` follow the extractor's own, such as the browser's. */
export function toPageRecord(
  source: RecordSource,
  extracted: Extracted,
  tables: PageRecord['tables'],
  notes: string[] = [],
): PageRecord {
  return {
    url: source.url,
    finalUrl: source.finalUrl,
    depth: source.depth,
    parent: source.parent,
    status: source.status,
    via: source.via,
    cached: source.cached,
    fetchedAt: new Date().toISOString(),
    file: null,
    title: extracted.title,
    description: extracted.description,
    lang: extracted.lang,
    author: extracted.author,
    published: extracted.published,
    modified: extracted.modified,
    canonical: extracted.canonical,
    wordCount: extracted.wordCount,
    text: extracted.text,
    markdown: extracted.markdown,
    links: extracted.links,
    images: extracted.images.map((image) => ({ src: image.src, alt: image.alt })),
    tables,
    jsonld: extracted.jsonld,
    meta: extracted.meta,
    notes: [...extracted.notes, ...notes],
    paywalled: extracted.paywalled,
    error: null,
  }
}

/** The row for a page or file that failed with `error`, with nothing extracted. */
export function blankRecord(source: RecordSource, error: string): PageRecord {
  const nothing: Extracted = {
    title: '',
    description: '',
    lang: '',
    author: '',
    published: '',
    modified: '',
    canonical: '',
    meta: {},
    jsonld: [],
    markdown: '',
    text: '',
    wordCount: 0,
    links: [],
    images: [],
    tables: [],
    notes: [],
    paywalled: [],
  }
  return { ...toPageRecord(source, nothing, []), error }
}
