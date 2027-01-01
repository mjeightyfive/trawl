export type LeafKind = 'files' | 'data' | 'images' | 'media'
export type Kind = 'page' | LeafKind
export type Scope = 'host' | 'domain' | 'path'
export type Via = 'http' | 'browser' | 'file'

export interface LinkRef {
  url: string
  text: string
  /** The site marked the link rel="nofollow", so a crawl does not follow it. */
  nofollow?: true
}

export interface ImageRef {
  src: string
  alt: string
  title: string
  caption: string
  headings: string[]
  context: string
  width?: number
  height?: number
}

export interface TableRecord {
  index: number
  caption: string
  headings: string[]
  header: string[]
  rows: string[][]
}

export interface Paywalled {
  section: string
  label: string
}

export interface PageMeta {
  title: string
  description: string
  lang: string
  author: string
  published: string
  modified: string
  canonical: string
  meta: Record<string, string>
  jsonld: unknown[]
}

export interface Extracted extends PageMeta {
  markdown: string
  text: string
  wordCount: number
  links: LinkRef[]
  images: ImageRef[]
  tables: TableRecord[]
  /** Anything a reader of the output should know about how this page was extracted. */
  notes: string[]
  /** Rows a paywall locked: their public labels only, never their values. */
  paywalled: Paywalled[]
}

export interface PageRecord {
  url: string
  finalUrl: string
  depth: number
  parent: string | null
  status: number
  via: Via
  cached: boolean
  fetchedAt: string
  file: string | null
  title: string
  description: string
  lang: string
  author: string
  published: string
  modified: string
  canonical: string
  wordCount: number
  text: string
  markdown: string
  links: LinkRef[]
  /** Join to `images.jsonl` on `src` for the downloaded file. */
  images: { src: string; alt: string }[]
  /** Which merged CSV each of the page's tables went to, and how many rows it added. */
  tables: { csv: string; rows: number }[]
  jsonld: unknown[]
  meta: Record<string, string>
  notes: string[]
  /** Rows a paywall locked: their public labels only, never their values. */
  paywalled: Paywalled[]
  error: string | null
}

export interface Skipped {
  url: string
  reason: string
}
