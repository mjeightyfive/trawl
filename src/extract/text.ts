const SKIP = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'HEAD'])
const GRAPHIC = new Set(['svg', 'SVG'])

export function squash(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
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
  return squash(collect(el))
}

/** Whether `el`'s parent already has `name` as its own visible text beside the graphic. */
function graphicNameRedundant(el: Element, name: string): boolean {
  const parent = el.parentElement
  if (!parent) return false
  let siblingText = ''
  for (const node of parent.childNodes) {
    if (node === el) continue
    if (node.nodeType === 3) siblingText += node.textContent ?? ''
    else if (node.nodeType === 1 && !isGraphic(node as Element)) {
      siblingText += collect(node as Element)
    }
  }
  return squash(siblingText).toLowerCase() === name.toLowerCase()
}

function collect(el: Element): string {
  if (SKIP.has(el.tagName.toUpperCase())) return ''
  if (el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('hidden')) return ''
  if (isGraphic(el)) {
    const name = accessibleName(el)
    return name && !graphicNameRedundant(el, name) ? ` ${name} ` : ''
  }
  if (el.tagName.toUpperCase() === 'IMG') return ` ${el.getAttribute('alt') ?? ''} `
  let text = ''
  for (const node of el.childNodes) {
    if (node.nodeType === 3) text += node.textContent ?? ''
    else if (node.nodeType === 1) text += collect(node as Element)
  }
  if (squash(text) === '') {
    const label = el.getAttribute('aria-label')
    if (label) return ` ${label} `
  }
  const display = /^(P|DIV|LI|TR|BR|H[1-6]|SECTION|ARTICLE|HEADER|FOOTER|TD|TH|DT|DD)$/i
  return display.test(el.tagName) ? ` ${text} ` : text
}

/** Elements that start a new paragraph in `blockText`. */
const BLOCK =
  'address, article, aside, blockquote, dd, details, dialog, div, dl, dt, fieldset, figcaption, figure, footer, form, h1, h2, h3, h4, h5, h6, header, hgroup, hr, li, main, nav, ol, p, pre, section, summary, table, tr, ul'

/**
 * Plain text, one paragraph per block-level element, wherever the text sits: a `div` starts a
 * paragraph as a `p` does. Navigation, scripts and hidden elements are left out; a table row is
 * one paragraph, its cells separated by spaces.
 */
export function blockText(root: Element): string {
  const paragraphs: string[] = []
  let line = ''
  const flush = () => {
    const text = squash(line)
    if (text) paragraphs.push(text)
    line = ''
  }
  const walk = (el: Element, inTableRow = false) => {
    const tag = el.tagName.toUpperCase()
    if (SKIP.has(tag) || tag === 'NAV') return
    if (el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('hidden')) return
    const block = el.matches(BLOCK)
    const startsTableRow = tag === 'TR'
    const separate = startsTableRow || (block && !inTableRow)
    const pad = inTableRow && !startsTableRow && (block || tag === 'TD' || tag === 'TH')
    if (separate) flush()
    if (pad) line += ' '
    if (isGraphic(el) || tag === 'IMG' || el.querySelector(BLOCK) === null) {
      line += collect(el)
    } else {
      for (const node of el.childNodes) {
        if (node.nodeType === 3) line += node.textContent ?? ''
        else if (node.nodeType === 1) walk(node as Element, inTableRow || startsTableRow)
      }
    }
    if (pad) line += ' '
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
    if (graphicNameRedundant(el, name)) {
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
