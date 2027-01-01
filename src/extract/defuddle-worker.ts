import { parentPort } from 'node:worker_threads'
import { Defuddle } from 'defuddle/node'
import {
  keepSectionsNamedByHeading,
  longParagraphs,
  missingParagraphs,
  removeHiddenAsides,
} from './main-content.ts'
import { parseDocument } from './parse.ts'
import { prepareDocumentTables } from './tables.ts'
import { flattenLayoutTables, inlineAccessibleNames } from './text.ts'

export interface BodyRequest {
  id: number
  html: string
  url: string
}

export type BodyResponse =
  | {
      id: number
      ok: true
      content: string
      markdown: string
      title: string
      author: string
      published: string
      /** Long paragraphs of the main content that are not in `content`. */
      missing: string[]
    }
  | { id: number; ok: false; error: string }

const CUT_OFF_PARAGRAPHS = 3
const SLOW_PAGE_MS = 5_000

parentPort?.on('message', async ({ id, html, url }: BodyRequest) => {
  try {
    const doc = parseDocument(html, url)
    // Defuddle treats Radix's vertical orientation as clutter and removes whole accordions.
    const accordionSections = doc.querySelectorAll(
      '[data-orientation="vertical"]:has(h1, h2, h3, h4, h5, h6)',
    )
    for (const section of accordionSections) {
      section.removeAttribute('data-orientation')
      for (const el of section.querySelectorAll('[data-orientation="vertical"]')) {
        el.removeAttribute('data-orientation')
      }
    }
    // Defuddle substring-matches delimited ids against its clutter words, so a section such as
    // `sdb-interactions` is dropped whole. A section holding its own heading and a data table is
    // content: keep its id as `data-trawl-id`, out of that match.
    for (const section of doc.querySelectorAll(
      ':is(main, article) [id]:has(h1, h2, h3, h4, h5, h6):has(table)',
    )) {
      const sectionId = section.getAttribute('id') ?? ''
      if (!/[-_:.]/.test(sectionId)) continue
      section.setAttribute('data-trawl-id', sectionId)
      section.removeAttribute('id')
    }
    // Defuddle turns `#references` into footnotes and then deletes that list, keeping only
    // the entries the article cites. The id is what pairs a row with its citation, so without
    // it the bibliography stays a list and every entry is kept.
    for (const item of doc.querySelectorAll('#references li[id]')) {
      item.removeAttribute('id')
    }
    keepSectionsNamedByHeading(doc)
    removeHiddenAsides(doc)
    prepareDocumentTables(doc)
    inlineAccessibleNames(doc)
    flattenLayoutTables(doc)
    const paragraphs = longParagraphs(doc)
    const read = async (removeContentPatterns: boolean) => {
      const result = await Defuddle(doc, url, {
        separateMarkdown: true,
        useAsync: false,
        removeContentPatterns,
      })
      const content = parseDocument(`<body>${result.content ?? ''}</body>`, url)
      return { result, missing: missingParagraphs(paragraphs, content) }
    }
    const started = performance.now()
    let { result, missing } = await read(true)
    // Defuddle cuts an article off after a line such as "© 2024 Ann Lee" or "Comments". When
    // that took several paragraphs, read the page again without those patterns, unless the page
    // is so slow that a second pass could reach the time limit.
    if (missing.length >= CUT_OFF_PARAGRAPHS && performance.now() - started < SLOW_PAGE_MS) {
      const whole = await read(false)
      if (missing.length - whole.missing.length >= CUT_OFF_PARAGRAPHS) ({ result, missing } = whole)
    }
    parentPort?.postMessage({
      id,
      ok: true,
      content: result.content ?? '',
      markdown: result.contentMarkdown ?? '',
      title: result.title ?? '',
      author: result.author ?? '',
      published: result.published ?? '',
      missing,
    } satisfies BodyResponse)
  } catch (error) {
    parentPort?.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    } satisfies BodyResponse)
  }
})
