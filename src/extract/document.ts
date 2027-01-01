import type { Extracted } from '../types.ts'
import { BodyPool } from './body-pool.ts'
import { extractImages } from './images.ts'
import { removeHiddenAsides } from './main-content.ts'
import { baseUrlOf, extractLinks, extractMeta } from './meta.ts'
import { parseDocument } from './parse.ts'
import { extractTables, prepareDocumentTables } from './tables.ts'
import { blockText, countWords, squash } from './text.ts'

export { parseDocument } from './parse.ts'

const BODY_TIMEOUT_MS = 20_000
let pool: BodyPool | null = null

/** Stop the extraction workers, so a finished run can exit. */
export async function closeExtraction(): Promise<void> {
  await pool?.close()
  pool = null
}

/**
 * One page's text and data. Tables, links, images and metadata come from the whole page;
 * the Markdown body comes from Defuddle, after graphics have been replaced by their names.
 */
export async function extractDocument(
  html: string,
  url: string,
  options: { timeoutMs?: number } = {},
): Promise<Extracted> {
  const doc = parseDocument(html, url)
  const base = baseUrlOf(doc, url)
  const { notes, paywalled } = prepareDocumentTables(doc)
  const meta = extractMeta(doc, url, notes)
  const tables = extractTables(doc)
  const links = extractLinks(doc, base)
  const images = extractImages(doc, base)
  removeHiddenAsides(doc)
  const bodyText = doc.body ? blockText(doc.body) : ''

  let markdown = ''
  let text = ''
  let title = meta.title
  let author = meta.author
  let published = meta.published
  pool ??= new BodyPool(2)
  const body = await pool.run(html, url, options.timeoutMs ?? BODY_TIMEOUT_MS)
  if (body) {
    markdown = body.markdown.trim()
    const content = parseDocument(`<!doctype html><html><body>${body.content}</body></html>`, url)
    text = content.body ? blockText(content.body) : ''
    title = squash(body.title) || title
    author ||= squash(body.author)
    published ||= squash(body.published)
  } else {
    notes.push('Main-content extraction failed or ran out of time; the whole page text stands in.')
  }

  author ||= meta.meta.author ?? meta.meta['article:author'] ?? ''
  // Often only a year, so any other date on the page says more.
  published ||= meta.meta.citation_publication_date ?? ''

  // Defuddle picks a main column. On listing pages and app UIs that can be a sliver of what
  // a reader sees, so fall back to the whole page when it kept under a fifth of it.
  const sliver = body !== null && countWords(bodyText) > 5 * Math.max(1, countWords(text))
  if (sliver) {
    notes.push(
      'Main-content extraction kept under a fifth of the page text; the whole page text stands in.',
    )
  }
  if (!body || sliver) {
    text = bodyText
    markdown = bodyText
  } else if (body.missing.length > 0) {
    const [first = ''] = body.missing
    const noun = body.missing.length === 1 ? 'paragraph' : 'paragraphs'
    notes.push(
      `Main-content extraction left out ${body.missing.length} long ${noun} of the main content, the first starting "${squash(first).slice(0, 60)}".`,
    )
  }
  if (html.trim() === '') notes.push('The page was empty.')

  return {
    ...meta,
    title,
    author,
    published,
    markdown,
    text,
    wordCount: countWords(text),
    links,
    images,
    tables,
    notes,
    paywalled,
  }
}
