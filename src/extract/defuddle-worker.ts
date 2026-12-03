import { parentPort } from 'node:worker_threads'
import { Defuddle } from 'defuddle/node'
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
    }
  | { id: number; ok: false; error: string }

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
    prepareDocumentTables(doc)
    inlineAccessibleNames(doc)
    flattenLayoutTables(doc)
    const result = await Defuddle(doc, url, { separateMarkdown: true, useAsync: false })
    parentPort?.postMessage({
      id,
      ok: true,
      content: result.content ?? '',
      markdown: result.contentMarkdown ?? '',
      title: result.title ?? '',
      author: result.author ?? '',
      published: result.published ?? '',
    } satisfies BodyResponse)
  } catch (error) {
    parentPort?.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    } satisfies BodyResponse)
  }
})
