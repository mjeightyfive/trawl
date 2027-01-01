import { blockText, countWords, hasDisplayNone } from './text.ts'

const MAIN = 'main, [role="main"], article'
const HIDDEN = '[hidden], [aria-hidden="true"], [style*="display"]'
/** Defuddle leaves these out on purpose, reader comments included, so a note would be noise. */
const NOT_PROSE =
  'nav, aside, footer, form, dialog, noscript, [role="dialog"], #comments, .comments'
/** Windows and side columns. What stands in one is not the page's own main content. */
const BESIDE = 'aside, dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]'
const HEADING = 'h1, h2, h3, h4, h5, h6'
/** With fewer words outside its headings, a main element is a placeholder for hidden text. */
const MIN_VISIBLE_WORDS = 10
/** Shorter paragraphs are captions, bylines and labels. */
const LONG_PARAGRAPH_WORDS = 12

function isHidden(el: Element): boolean {
  return (
    el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true' || hasDisplayNone(el)
  )
}

function insideHidden(el: Element): boolean {
  for (let at = el.closest(HIDDEN); at; at = at.parentElement?.closest(HIDDEN) ?? null) {
    if (isHidden(at)) return true
  }
  return false
}

/** The matches that stand in no other match, so that text nested many levels deep is read once. */
function outermost(root: ParentNode, selector: string): Element[] {
  return [...root.querySelectorAll(selector)].filter((el) => !el.parentElement?.closest(selector))
}

/**
 * The visible main elements. On a page without any, the parent of the first heading, unless that
 * is the page's header, which says nothing about where the content is. An open window is passed
 * over: the page behind it is marked hidden, yet a reader still sees it.
 */
function mainElements(doc: Document): Element[] {
  const marked = outermost(doc, MAIN).filter((el) => !el.closest(BESIDE))
  const titles = marked.length === 0 ? [...doc.querySelectorAll('h1')] : []
  const heading = titles.find((title) => !title.closest(BESIDE))?.parentElement
  if (heading?.closest('header')) return []
  return (heading ? [heading] : marked).filter((el) => !insideHidden(el))
}

function wordsOutsideHeadings(el: Element): number {
  const headings = outermost(el, HEADING).map((heading) => blockText(heading))
  return countWords(blockText(el)) - countWords(headings.join(' '))
}

/** The prose paragraphs a reader sees in the main elements, in page order. */
function proseParagraphs(doc: Document): Element[] {
  const paragraphs: Element[] = []
  const walk = (el: Element) => {
    if (el.matches(NOT_PROSE) || isHidden(el)) return
    if (el.tagName === 'P') paragraphs.push(el)
    for (const child of el.children) walk(child)
  }
  for (const main of mainElements(doc)) if (!main.closest(NOT_PROSE)) walk(main)
  return paragraphs
}

/**
 * Remove the hidden blocks beside the main content, such as a closed cookie window. Defuddle
 * takes hidden text in place of a short page. Hidden parts inside the main content stay, since a
 * script may show them, and so does every hidden block while the main content is a placeholder.
 * React sends late parts of a page as `<div hidden id="S:0">`; those are content too.
 */
export function removeHiddenAsides(doc: Document): void {
  const mains = new Set(mainElements(doc))
  if (![...mains].some((main) => wordsOutsideHeadings(main) >= MIN_VISIBLE_WORDS)) return
  const insideMain = (el: Element) => {
    for (let at: Element | null = el; at; at = at.parentElement) if (mains.has(at)) return true
    return false
  }
  for (const el of doc.querySelectorAll(HIDDEN)) {
    if (isHidden(el) && !insideMain(el) && !/S:[\da-f]+$/.test(el.id)) el.remove()
  }
}

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '')

/**
 * Defuddle drops an element whose id holds one of its clutter words, such as `error-messages`.
 * An id that repeats the section's own heading is an anchor made from it, so it says nothing
 * about clutter: move it out of that match. A one-word id, such as `comments`, is matched whole
 * and stays.
 */
export function keepSectionsNamedByHeading(doc: Document): void {
  for (const main of mainElements(doc)) {
    for (const section of main.querySelectorAll('[id]')) {
      if (!/[-_:.]/.test(section.id)) continue
      const heading = section.querySelector(HEADING)
      if (!heading || slug(heading.textContent ?? '') !== slug(section.id)) continue
      if (section.querySelector('p') === null || section.querySelector('form, input, textarea'))
        continue
      section.setAttribute('data-trawl-id', section.id)
      section.removeAttribute('id')
    }
  }
}

const squeeze = (text: string) => text.replace(/\s+/g, '')

function longestTextNode(el: Element): string {
  let longest = ''
  for (const node of el.childNodes) {
    const text =
      node.nodeType === 3
        ? squeeze(node.textContent ?? '')
        : node.nodeType === 1
          ? longestTextNode(node as Element)
          : ''
    if (text.length > longest.length) longest = text
  }
  return longest
}

/** The long paragraphs of the main content, to compare with what the extraction kept. */
export function longParagraphs(doc: Document): { text: string; key: string }[] {
  return proseParagraphs(doc)
    .map((p) => ({ text: (p.textContent ?? '').trim(), key: longestTextNode(p) }))
    .filter(({ text }) => countWords(text) >= LONG_PARAGRAPH_WORDS)
}

/** The paragraphs whose longest run of text is not in `content`. */
export function missingParagraphs(
  paragraphs: { text: string; key: string }[],
  content: Document,
): string[] {
  const kept = squeeze(content.body?.textContent ?? '')
  let from = 0
  return paragraphs
    .filter(({ key }) => {
      // Page order is kept, so the search goes on from the last match before starting again.
      let at = kept.indexOf(key, from)
      if (at === -1) at = kept.indexOf(key)
      if (at !== -1) from = at
      return at === -1
    })
    .map(({ text }) => text)
}
