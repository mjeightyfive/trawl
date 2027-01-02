import type { Paywalled, TableRecord } from '../types.ts'
import { squash, textBeside, textOutsideTables, visibleText } from './text.ts'

/** Headings above each element, outermost first, computed in one pass over the document. */
export function headingPaths(doc: Document, selector: string): Map<Element, string[]> {
  const paths = new Map<Element, string[]>()
  const stack: { level: number; text: string }[] = []
  for (const el of doc.querySelectorAll(`h1, h2, h3, h4, h5, h6, ${selector}`)) {
    const match = /^H([1-6])$/i.exec(el.tagName)
    if (match) {
      const level = Number(match[1])
      while (stack.length > 0 && (stack.at(-1)?.level ?? 0) >= level) stack.pop()
      const text = visibleText(el)
      if (text) stack.push({ level, text })
      continue
    }
    paths.set(
      el,
      stack.map((entry) => entry.text),
    )
  }
  return paths
}

function rowsOf(table: Element): Element[] {
  return [...table.querySelectorAll('tr')].filter((row) => row.closest('table') === table)
}

function cellsOf(row: Element): Element[] {
  return [...row.children].filter((cell) => /^(TD|TH)$/i.test(cell.tagName))
}

const MAX_COLSPAN = 100

function columnSpan(cell: Element): number {
  const value = Number.parseInt(cell.getAttribute('colspan') ?? '1', 10)
  return value > 0 ? Math.min(value, MAX_COLSPAN) : 1
}

/** Rows a cell reaches down. HTML reads 0 as "to the end of this part of the table". */
function rowSpan(cell: Element): number {
  const value = Number.parseInt(cell.getAttribute('rowspan') ?? '1', 10)
  if (value === 0) return Number.POSITIVE_INFINITY
  return value > 0 ? value : 1
}

/** Neighbouring columns of one row that show the same cell, up to but not including `end`. */
interface Run {
  start: number
  end: number
  text: string
}

/** A run that a rowspan repeats in the next `left` rows. */
interface Carried extends Run {
  left: number
}

/**
 * Lay a table out as a grid, repeating values that span rows or columns. Wide cells are kept as
 * runs until the end, because most of the columns they cover are dropped there.
 */
function grid(table: Element): { cells: string[][]; headerRows: number } {
  const rows = rowsOf(table)
  const laid: Run[][] = []
  const started = new Set<number>()
  /** In column order, and no two overlap. */
  let carried: Carried[] = []
  let part: Element | null = null

  for (const row of rows) {
    // A rowspan ends with its thead, tbody or tfoot.
    if (row.parentElement !== part) carried = []
    part = row.parentElement
    const out: Run[] = []
    const below: Carried[] = []
    let column = 0
    let at = 0
    /** Shows the next carried run in this row. */
    const show = (carry: Carried) => {
      out.push(carry)
      if (carry.left > 1) below.push({ ...carry, left: carry.left - 1 })
      column = carry.end
      at++
    }
    const take = () => {
      for (let carry = carried[at]; carry?.start === column; carry = carried[at]) show(carry)
    }
    for (const cell of cellsOf(row)) {
      take()
      const text = visibleText(cell)
      const rowspan = rowSpan(cell)
      const start = column
      const end = start + columnSpan(cell)
      started.add(start)
      out.push({ start, end, text })
      if (rowspan > 1) below.push({ start, end, text, left: rowspan - 1 })
      // A wide cell can cover columns carried from above. One that ends in this row only hides
      // them, and they go on below it.
      for (let carry = carried[at]; carry && carry.start < end; carry = carried[at]) {
        if (rowspan === 1) below.push({ ...carry, end: Math.min(carry.end, end) })
        if (carry.end > end) {
          carried[at] = { ...carry, start: end }
          break
        }
        at++
      }
      column = end
    }
    // A short row still holds the cells spanned down into it from above.
    for (let carry = carried[at]; carry; carry = carried[at]) show(carry)
    laid.push(out)
    carried = below
  }

  // A column in which no cell starts only repeats its neighbour, as `colspan="100%"` does.
  const columns = [...started].sort((a, b) => a - b)
  const cells = laid.map((runs) => {
    const values: string[] = []
    for (const { start, end, text } of runs) {
      for (let column = columns[values.length]; column !== undefined && column < end; ) {
        values.push(column < start ? '' : text)
        column = columns[values.length]
      }
    }
    return values
  })
  const headers = headerRowsOf(table)
  const firstBodyRow = rows.findIndex((row) => !headers.has(row))
  return { cells, headerRows: firstBodyRow === -1 ? rows.length : firstBodyRow }
}

