import { expect, it } from 'vitest'
import { looksLikeAppShell } from '../src/detect.ts'
import { extractImages } from '../src/extract/images.ts'
import { parseDocument } from '../src/extract/parse.ts'
import { blockText, inlineAccessibleNames, textOutsideTables } from '../src/extract/text.ts'

/** How often `run` reads the element `selector`, which says more than a time on a busy machine. */
function readsOf(html: string, selector: string, run: (doc: Document) => unknown): number {
  const doc = parseDocument(
    `<!doctype html><html><body>${html}</body></html>`,
    'https://a.example/',
  )
  const el = doc.querySelector(selector) as Element
  const hasAttribute = el.hasAttribute.bind(el)
  let reads = 0
  el.hasAttribute = (name) => {
    if (name === 'hidden') reads++
    return hasAttribute(name)
  }
  run(doc)
  return reads
}

it('reads the innermost of nested replies with labelled icons a few times, not once per icon', () => {
  const icons = ['Up', 'Down', 'Reply', 'Share'].map((name) => `<svg aria-label="${name}"></svg>`)
  let thread = '<p id="innermost">First</p>'
  for (let level = 0; level < 6; level++) {
    thread = `<div>${icons.join('')}<p>Reply ${level}</p>${thread}</div>`
  }
  expect(readsOf(thread, '#innermost', (doc) => blockText(doc.body))).toBeLessThan(5)
})

it('keeps numbers apart in text that was read before for the icon beside it', () => {
  const textOf = (html: string) =>
    blockText(parseDocument(`<body>${html}</body>`, 'https://a.example/').body)
  const icon = '<svg aria-label="Icon"></svg>'
  expect(textOf(`<p>${icon}10<sup>2</sup></p>`)).toBe('Icon 10^2')
  expect(textOf(`<p>${icon}10<b><sup>2</sup> m</b></p>`)).toBe('Icon 10^2 m')
  expect(textOf(`<p>${icon}<del>100</del>80</p>`)).toBe('Icon 100 80')
  expect(textOf(`<p>${icon}80<del>100</del></p>`)).toBe('Icon 80 100')
  expect(textOf(`<p>${icon}8<b>0</b></p>`)).toBe('Icon 80')
  const power = '<svg aria-label="2"></svg><i><sup>2</sup></i>'
  expect(textOf(`<p>${icon}10<b>${power}</b></p>`)).toBe('Icon 10^2')
})

it('adds no label to an element whose text was read before for the icon in it', () => {
  const doc = parseDocument(
    '<p><b aria-label="Direction"><svg aria-label="Up"></svg><i>Up</i></b></p>',
    'https://a.example/',
  )
  expect(blockText(doc.body)).toBe('Up')
})

it('leaves an inner table out of a cell that was read before for the icon in it', () => {
  const doc = parseDocument(
    '<div id="cell"><svg aria-label="Icon"></svg><div>Own <table><tr><td>Inner</td></tr></table></div></div>',
    'https://a.example/',
  )
  expect(textOutsideTables(doc.querySelector('#cell') as Element)).toBe('Icon Own')
})

it('stops reading beside a labelled icon once the text is longer than its name', () => {
  const icons = '<svg aria-label="Up"></svg>'.repeat(50)
  const post = `<div>${icons}<p>A long reply</p><p id="last">The end</p></div>`
  expect(readsOf(post, '#last', inlineAccessibleNames)).toBe(0)
})

it('replaces a labelled icon unless all the text beside it is its name', () => {
  const inlined = (html: string) => {
    const doc = parseDocument(`<body>${html}</body>`, 'https://a.example/')
    inlineAccessibleNames(doc)
    return doc.body.innerHTML
  }
  const icon = '<svg aria-label="Up"></svg>'
  expect(inlined(`<p>${icon}<b>up</b></p>`)).toBe('<p><b>up</b></p>')
  expect(inlined(`<p>${icon}<b>up</b> 5</p>`)).toBe('<p><span>Up</span><b>up</b> 5</p>')
})

it('reads a list item once for all the images in it', () => {
  const images = Array.from({ length: 50 }, (_, i) => `<img src="/${i}.png" alt="${i}">`).join('')
  const list = `<ul><li><span>Our pictures.</span>${images}</li></ul>`
  expect(readsOf(list, 'span', (doc) => extractImages(doc, 'https://a.example/'))).toBe(1)
})

it('takes a long alt text out of the context before cutting it', () => {
  const alt = 'Alt words. '.repeat(40).trim()
  const doc = parseDocument(
    `<ul><li><img src="/a.png" alt="${alt}"> ${'After. '.repeat(100)}</li></ul>`,
    'https://a.example/',
  )
  const [image] = extractImages(doc, 'https://a.example/')
  expect(image?.context).toBe('After. '.repeat(100).slice(0, 300))
})

it('takes a long caption out of the context before cutting it', () => {
  const caption = 'Caption words. '.repeat(40).trim()
  const doc = parseDocument(
    `<figure><img src="/a.png"><figcaption>${caption}</figcaption> ${'After. '.repeat(100)}</figure>`,
    'https://a.example/',
  )
  const [image] = extractImages(doc, 'https://a.example/')
  expect(image?.context).toBe('After. '.repeat(100).slice(0, 300))
})

// The pattern used to take several seconds on these pages. It now takes a few milliseconds.
it.each([
  ['unclosed tags', '<a '.repeat(50_000)],
  ['one endless tag name', `<${'a'.repeat(100_000)}`],
  ['unclosed noscript tags', '<noscript '.repeat(50_000)],
])('checks a page of %s for an app shell in under a second', (_, page) => {
  const start = performance.now()
  expect(looksLikeAppShell(page, 0)).toBe(false)
  expect(performance.now() - start).toBeLessThan(1_000)
})
