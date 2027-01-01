const SKIP = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'HEAD'])
const GRAPHIC = new Set(['svg', 'SVG'])

export function squash(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })

/** Words between spaces; a run in a script written without spaces is split by the segmenter. */
export function countWords(text: string): number {
  let count = 0
  for (const [run] of text.matchAll(/\S+/g)) {
    if (!UNSPACED_SCRIPT.test(run)) count++
    else for (const segment of segmenter.segment(run)) if (segment.isWordLike) count++
  }
  return count
}

/** Elements that stand apart from the text beside them, and start a paragraph in `blockText`. */
const BLOCK_TAGS =
  'address article aside blockquote dd details dialog div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li main nav ol p pre section summary table tr ul'.split(
    ' ',
  )
const BLOCK = BLOCK_TAGS.join(', ')
/** In one line of text these get a space on each side, so that two values never join. */
const SPACED = new Set([...BLOCK_TAGS, 'br', 'td', 'th', 'option'].map((tag) => tag.toUpperCase()))
const STRUCK = new Set(['DEL', 'S', 'STRIKE'])

function isMarkedHidden(el: Element): boolean {
  return el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('hidden')
}

export function hasDisplayNone(el: Element): boolean {
  return /(?:^|;)\s*display\s*:\s*none/i.test(el.getAttribute('style') ?? '')
}

const STARTS_WITH_NUMBER = /^\s*[-+−–]?\d/
const AFTER_NUMBER = /[\d\]]/

/** A line of text as it grows, with what the next piece needs to know about the one before. */
class Line {
  text = ''
  /** The last character. Reading it from `text` would copy the whole line each time. */
  last = ''
  /** Whether the line holds more than spaces. */
  filled = false
  /** The struck-out element whose text is being added. */
  struck: Element | null = null
  private lastStruck: Element | null = null
  /** Whether the first piece is a number, which reads differently after another number. */
  private startsWithNumber = false

  add(piece: string): void {
    if (piece === '') return
    if (this.text === '') this.startsWithNumber = STARTS_WITH_NUMBER.test(piece)
    // An old price beside a new one, `<del>100</del>80`, must not read as 10080.
    if (this.struck !== this.lastStruck && /\d/.test(this.last) && /^\d/.test(piece)) {
      this.text += ' '
    }
    this.text += piece
    this.last = piece.at(-1) ?? ''
    this.filled ||= /\S/.test(piece)
    this.lastStruck = this.struck
  }

  /**
   * Add a part of the page that was read into a line of its own. False when its text depends on
   * what stands before it here, as in `10<sup>11</sup>`: that part must be read again.
   */
  addRead(part: Line): boolean {
    if (part.text === '') return true
    if (part.startsWithNumber && AFTER_NUMBER.test(this.last)) return false
    if (this.text === '') this.startsWithNumber = part.startsWithNumber
    this.text += part.text
    this.last = part.last
    this.filled ||= part.filled
    this.lastStruck = part.lastStruck ?? this.struck
    return true
  }
}

/**
 * What one pass over a page has read for its graphics. A graphic asks for the text beside it,
 * which may hold more graphics that ask the same, so without this each level of nesting
 * multiplies the work. It holds only while the page does not change.
 */
class Pass {
  /** Elements beside a graphic, each read into a line of its own. */
  readonly lines = new Map<Element, Line>()
  /** For the parent of a graphic, the text beside its graphics, in lower case. */
  readonly beside = new Map<Element, string>()
}

function isGraphic(el: Element): boolean {
  return GRAPHIC.has(el.tagName) || el.getAttribute('role') === 'img'
}

/**
 * The name a screen reader would give a graphic: `aria-label`, then `aria-labelledby`,
 * `title`, `alt`, then an SVG's own `<title>`. Empty when it has none.
 */