const UI_BUTTON_LABEL = /^(?:hide entries|show entries|show notes|hide notes|copy link|help)$/i
const SORT_BUTTON_LABEL = /^sort\b/i
/** The site whose membership notices `PAYWALL_TEXT` describes. */
const EXAMINE_HOST = /(?:^|\.)examine\.[a-z]+$/i
const PAYWALL_TEXT =
  /(?:\bExamine\+|\bExamine Clinician Edition\b).*\b(?:members?|sign in|log in|try free)\b/i
const LOCKED_BUTTON = /^view (?:grade|effect) details$/i

function buttonLabel(button: Element): string {
  return squash(button.getAttribute('aria-label') ?? '') || squash(button.textContent ?? '')
}

const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text)
/** A unit in brackets is no name. */
const withoutBrackets = (text: string) => text.replace(/\([^)]*\)|\[[^\]]*\]/g, '')

/**
 * Put the name that each sort button of a cell holds in its place, or nothing when the cell names
 * its column beside the button. A unit in brackets or a footnote there is no name. The cell is
 * read once, because a layout cell can be large and hold many buttons.
 */
function removeSortButtons(cell: Element, buttons: Element[]): void {
  const { text, seen } = textBeside(cell, new Set(buttons))
  const beside = withoutBrackets(text).toLowerCase()
  const besideHasWords = hasWords(beside)
  const texts = buttons.map(visibleText)
  // What each button adds to the cell: its own text, and later what was put in its place.
  const said = buttons.map((button, i) =>
    seen.has(button) ? withoutBrackets(texts[i] ?? '').toLowerCase() : '',
  )
  let sayWords = said.filter(hasWords).length

  for (const [i, button] of buttons.entries()) {
    const text = texts[i] ?? ''
    const name = (hasWords(text) ? text : buttonLabel(button)).replace(/^sort by\s+/i, '')
    if (hasWords(said[i] ?? '')) sayWords--
    said[i] = ''
    if (/^(?:sort)?\s*(?:asc|desc|ascending|descending)?$/i.test(name)) {
      button.remove()
      continue
    }
    // Words shown on the button are read beside a unit such as "kg"; a label for scripts is not.
    const shown = /\p{L}/u.test(text) && !SORT_BUTTON_LABEL.test(text)
    const lower = name.toLowerCase()
    const named = shown
      ? beside.includes(lower) || said.some((other) => other.includes(lower))
      : besideHasWords || sayWords > 0
    if (named) {
      button.remove()
      continue
    }
    button.replaceWith(` ${name} `)
    if (!seen.has(button)) continue
    said[i] = withoutBrackets(lower)
    if (hasWords(said[i] ?? '')) sayWords++
  }
}

/**
 * The rows that name the columns: those of `<thead>`, and the leading all-`th` rows below it or
 * without one. After a row of names, one cell across all of them is the title of a group and
 * names no column.
 */
function headerRowsOf(table: Element): Set<Element> {
  const rows = rowsOf(table)
  const inHead = (row: Element) => row.parentElement?.tagName.toUpperCase() === 'THEAD'
  const headers = new Set(rows.filter(inHead))
  let named = 0
  for (const row of rows) {
    const cells = cellsOf(row)
    const width = cells.reduce((sum, cell) => sum + columnSpan(cell), 0)
    if (!inHead(row)) {
      if (cells.length === 0 || !cells.every((cell) => /^TH$/i.test(cell.tagName))) break
      if (cells.length === 1 && named > 1 && width >= named) break
    }
    if (named === 0 && cells.length > 1) named = width
    headers.add(row)
  }
  return headers
}

/** Hidden tables and those of a menu are not read. */
const UNREAD = '[aria-hidden="true"], nav, [role="navigation"]'
const MAX_NOTED_NAMES = 200

/**
 * A note for each table with column names that is left out because it holds another table. Those
 * inside it get none of their own. Only its first row is read, since tables can nest deeply.
 */
