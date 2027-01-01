import type { ImageRef } from '../types.ts'
import { normalizeUrl } from '../url.ts'
import { headingPaths } from './tables.ts'
import { hasDisplayNone, squash, visibleText } from './text.ts'

const MIN_SIZE = 64
/** A PNG or JPEG only by its whole name, so that `eye-tracking.png` and `google-pixel.jpg` stay. */
const TRACKERS =
  /(?:(?:pixel|spacer|blank|beacon|tracking)\.gif|1x1\.(?:gif|png|jpe?g)|(?:^|\/)(?:(?:tracking[-_]?)?pixel|spacer|blank|beacon|tracking)\.(?:png|jpe?g))(?:\?|$)/i
/** Formats that OCR cannot read. */
const UNREADABLE = /\.(?:avif|heic|jxl)(?:\?|$)|^image\/(?:avif|heic|jxl)/i
/** trawl reads a page as a screen of this size does: the size of the window it opens in Chrome. */
const SCREEN_WIDTH = 1280
const SCREEN_HEIGHT = 900
/** One `em` or `rem` in pixels, as browsers set it. */
const EM = 16
/** Page chrome: images here are logos, badges and decoration, not content. */
const CHROME = '[aria-hidden="true"], nav, [role="banner"], [role="contentinfo"]'
/** The blocks whose own text is an image's context. */
const BLOCKS = 'figure, p, li, td'
/** Context never climbs past these: their text is a whole section, not the image's. */
const SECTIONS = 'section, article, main, body'
const CONTEXT_CHARS = 300

/**
 * The largest candidate in a srcset: widest `w`, else highest `x`, else the first. Candidates
 * are read as the HTML spec does: a URL is a run of non-whitespace (so commas inside it stay),
 * and its descriptors run to the next comma. When any candidate has a `w` descriptor, those
 * without one are ignored, since a bare URL means `1x` and says nothing about width. A
 * `data:` candidate is a placeholder, so it is skipped and the next candidate can win.
 */
export function largestFromSrcset(srcset: string): string | null {
  return bestInSrcset(srcset)?.url ?? null
}

function bestInSrcset(srcset: string): { url: string; width: number } | null {
  const candidates: { url: string; w: number; x: number }[] = []
  let at = 0
  while (at < srcset.length) {
    while (at < srcset.length && /[\s,]/.test(srcset.charAt(at))) at++
    const start = at
    while (at < srcset.length && !/\s/.test(srcset.charAt(at))) at++
    let url = srcset.slice(start, at)
    let descriptors = ''
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '')
    } else {
      const comma = srcset.indexOf(',', at)
      const end = comma === -1 ? srcset.length : comma
      descriptors = srcset.slice(at, end)
      at = end + 1
    }
    if (!url || /^data:/i.test(url)) continue
    let w = 0
    let x = 1
    for (const token of descriptors.trim().split(/\s+/)) {
      const match = /^(\d+(?:\.\d+)?)([wx])$/.exec(token)
      if (match?.[2] === 'w') w = Number(match[1])
      else if (match?.[2] === 'x') x = Number(match[1])
    }
    candidates.push({ url, w, x })
  }
  const byWidth = candidates.some((candidate) => candidate.w > 0)
  let best: { url: string; score: number; width: number } | null = null
  for (const candidate of candidates) {
    if (byWidth && candidate.w === 0) continue
    const score = byWidth ? candidate.w : candidate.x
    if (!best || score > best.score) {
      best = { url: candidate.url, score, width: candidate.w }
    }
  }
  return best
}

function dimension(value: string | null): number | undefined {
  const [, digits, unit = ''] = /^([-+]?\d+(?:\.\d*)?)\s*([a-z%]*)/i.exec(value?.trim() ?? '') ?? []
  if (digits === undefined) return undefined
  const size = Math.trunc(Number(digits) * (/^r?em$/i.test(unit) ? EM : 1))
  // `50%` is a share of the column, not a size in pixels. Nothing of anything is still nothing.
  const inPixels = /^(px|r?em)?$/i.test(unit) || size === 0
  return inPixels && Number.isSafeInteger(size) ? size : undefined
}

/** Whether the page states a size that only an icon or a tracker has. */
function isTiny(img: Element): boolean {
  return ['width', 'height'].some(
    (name) => (dimension(img.getAttribute(name)) ?? MIN_SIZE) < MIN_SIZE,
  )
}

const pixels = (value: string, unit = 'px') =>
  Number(value) * (unit.toLowerCase() === 'px' ? 1 : EM)

/** What a `media` can limit by a number, as it is on trawl's screen. */
const SCREEN: Record<string, number> = {
  width: SCREEN_WIDTH,
  height: SCREEN_HEIGHT,
  'aspect-ratio': SCREEN_WIDTH / SCREEN_HEIGHT,
}

/** A size in pixels, or a ratio such as `16/9`. NaN when it cannot be read. */
function limitOf(text = ''): number {
  const parts = /^([\d.]+)(?:(px|r?em)|\s*\/\s*([\d.]+))?$/i.exec(text)
  return parts ? pixels(parts[1] ?? '', parts[2]) / Number(parts[3] ?? 1) : Number.NaN
}

