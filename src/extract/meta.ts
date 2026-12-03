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

function jsonLd(doc: Document): unknown[] {
  const found: unknown[] = []
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      found.push(JSON.parse(script.textContent ?? ''))
    } catch {}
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

export function extractMeta(doc: Document, url: string): PageMeta {
  const meta: Record<string, string> = {}
  for (const tag of doc.querySelectorAll('meta[content]')) {
    const key = (tag.getAttribute('name') ?? tag.getAttribute('property') ?? '').toLowerCase()
    const content = squash(tag.getAttribute('content') ?? '')
    if (key && content && !(key in meta)) meta[key] = content
  }
  const jsonld = jsonLd(doc)
  const canonicalHref = doc.querySelector('link[rel="canonical"][href]')?.getAttribute('href')
  const title = doc.querySelector('title')
  return {
    title: squash(title?.textContent ?? '') || meta['og:title'] || '',
    description: meta.description ?? meta['og:description'] ?? '',
    lang: (doc.documentElement.getAttribute('lang') ?? '').trim(),
    author: meta.author ?? meta['article:author'] ?? fromJsonLd(jsonld, 'author'),
    published: meta['article:published_time'] ?? meta.date ?? fromJsonLd(jsonld, 'datePublished'),
    modified: meta['article:modified_time'] ?? fromJsonLd(jsonld, 'dateModified'),
    canonical: (canonicalHref && normalizeUrl(canonicalHref, url)) || '',
    meta,
    jsonld,
  }
}

export function extractLinks(doc: Document, baseUrl: string): LinkRef[] {
  const links = new Map<string, LinkRef>()
  for (const anchor of doc.querySelectorAll('a[href], area[href]')) {
    if (/\bnofollow\b/i.test(anchor.getAttribute('rel') ?? '')) continue
    const url = normalizeUrl(anchor.getAttribute('href') ?? '', baseUrl)
    if (!url) continue
    const text = visibleText(anchor)
    const existing = links.get(url)
    if (!existing) links.set(url, { url, text })
    else if (!existing.text && text) existing.text = text
  }
  return [...links.values()]
}