export function accessibleName(el: Element): string {
  const label = el.getAttribute('aria-label')
  if (label && squash(label)) return squash(label)
  const labelledBy = el.getAttribute('aria-labelledby')
  if (labelledBy) {
    const doc = el.ownerDocument
    const text = labelledBy
      .split(/\s+/)
      .map((id) => doc.getElementById(id)?.textContent ?? '')
      .join(' ')
    if (squash(text)) return squash(text)
  }
  const title = el.getAttribute('title')
  if (title && squash(title)) return squash(title)
  const alt = el.getAttribute('alt')
  if (alt && squash(alt)) return squash(alt)
  if (GRAPHIC.has(el.tagName)) {
    for (const child of el.children) {
      if (child.tagName.toLowerCase() === 'title' && squash(child.textContent ?? '')) {
        return squash(child.textContent ?? '')
      }
    }
  }
  return ''
}

/**
 * Text as a reader perceives it: a graphic contributes its accessible name, an image its
 * alt text, and an element with no text of its own falls back to its `aria-label`.
 */
export function visibleText(el: Element): string {
  return squash(lineOf(el))
}

/** `visibleText` of a cell without the tables inside it. */
export function textOutsideTables(el: Element): string {
  return squash(lineOf(el, (inner) => inner.tagName.toUpperCase() === 'TABLE'))
}

/**
 * `visibleText` of a cell without its raised notes and without `parts`, and those of the parts
 * that a reader can see. The cell is read once, however many parts it has.
 */
export function textBeside(
  el: Element,
  parts: ReadonlySet<Element>,
): { text: string; seen: Set<Element> } {
  const seen = new Set<Element>()
  const line = lineOf(el, (inner) => {
    if (parts.has(inner)) seen.add(inner)
    return parts.has(inner) || inner.tagName.toUpperCase() === 'SUP'
  })
  return { text: squash(line), seen }
}

/** Whether `el`'s parent already has `name` as its own visible text beside the graphic. */
function graphicNameRedundant(el: Element, name: string, pass: Pass): boolean {
  const parent = el.parentElement
  if (!parent) return false
  let beside = pass.beside.get(parent)
  if (beside === undefined) {
    beside = textBesideGraphics(parent, pass)
    pass.beside.set(parent, beside)
  }
  return beside === name.toLowerCase()
}

/**
 * The text of `parent` without the graphics right inside it, so it is the same for each. With
 * `enough`, reading stops once the text is longer than that.
 */
function textBesideGraphics(parent: Element, pass: Pass, enough?: number): string {
  let text = ''
  let length = 0
  for (const node of parent.childNodes) {
    let piece = ''
    if (node.nodeType === 3) piece = node.textContent ?? ''
    else if (node.nodeType === 1 && !isGraphic(node as Element)) {
      const line = new Line()
      collect(node as Element, line, pass)
      pass.lines.set(node as Element, line)
      piece = line.text
    }
    text += piece
    if (enough !== undefined) {
      length += squash(piece).length
      if (length > enough) break
    }
  }
  return squash(text).toLowerCase()
}

const isBlank = (node: Node) => !/\S/.test(node.textContent ?? '')

/**
 * Whether a raised or lowered number is a footnote: it holds a link, or a link holds it and
 * nothing else. In `<a>10<sup>11</sup> stars</a>` the link is around a value with a power.
 */
function isFootnote(el: Element): boolean {
  if (el.querySelector('a')) return true
  for (let at: Element | null = el; at; at = at.parentElement) {
    if (at.tagName.toUpperCase() === 'A') return true
    for (let node = at.previousSibling; node; node = node.previousSibling) {
      if (!isBlank(node)) return false
    }
    for (let node = at.nextSibling; node; node = node.nextSibling) {
      if (!isBlank(node)) return false
    }
  }
  return false
}

/** What stands right after `node` in the same line, also outside the `<b>` or `<span>` it ends. */
function nextInLine(node: Node): Node | null {
  let at = node
  while (!at.nextSibling) {
    const parent = at.parentElement
    if (!parent || SPACED.has(parent.tagName.toUpperCase())) return null
    at = parent
  }
  return at.nextSibling
}