function notesOnHolders(doc: Document): string[] {
  const notes: string[] = []
  const settled = new Set<Element>()
  for (const table of doc.querySelectorAll('table')) {
    const outer = table.parentElement?.closest('table')
    if (outer && settled.has(outer)) {
      settled.add(table)
      continue
    }
    if (table.querySelector('table') === null) continue
    const row = table.querySelector('tr')
    const cells = row ? cellsOf(row) : []
    if (cells.length < 2 || !cells.every((cell) => /^TH$/i.test(cell.tagName))) continue
    const names = cells.map(textOutsideTables).filter(Boolean).join(', ')
    if (names === '') continue
    settled.add(table)
    if (table.closest(UNREAD)) continue
    const columns =
      names.length > MAX_NOTED_NAMES ? `${names.slice(0, MAX_NOTED_NAMES).trimEnd()}…` : names
    notes.push(`A table with the columns "${columns}" holds another table; it is not in the CSVs.`)
  }
  return notes
}

/**
 * Cleans UI chrome buttons in headings and tables. In Examine's graded-outcome table schema,
 * carries group-header categories into child rows and removes membership-locked rows and
 * notices while returning notes about what was not extracted, and the locked labels.
 * Idempotent on one document.
 */
export function prepareDocumentTables(doc: Document): { notes: string[]; paywalled: Paywalled[] } {
  const paywalled: Paywalled[] = []
  const sortButtons = new Map<Element, Element[]>()
  for (const button of doc.querySelectorAll(
    'h1 button, h2 button, h3 button, h4 button, h5 button, h6 button, th button, td button',
  )) {
    const label = buttonLabel(button)
    if (UI_BUTTON_LABEL.test(label)) button.remove()
    else if (SORT_BUTTON_LABEL.test(label)) {
      const cell = button.closest('th, td')
      if (!cell) button.remove()
      else if (sortButtons.has(cell)) sortButtons.get(cell)?.push(button)
      else sortButtons.set(cell, [button])
    }
  }
  // Last, so that a Help button beside one is not taken for the column's name.
  for (const [cell, buttons] of sortButtons) removeSortButtons(cell, buttons)

  const notes = notesOnHolders(doc)
  const onExamine = EXAMINE_HOST.test(URL.parse(doc.URL)?.hostname ?? '')
  const tables = [...doc.querySelectorAll('table')].filter(
    (table) => table.querySelector('table') === null && !table.closest(UNREAD),
  )
  const headings = headingPaths(doc, 'table')

  for (const table of tables) {
    const section = headings.get(table)?.at(-1) ?? 'table'
    const rows = rowsOf(table)
    const headerRows = headerRowsOf(table)
    const groupedOutcomes = [...headerRows].some((row) => {
      const header = cellsOf(row).map((cell) => visibleText(cell))
      return (
        /^health condition\/goal$/i.test(header[0] ?? '') &&
        /^health outcome$/i.test(header[1] ?? '') &&
        /^grade$/i.test(header[2] ?? '')
      )
    })
    let sawPaywallBanner = false
    let bannerText = ''
    const lockedRows: string[] = []
    let categoryHtml = ''
    let categoryText = ''
    let groupRow: Element | null = null

    for (const row of rows) {
      const cells = cellsOf(row)
      if (cells.length === 0) continue
      if (headerRows.has(row)) continue

      const rowText = visibleText(row)
      if (onExamine && PAYWALL_TEXT.test(rowText)) {
        sawPaywallBanner = true
        bannerText ||= rowText
        row.remove()
        continue
      }

      const texts = cells.map((cell) => visibleText(cell))
      const hasLockedButton =
        groupedOutcomes &&
        [...row.querySelectorAll('button')].some((button) =>
          LOCKED_BUTTON.test(buttonLabel(button)),
        )

      // A group-header row: category in col 0, outcome count in col 1, empty value columns.
      if (
        groupedOutcomes &&
        cells.length >= 4 &&
        texts[0] !== '' &&
        /^\d+\s+outcomes?$/i.test(texts[1] ?? '') &&
        texts.slice(2, -1).every((text) => text === '')
      ) {
        groupRow?.remove()
        categoryHtml = cells[0]?.innerHTML ?? ''
        categoryText = texts[0] ?? ''
        groupRow = row
        continue
      }

      if (texts[0] === '' && categoryHtml && cells[0]) {
        cells[0].innerHTML = categoryHtml
        texts[0] = categoryText
      }

      const isStubAfterPaywall =
        sawPaywallBanner &&
        /^TH$/i.test(cells[0]?.tagName ?? '') &&
        texts[0] !== '' &&
        texts.slice(1).every((text) => text === '')
      if (hasLockedButton || isStubAfterPaywall) {
        const label =
          texts[1] && texts[0] && texts[0] !== texts[1]
            ? `${texts[0]} > ${texts[1]}`
            : texts[1] || texts[0] || ''
        if (label) {
          lockedRows.push(label)
          paywalled.push({ section, label })
        }
        row.remove()
        continue
      }

      if (groupRow) {
        groupRow.remove()
        groupRow = null
      }
    }
    groupRow?.remove()

    if (lockedRows.length > 0) {
      const sample = lockedRows.slice(0, 5).join(', ')
      const more = lockedRows.length > 5 ? `, + ${lockedRows.length - 5} more` : ''
      const noun = lockedRows.length === 1 ? 'row' : 'rows'
      notes.push(
        `Paywalled in "${section}": ${lockedRows.length} locked ${noun} not extracted (${sample}${more}).`,
      )
    } else if (sawPaywallBanner) {
      notes.push(`Paywalled in "${section}": additional rows locked (${bannerText}).`)
    }
  }

  let paywallNotices = 0
  for (const el of onExamine ? [...doc.querySelectorAll('p, div.alert')] : []) {
    if (!el.isConnected || el.closest('table')) continue
    const text = visibleText(el)
    if (PAYWALL_TEXT.test(text)) {
      el.remove()
      paywallNotices++
    }
  }
  if (paywallNotices > 0) {
    const noun = paywallNotices === 1 ? 'notice' : 'notices'
    notes.push(`Paywalled: ${paywallNotices} locked ${noun} not extracted.`)
  }
  return { notes, paywalled }
}