/**
 * Whether trawl's screen keeps to the upper limits in a condition, and with `exact` to the lower ones
 * too. Without it a lower limit rules no file out: one for larger screens is the same picture, or a
 * better one. A limit that cannot be read is NaN, which is neither passed nor met.
 */
function suitsSize(condition: string, exact: boolean): boolean {
  const parts = condition
    .replace(/^\s*max-(?:device-)?([a-z-]+)\s*:/i, '$1 <=')
    .replace(/^\s*min-(?:device-)?([a-z-]+)\s*:/i, '$1 >=')
    .split(/([<>]=?)/)
    .map((part) => part.trim().toLowerCase())
  return parts.every((sign, i) => {
    if (!/^[<>]/.test(sign)) return true
    const sides = [parts[i - 1] ?? '', parts[i + 1] ?? '']
    const [small = '', large = ''] = sign.startsWith('<') ? sides : sides.reverse()
    if (!exact && !(small in SCREEN)) return true
    const [low, high] = [SCREEN[small] ?? limitOf(small), SCREEN[large] ?? limitOf(large)]
    return !(low > high || (low === high && !sign.endsWith('=')))
  })
}

/** Conditions that a wide screen in daylight does not meet, and a `max-width` that cannot be read. */
const OTHER_USE =
  /prefers-color-scheme\s*:\s*dark|:\s*reduce\b|orientation\s*:\s*portrait|max-(?:device-)?width\s*:\s*calc|\bprint\b/i

/** A sum of sizes. `calc(48em - 1px)` is the usual way to end one range just before the next. */
const SUM = /calc\(\s*([\d.]+(?:px|r?em)(?:\s+[-+]\s+[\d.]+(?:px|r?em))*)\s*\)/gi

function suitsQuery(written: string): boolean {
  const query = written.replace(SUM, (_, sum: string) => {
    const sizes = sum.replace(/\s+/g, '').matchAll(/([-+]?[\d.]+)(px|r?em)/gi)
    return `${sizes.reduce((total, [, size = '', unit]) => total + pixels(size, unit), 0)}px`
  })
  // A `not` further in is too rare to work out, so such a query rules nothing out.
  if (/\S\s*\bnot\b/i.test(query)) return true
  const conditions = [...query.matchAll(/\(([^()]*)\)/g)].map(([, condition = '']) => condition)
  const not = /^\s*not\b/i.test(query)
  const met = !OTHER_USE.test(query) && conditions.every((one) => suitsSize(one, not))
  return met !== not
}

/** Whether a `media` suits trawl's screen. One query that does is enough. */
const suitsScreen = (media: string) => media.split(/,|\bor\b/i).some(suitsQuery)

/** A `media` without spaces and without `screen`, so that two ways to write it are equal. */
const sameScreens = (media: string) =>
  media
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/^(?:only)?(?:screen|all)(?:and|$)/, '')

interface Offer {
  url: string
  /** In pixels, or 0 when the page does not state it. */
  width: number
  /** The width to compare by. */
  rank: number
  readable: boolean
  /** Empty for the `<img>` and for a `<source>` without one. */
  media: string
}

/**
 * The best file a picture offers. The first `<source>` that suits trawl's screen leads, as in a
 * browser. Only files for the same screens compete with it, since another `media` can be another
 * crop; one without `media` competes with the `<img>` too. What is for other screens comes last.
 *
 * Among these the widest wins, else the first in page order. A `<source>` that states no width
 * counts as wide as the screen, since a browser takes it before the `<img>`. A format that OCR
 * reads wins over one it cannot read when it is nearly as wide. Placeholders are no offer, so null
 * says that the picture has nothing else.
 */
function sourceOf(img: Element, baseUrl: string): string | null {
  const picture = img.parentElement?.tagName.toUpperCase() === 'PICTURE' ? img.parentElement : null
  const offers: Offer[] = []
  const offer = (url: string, width: number, rank = width, type = '', media = '') => {
    if (url.startsWith('#') || TRACKERS.test(url) || !normalizeUrl(url, baseUrl)) return false
    const readable = !UNREADABLE.test(type) && !UNREADABLE.test(url)
    offers.push({ url, width, rank, readable, media })
    return true
  }
  const offerSet = (name: string) => {
    const found = bestInSrcset(img.getAttribute(name) ?? '')
    return found !== null && offer(found.url, found.width)
  }
  const offerFile = (name: string) => {
    const url = img.getAttribute(name)?.trim()
    return Boolean(url) && offer(url ?? '', 0)
  }
  for (const source of picture?.querySelectorAll('source') ?? []) {
    const found = bestInSrcset(source.getAttribute('srcset') ?? '')
    const type = source.getAttribute('type') ?? ''
    const media = source.getAttribute('media') ?? ''
    if (found) offer(found.url, found.width, found.width || SCREEN_WIDTH, type, media)
  }
  // Beside a real file in a `data-` attribute, the plain attribute holds only a preview.
  const lateSet = offerSet('data-srcset')
  if (!lateSet) offerSet('srcset')
  const lateFiles = ['data-src', 'data-lazy-src', 'data-original'].filter(offerFile)
  if (!lateSet && lateFiles.length === 0) offerFile('src')

  const lead = offers.find((found) => suitsScreen(found.media))
  const rivals = lead
    ? offers.filter((found) => sameScreens(found.media) === sameScreens(lead.media))
    : offers
  const widest = (from: Offer[]) =>
    from.reduce<Offer | null>((best, next) => (best && best.rank >= next.rank ? best : next), null)
  const best = widest(rivals)
  if (!best || best.readable) return best?.url ?? null
  const readable = widest(rivals.filter((found) => found.readable))
  if (!readable) return best.url
  const bothUnknown = readable.width === 0 && best.width === 0
  return bothUnknown || readable.rank >= best.rank * 0.8 ? readable.url : best.url
}