/** Whether `el` is the 1 of `2<sup>1</sup>/<sub>2</sub>`, which is two and a half. */
function isNumerator(el: Element): boolean {
  const slash = nextInLine(el)
  if (!slash || !/^\s*[/⁄]\s*$/.test(slash.textContent ?? '')) return false
  const next = nextInLine(slash)
  if (next?.nodeType !== 1 || !/^\s*\d+\s*$/.test(next.textContent ?? '')) return false
  const below = (next as Element).matches('sub')
    ? (next as Element)
    : (next as Element).querySelector('sub')
  return below !== null && !isFootnote(below)
}

/**
 * The text of a `<sup>` or `<sub>` after the character `before`. A number after a digit gets a
 * mark, so that `10<sup>11</sup>` does not read as 1011: `^`, `_`, or brackets for a footnote.
 * The raised cents of `$19<sup>99</sup>` get `^` too: `$10<sup>12</sup>` can be a price or a
 * power, and a point put in the wrong one would be a wrong value that looks right.
 */
function markedNumber(el: Element, before: string, text: string): string {
  if (!AFTER_NUMBER.test(before) || !STARTS_WITH_NUMBER.test(text)) return text
  if (isFootnote(el)) return `[${squash(text)}]`
  const raised = el.tagName.toUpperCase() === 'SUP'
  if (raised && /^\s*\d+\s*$/.test(text) && isNumerator(el)) return ` ${squash(text)}`
  return `${raised ? '^' : '_'}${squash(text)}`
}

/**
 * Whether `el` is a hidden span that says nothing: a sort key, or a label for scripts. Wikipedia
 * hides a formula in one, beside a picture of it; the formula stays unless the picture names it.
 */
function isHiddenLabel(el: Element): boolean {
  if (!hasDisplayNone(el)) return false
  if (!el.querySelector('math')) return true
  const picture = el.nextElementSibling
  if (picture?.tagName.toUpperCase() !== 'IMG' || isMarkedHidden(picture)) return false
  return squash(picture.getAttribute('alt') ?? '') !== ''
}

type LeaveOut = (el: Element) => boolean

function lineOf(el: Element, leaveOut?: LeaveOut): string {
  const line = new Line()
  collect(el, line, new Pass(), leaveOut)
  return line.text
}

/** Add the text of `el` to `line`. One call for each level, so deep nesting fits the stack. */
function collect(el: Element, line: Line, pass: Pass, leaveOut?: LeaveOut): void {
  const read = leaveOut ? undefined : pass.lines.get(el)
  if (read && line.addRead(read)) return
  const tag = el.tagName.toUpperCase()
  if (SKIP.has(tag)) return
  if (isMarkedHidden(el) || leaveOut?.(el)) return
  if (isGraphic(el)) {
    const name = accessibleName(el)
    if (name && !graphicNameRedundant(el, name, pass)) line.add(` ${name} `)
    return
  }
  if (tag === 'SPAN' && isHiddenLabel(el)) return
  // A formula carries its own source beside the drawn symbols; one of the two is enough.
  const source = tag === 'MATH' && el.querySelector('annotation[encoding="application/x-tex"]')
  if (source || tag === 'IMG') {
    line.add(` ${(source ? source.textContent : el.getAttribute('alt')) ?? ''} `)
    return
  }

  const own = tag === 'SUP' || tag === 'SUB' ? new Line() : line
  const { struck, filled } = own
  own.filled = false
  if (STRUCK.has(tag)) own.struck = el
  if (SPACED.has(tag)) own.add(' ')
  for (const node of el.childNodes) {
    if (node.nodeType === 3) own.add(node.textContent ?? '')
    else if (node.nodeType === 1) collect(node as Element, own, pass, leaveOut)
  }
  if (!own.filled) {
    const label = el.getAttribute('aria-label')
    if (label) own.add(` ${label} `)
  }
  if (SPACED.has(tag)) own.add(' ')
  own.struck = struck
  own.filled ||= filled
  if (own !== line) line.add(markedNumber(el, line.last, own.text))
}

/**
 * Plain text, one paragraph per block-level element, wherever the text sits: a `div` starts a
 * paragraph as a `p` does. Navigation, scripts and hidden elements are left out; a table row is
 * one paragraph, its cells separated by spaces.
 */