/**
 * Every data table on the page as a header and rows. Layout tables (ones holding other
 * tables) and tables with fewer than two rows are skipped.
 */
export function extractTables(doc: Document): TableRecord[] {
  prepareDocumentTables(doc)
  const tables = [...doc.querySelectorAll('table')].filter(
    (table) => table.querySelector('table') === null && !table.closest(UNREAD),
  )
  const headings = headingPaths(doc, 'table')
  const records: TableRecord[] = []
  for (const table of tables) {
    const laid = grid(table)
    let { cells, headerRows } = laid
    // A first row that is one cell across the whole table is a title, not column names.
    const first = rowsOf(table)[0]
    let title = ''
    if (
      first &&
      cellsOf(first).length === 1 &&
      (cells[0]?.length ?? 0) > 1 &&
      cells.length > 1 &&
      new Set(cells[0]).size === 1
    ) {
      title = cells[0]?.[0] ?? ''
      cells = cells.slice(1)
      headerRows = Math.max(0, headerRows - 1)
    }
    if (cells.length < 2) continue
    const width = cells.reduce((widest, row) => Math.max(widest, row.length), 0)
    const pad = (row: string[]) => [...row, ...Array(width - row.length).fill('')]
    let header: string[]
    let body: string[][]
    if (headerRows > 0) {
      const stacked = cells.slice(0, headerRows).map(pad)
      header = Array.from({ length: width }, (_, i) => {
        const parts: string[] = []
        for (const row of stacked) {
          const text = row[i] ?? ''
          if (text && text !== parts.at(-1)) parts.push(text)
        }
        return parts.join(' ') || `column ${i + 1}`
      })
      body = cells.slice(headerRows).map(pad)
    } else {
      header = Array.from({ length: width }, (_, i) => `column ${i + 1}`)
      body = cells.map(pad)
    }
    body = body.filter((row) => row.some((value) => value !== ''))
    if (body.length === 0) continue
    const caption = table.querySelector('caption')
    records.push({
      index: records.length,
      caption: caption
        ? visibleText(caption)
        : squash(table.getAttribute('aria-label') ?? '') || title,
      headings: headings.get(table) ?? [],
      header,
      rows: body,
    })
  }
  return records
}
