import type { LinkRef, PageMeta } from '../types.ts'
import { normalizeUrl } from '../url.ts'
import { squash, visibleText } from './text.ts'

/** The URL relative links resolve against: `<base href>` when the page sets one. */
export function baseUrlOf(doc: Document, url: string): string {
  const href = doc.querySelector('base[href]')?.getAttribute('href')
  if (!href) return url
  try {
    return new URL(href, url).href
  } catch {
    return url
  }
}

/** Reads JSON, also with raw line breaks or tabs in its strings, which real pages have. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // Everything below a space: the characters that JSON does not allow in a string.
    return JSON.parse(text.replace(/[^\u0020-\uffff]/g, ' '))
  }
}

/** The page's JSON-LD blocks, and in `notes` how many could not be read. */
function jsonLd(doc: Document, notes: string[]): unknown[] {
  const found: unknown[] = []
  let unreadable = 0
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    // Real pages wrap the block in CDATA, which JSON does not allow.
    const text = (script.textContent ?? '')
      .trim()
      .replace(/^(?:\/\/|\/\*)? ?<!\[CDATA\[(?: ?\*\/)?/, '')
      .replace(/(?:\/\/|\/\*)? ?\]\]>(?: ?\*\/)?$/, '')
    if (text === '') continue
    try {
      found.push(parseJson(text))
    } catch {
      unreadable++
    }
  }
  if (unreadable > 0) {
    const noun = unreadable === 1 ? 'block' : 'blocks'
    notes.push(
      `${unreadable} JSON-LD ${noun} could not be read, so facts such as the author may be missing.`,
    )
  }
  return found
}

/** A JSON-LD value as text: a string itself, or a thing's `name`. */
function nameOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const name = (value as { name?: unknown }).name
    if (typeof name === 'string') return name
  }
  return ''
}

function fromJsonLd(items: unknown[], key: string): string {
  const queue = [...items]
  while (queue.length > 0) {
    const item = queue.shift()
    if (Array.isArray(item)) {
      queue.push(...item)
      continue
    }
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (Array.isArray(record['@graph'])) queue.push(...record['@graph'])
    const value = record[key]
    if (Array.isArray(value)) {
      const names = value.map(nameOf).filter(Boolean)
      if (names.length > 0) return names.join(', ')
      queue.unshift(...value)
      continue
    }
    const name = nameOf(value)
    if (name) return name
  }
  return ''
}

const isAddress = (text: string) => /^https?:\/\//i.test(text)

/** Every author once: a name that is all or part of another entry adds nothing. */
function namesOnce(entries: string[]): string[] {
  const names = new Map<string, string>()
  for (const entry of entries) {
    const words = entry
      .toLowerCase()
      .split(/[^\p{L}\p{M}\p{N}'’-]+/u)
      .filter(Boolean)
    if (words[0] === 'by') words.shift()
    // The spaces around it keep `Ann Lee` apart from `Joann Leeds`.
    const key = ` ${words.join(' ')} `
    if (!names.has(key)) names.set(key, entry)
  }
  const keys = [...names.keys()]
  return keys
    .filter((key) => !keys.some((other) => other !== key && other.includes(key)))
    .map((key) => names.get(key) ?? '')
}

export function extractMeta(doc: Document, url: string, notes: string[] = []): PageMeta {
  const meta: Record<string, string> = {}
  const authors: string[] = []
  for (const tag of doc.querySelectorAll('meta[content]')) {
    const key = (tag.getAttribute('name') ?? tag.getAttribute('property') ?? '').toLowerCase()
    const content = squash(tag.getAttribute('content') ?? '')
    if (key && content && !(key in meta)) meta[key] = content
    if (key === 'author' && content && !isAddress(content)) authors.push(content)
  }
  const jsonld = jsonLd(doc, notes)
  // `article:author` often holds a profile's address, and a name says more.
  const named = meta['article:author'] ?? ''
  const canonicalHref = doc.querySelector('link[rel="canonical"][href]')?.getAttribute('href')
  const title = doc.querySelector('title')
  return {
    title: squash(title?.textContent ?? '') || meta['og:title'] || '',
    description: meta.description ?? meta['og:description'] ?? '',
    lang: (doc.documentElement.getAttribute('lang') ?? '').trim(),
    author:
      namesOnce(authors).join(', ') ||
      (isAddress(named) ? '' : named) ||
      fromJsonLd(jsonld, 'author'),
    published: meta['article:published_time'] ?? meta.date ?? fromJsonLd(jsonld, 'datePublished'),
    modified: meta['article:modified_time'] ?? fromJsonLd(jsonld, 'dateModified'),
    canonical: (canonicalHref && normalizeUrl(canonicalHref, url)) || '',
    meta,
    jsonld,
  }
}

/**
 * Every link of the page once. A link that the site marked rel="nofollow" has `nofollow` set, unless
 * the page also links there without the mark. Then it is that other link, in its place on the page.
 */
export function extractLinks(doc: Document, baseUrl: string): LinkRef[] {
  const links = new Map<string, LinkRef>()
  for (const anchor of doc.querySelectorAll('a[href], area[href]')) {
    const url = normalizeUrl(anchor.getAttribute('href') ?? '', baseUrl)
    if (!url) continue
    const text = visibleText(anchor)
    const marked = /\bnofollow\b/i.test(anchor.getAttribute('rel') ?? '')
    const existing = links.get(url)
    if (existing && (marked || !existing.nofollow)) {
      existing.text ||= text
      continue
    }
    links.delete(url)
    links.set(url, {
      url,
      text: text || existing?.text || '',
      ...(marked ? { nofollow: true } : {}),
    })
  }
  return [...links.values()]
}