export function blockText(root: Element): string {
  const paragraphs: string[] = []
  const pass = new Pass()
  let line = new Line()
  const flush = () => {
    const text = squash(line.text)
    if (text) paragraphs.push(text)
    const { struck } = line
    line = new Line()
    line.struck = struck
  }
  const walk = (el: Element, inTableRow = false) => {
    const tag = el.tagName.toUpperCase()
    if (SKIP.has(tag) || tag === 'NAV') return
    if (isMarkedHidden(el)) return
    const block = el.matches(BLOCK)
    const startsTableRow = tag === 'TR'
    const separate = startsTableRow || (block && !inTableRow)
    const pad = inTableRow && !startsTableRow && (block || tag === 'TD' || tag === 'TH')
    if (separate) flush()
    if (pad) line.add(' ')
    if (isGraphic(el) || tag === 'IMG' || el.querySelector(BLOCK) === null) {
      collect(el, line, pass)
    } else {
      const { struck } = line
      if (STRUCK.has(tag)) line.struck = el
      for (const node of el.childNodes) {
        if (node.nodeType === 3) line.add(node.textContent ?? '')
        else if (node.nodeType === 1) walk(node as Element, inTableRow || startsTableRow)
      }
      line.struck = struck
    }
    if (pad) line.add(' ')
    if (separate) flush()
  }
  walk(root)
  flush()
  return paragraphs.join('\n\n')
}

const TABLE_PARTS = /^(CAPTION|THEAD|TBODY|TFOOT|TR|TH|TD)$/i
const COLUMNS = /^(COLGROUP|COL)$/i

/** Replace a table, and its own rows and cells, with `div`s that keep their children. */
function unwrapTable(doc: Document, table: Element): void {
  const parts = [...table.querySelectorAll('*')].filter(
    (el) =>
      el.closest('table') === table && (TABLE_PARTS.test(el.tagName) || COLUMNS.test(el.tagName)),
  )
  for (const el of [table, ...parts]) {
    if (COLUMNS.test(el.tagName)) {
      el.remove()
      continue
    }
    const div = doc.createElement('div')
    div.append(...el.childNodes)
    el.replaceWith(div)
  }
}

/**
 * Turn each table that holds other tables into nested `div`s, one per row and cell, keeping
 * what the cells hold. Those tables are layout (a cladogram, a page grid), never data, and
 * Markdown converters can spin on deep nesting of them. Repeats until no table holds a table,
 * so a data table inside a layout grid is kept as a table.
 */
export function flattenLayoutTables(doc: Document): number {
  let unwrapped = 0
  for (;;) {
    const outermost = [...doc.querySelectorAll('table')].filter(
      (table) =>
        table.querySelector('table') !== null && table.parentElement?.closest('table') == null,
    )
    if (outermost.length === 0) return unwrapped
    for (const table of outermost) unwrapTable(doc, table)
    unwrapped += outermost.length
  }
}

/**
 * Replace each graphic that has an accessible name with a span holding that name, so the
 * value survives conversion to Markdown. Decorative graphics (`aria-hidden`) are left alone.
 */
export function inlineAccessibleNames(doc: Document): number {
  let replaced = 0
  const graphics = [...doc.querySelectorAll('svg, [role="img"]')].filter(
    (el) => el.tagName.toUpperCase() !== 'IMG',
  )
  for (const el of graphics) {
    if (!el.isConnected) continue
    if (el.closest('[aria-hidden="true"]')) continue
    const name = accessibleName(el)
    if (!name) continue
    // Each replacement changes the text beside the next graphic, so nothing read is kept. A text
    // longer than the name cannot be the name, so no more than that is read.
    const parent = el.parentElement
    const lower = name.toLowerCase()
    if (parent && textBesideGraphics(parent, new Pass(), lower.length) === lower) {
      el.remove()
      continue
    }
    const span = doc.createElement('span')
    span.textContent = name
    el.replaceWith(span)
    replaced++
  }
  return replaced
}
