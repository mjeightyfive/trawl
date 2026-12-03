import type { ImageRef } from '../types.ts'
import { normalizeUrl } from '../url.ts'
import { headingPaths } from './tables.ts'
import { squash, visibleText } from './text.ts'

const MIN_SIZE = 64
const TRACKERS = /(pixel|spacer|blank|beacon|tracking|1x1)\.(gif|png|jpe?g)(\?|$)/i
/** Page chrome: images here are logos, badges and decoration, not content. */
const CHROME = '[aria-hidden="true"], nav, noscript, [role="banner"], [role="contentinfo"]'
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
  let best: { url: string; score: number } | null = null
  for (const candidate of candidates) {
    if (byWidth && candidate.w === 0) continue
    const score = byWidth ? candidate.w : candidate.x
    if (!best || score > best.score) best = { url: candidate.url, score }
  }
  return best?.url ?? null
}

function dimension(value: string | null): number | undefined {
  if (!value) return undefined
  const number = Number.parseInt(value, 10)
  return Number.isFinite(number) ? number : undefined
}

function sourceOf(img: Element): string | null {
  const picture = img.parentElement?.tagName.toUpperCase() === 'PICTURE' ? img.parentElement : null
  const candidates = [
    ...(picture
      ? [...picture.querySelectorAll('source')].map((s) => s.getAttribute('srcset'))
      : []),
    img.getAttribute('data-srcset'),
    img.getAttribute('srcset'),
  ]
  for (const srcset of candidates) {
    if (srcset) {
      const url = largestFromSrcset(srcset)
      if (url && !url.startsWith('data:')) return url
    }
  }
  for (const name of ['data-src', 'data-lazy-src', 'data-original', 'src']) {
    const value = img.getAttribute(name)
    if (value && !value.startsWith('data:')) return value
  }
  return null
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
function contextOf(img: Element, alt: string, caption: string): string {
  const block = img.closest(BLOCKS)
  const own = block ? squash(visibleText(block).replace(caption, '').replace(alt, '')) : ''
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
  const before = node.previousElementSibling ? visibleText(node.previousElementSibling) : ''
  const after = node.nextElementSibling ? visibleText(node.nextElementSibling) : ''
  return [before.slice(-CONTEXT_CHARS / 2), after].filter(Boolean).join(' ').slice(0, CONTEXT_CHARS)
}

/** Content images with what a reader would see around them. Icons and trackers are left out. */
export function extractImages(doc: Document, baseUrl: string): ImageRef[] {
  const headings = headingPaths(doc, 'img')
  const seen = new Set<string>()
  const images: ImageRef[] = []
  for (const img of doc.querySelectorAll('img')) {
    if (inPageChrome(img)) continue
    const raw = sourceOf(img)
    if (!raw || TRACKERS.test(raw)) continue
    const src = normalizeUrl(raw, baseUrl)
    if (!src || seen.has(src)) continue
    const width = dimension(img.getAttribute('width'))
    const height = dimension(img.getAttribute('height'))
    if ((width !== undefined && width < MIN_SIZE) || (height !== undefined && height < MIN_SIZE)) {
      continue
    }
    seen.add(src)
    const figcaption = img.closest('figure')?.querySelector('figcaption')
    const caption = figcaption ? visibleText(figcaption) : ''
    const alt = squash(img.getAttribute('alt') ?? '')
    images.push({
      src,
      alt,
      title: squash(img.getAttribute('title') ?? ''),
      caption,
      headings: headings.get(img) ?? [],
      context: contextOf(img, alt, caption),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    })
  }
  return images
}