/**
 * A `<noscript>` image is the real one when the image right before it is only a placeholder, an
 * older way to load pictures late. Otherwise it repeats that image, or the one that a script added
 * right after it, or it is a tracker: those often stand at the end of a page, after a block that
 * may hold a placeholder too.
 */
function isUnneededFallback(img: Element, baseUrl: string): boolean {
  const fallback = img.closest('noscript')
  if (!fallback) return false
  // One placeholder stands for one picture.
  if (fallback.querySelector('img') !== img || hasDisplayNone(img)) return true
  const before = fallback.previousElementSibling
  const inPicture = before?.tagName.toUpperCase() === 'PICTURE'
  const placeholder = inPicture ? before.querySelector('img') : before
  if (placeholder?.tagName.toUpperCase() !== 'IMG') return true
  const after = fallback.nextElementSibling
  const isShown = (el: Element) =>
    el.tagName.toUpperCase() === 'IMG' && !isTiny(el) && sourceOf(el, baseUrl) !== null
  if (after && [after, ...after.children].some(isShown)) return true
  return isTiny(placeholder) || sourceOf(placeholder, baseUrl) !== null
}

/**
 * A header or footer is page chrome, unless it belongs to an article or the main content. An
 * unlabelled image inside a button is a button icon; a labelled one (a lightbox trigger) stays.
 */
function inPageChrome(img: Element): boolean {
  if (img.closest(CHROME)) return true
  if (img.closest('button, [role="button"]') && !squash(img.getAttribute('alt') ?? '')) {
    return true
  }
  const band = img.closest('header, footer')
  return band !== null && band.closest('article, main') === null
}

/**
 * The text a reader sees beside an image: its own figure, paragraph, item or cell, less its
 * alt text and caption; else the blocks just before and after it. Only those few elements are
 * read, never the whole section.
 */
function contextOf(
  img: Element,
  alt: string,
  caption: string,
  textOf: (el: Element) => string,
): string {
  const block = img.closest(BLOCKS)
  // As much as the result can need, once the caption and the alt text are taken out of it.
  const enough = CONTEXT_CHARS + caption.length + alt.length + 4
  const own = block
    ? squash(textOf(block).slice(0, enough).replace(caption, '').replace(alt, ''))
    : ''
  if (own) return own.slice(0, CONTEXT_CHARS)
  let node: Element = block ?? img
  while (
    !node.previousElementSibling &&
    !node.nextElementSibling &&
    node.parentElement &&
    !node.parentElement.matches(SECTIONS)
  ) {
    node = node.parentElement
  }
  const before = node.previousElementSibling ? textOf(node.previousElementSibling) : ''
  const after = node.nextElementSibling ? textOf(node.nextElementSibling) : ''
  return [before.slice(-CONTEXT_CHARS / 2), after].filter(Boolean).join(' ').slice(0, CONTEXT_CHARS)
}

/** Content images with what a reader would see around them. Icons and trackers are left out. */
export function extractImages(doc: Document, baseUrl: string): ImageRef[] {
  const headings = headingPaths(doc, 'img')
  const seen = new Set<string>()
  const images: ImageRef[] = []
  // Many images can share one list item or cell, so each block is read once.
  const read = new Map<Element, string>()
  const textOf = (el: Element) => {
    const text = read.get(el) ?? visibleText(el)
    read.set(el, text)
    return text
  }
  for (const img of doc.querySelectorAll('img')) {
    if (inPageChrome(img) || isUnneededFallback(img, baseUrl)) continue
    const raw = sourceOf(img, baseUrl)
    const src = raw && normalizeUrl(raw, baseUrl)
    if (!src || seen.has(src) || isTiny(img)) continue
    const width = dimension(img.getAttribute('width'))
    const height = dimension(img.getAttribute('height'))
    seen.add(src)
    const figcaption = img.closest('figure')?.querySelector('figcaption')
    const caption = figcaption ? textOf(figcaption) : ''
    const alt = squash(img.getAttribute('alt') ?? '')
    images.push({
      src,
      alt,
      title: squash(img.getAttribute('title') ?? ''),
      caption,
      headings: headings.get(img) ?? [],
      context: contextOf(img, alt, caption, textOf),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    })
  }
  return images
}
