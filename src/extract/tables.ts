import type { Paywalled, TableRecord } from '../types.ts'
import { squash, visibleText } from './text.ts'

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

function span(cell: Element, name: string): number {
  const value = Number.parseInt(cell.getAttribute(name) ?? '1', 10)
  return Number.isFinite(value) && value > 0 ? Math.min(value, 100) : 1
}

/** Lay a table out as a grid, repeating values that span rows or columns. */
function grid(table: Element): { cells: string[][]; headerRows: number } {
  const rows = rowsOf(table)
  const cells: string[][] = []
  const carried = new Map<number, { text: string; left: number }>()
  let headerRows = 0
  let headerDone = false

  rows.forEach((row, r) => {
    const out: string[] = []
    let column = 0
    const take = () => {
      while (carried.has(column)) {
        const carry = carried.get(column)
        if (!carry) break
        out[column] = carry.text
        carry.left--
        if (carry.left === 0) carried.delete(column)
        column++
      }
    }
    for (const cell of cellsOf(row)) {
      take()
      const text = visibleText(cell)
      const colspan = span(cell, 'colspan')
      const rowspan = span(cell, 'rowspan')
      for (let i = 0; i < colspan; i++) {
        out[column] = text
        if (rowspan > 1) carried.set(column, { text, left: rowspan - 1 })
        column++
      }
    }
    take()
    // A short row still holds the cells spanned down into it from above.
    for (const col of [...carried.keys()].sort((a, b) => a - b)) {
      const carry = carried.get(col)
      if (!carry || col < column) continue
      out[col] = carry.text
      carry.left--
      if (carry.left === 0) carried.delete(col)
    }
    cells.push(Array.from(out, (value) => value ?? ''))

    const inHead = row.parentElement?.tagName.toUpperCase() === 'THEAD'
    const allHeaders = cellsOf(row).length > 0 && cellsOf(row).every((c) => /^TH$/i.test(c.tagName))
    if (!headerDone && (inHead || (r === headerRows && allHeaders))) headerRows = r + 1
    else headerDone = true
  })
  return { cells, headerRows }
}

const UI_BUTTON_LABEL =
  /^(?:sort\b|hide entries$|show entries$|show notes$|hide notes$|copy link$|help$)/i
const PAYWALL_TEXT =
  /(?:\bExamine\+|\bExamine Clinician Edition\b).*\b(?:members?|sign in|log in|try free)\b/i
const LOCKED_BUTTON = /^view (?:grade|effect) details$/i

function buttonLabel(button: Element): string {
  return squash(button.getAttribute('aria-label') ?? '') || squash(button.textContent ?? '')
}

/** Header rows to leave alone: `<thead>`, else only the leading all-`th` rows. */
function headerRowsOf(table: Element): Set<Element> {
  const rows = rowsOf(table)
  const thead = rows.filter((row) => row.parentElement?.tagName.toUpperCase() === 'THEAD')
  if (thead.length > 0) return new Set(thead)
  const headers = new Set<Element>()
  for (const row of rows) {
    const cells = cellsOf(row)
    if (cells.length === 0 || !cells.every((cell) => /^TH$/i.test(cell.tagName))) break
    headers.add(row)
  }
  return headers
}

/**
 * Cleans UI chrome buttons in headings and tables. In Examine's graded-outcome table schema,
 * carries group-header categories into child rows and removes membership-locked rows and
 * notices while returning notes about what was not extracted, and the locked labels.
 * Idempotent on one document.
 */
export function prepareDocumentTables(doc: Document): { notes: string[]; paywalled: Paywalled[] } {
  const notes: string[] = []
  const paywalled: Paywalled[] = []
  for (const button of doc.querySelectorAll(
    'h1 button, h2 button, h3 button, h4 button, h5 button, h6 button, th button, td button',
  )) {
    const label = buttonLabel(button)
    if (UI_BUTTON_LABEL.test(label)) button.remove()
  }

  const tables = [...doc.querySelectorAll('table')].filter(
    (table) =>
      table.querySelector('table') === null &&
      !table.closest('[aria-hidden="true"], nav, [role="navigation"]'),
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
      if (PAYWALL_TEXT.test(rowText)) {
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
  for (const el of [...doc.querySelectorAll('p, div.alert')]) {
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
    (table) =>
      table.querySelector('table') === null &&
      !table.closest('[aria-hidden="true"], nav, [role="navigation"]'),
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
    const width = Math.max(...cells.map((row) => row.length))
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
