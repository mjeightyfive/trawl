import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { closeExtraction, extractDocument } from './extract/document.ts'
import { decodeHtml } from './fetch-http.ts'
import { Output } from './output.ts'
import { blankRecord, type RecordSource, toPageRecord } from './record.ts'
import { normalizeUrl } from './url.ts'

/**
 * The address a saved page came from. Browsers, SingleFile and monolith each leave it in a
 * comment; failing that, the page's canonical link or `og:url`.
 */
export function savedFromUrl(html: string): string | null {
  const head = html.slice(0, 20_000)
  const patterns = [
    /<!--\s*saved from url=\(\d+\)(\S+?)\s*-->/i,
    /<!--[\s\S]{0,400}?\burl:\s*(https?:\/\/\S+)/i,
    /<!--[\s\S]{0,200}?saved from (https?:\/\/\S+?)(?:\s|-->)/i,
    /<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)["']/i,
    /<link[^>]+href=["']([^"']+)["'][^>]*rel=["']canonical["']/i,
    /<meta[^>]+property=["']og:url["'][^>]*content=["']([^"']+)["']/i,
  ]
  for (const pattern of patterns) {
    const found = pattern.exec(head)?.[1]
    const url = found ? normalizeUrl(found) : null
    if (url) return url
  }
  return null
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Where a saved file's record says its page came from. */
function fromFile(url: string, status: number): RecordSource {
  return { url, finalUrl: url, depth: 0, parent: null, status, via: 'file', cached: false }
}

export async function extractFiles(options: {
  files: string[]
  outDir: string
  url: string | null
  log: (line: string) => void
}): Promise<{ pages: number; failed: number; tableRows: number }> {
  // Read every file first, since the first web address among them names the primary host. The
  // bytes are decoded as a crawl decodes a response without a charset header: by
  // `<meta charset>`, else UTF-8. A file that cannot be read is kept, to fail on its own below.
  const files: { path: string; html: string | null; error: string | null }[] = []
  for (const path of options.files) {
    try {
      files.push({ path, html: decodeHtml(await readFile(path), ''), error: null })
    } catch (error) {
      files.push({ path, html: null, error: message(error) })
    }
  }
  const urls = files.map(
    (file) =>
      (files.length === 1 ? options.url : null) ??
      (file.html === null ? null : savedFromUrl(file.html)) ??
      pathToFileURL(resolve(file.path)).href,
  )
  const firstHttp = urls.find((url) => url.startsWith('http'))
  const output = new Output(options.outDir, firstHttp ? new URL(firstHttp).host : null)
  await output.init()

  let pages = 0
  let tableRows = 0
  const failures: { path: string; error: string }[] = []
  try {
    for (const [i, file] of files.entries()) {
      const url = urls[i] as string
      // A file that cannot be read or extracted gets an error record; the rest still run.
      try {
        if (file.html === null) throw new Error(file.error ?? 'unreadable')
        const extracted = await extractDocument(file.html, url)
        const tables = output.addTables(url, extracted.tables)
        tableRows += extracted.tables.reduce((sum, table) => sum + table.rows.length, 0)
        const record = toPageRecord(fromFile(url, 200), extracted, tables)
        // The saved file owns its Markdown path, so two copies of one page keep both.
        await output.writePage(record, file.path)
        pages++
        options.log(`file ${file.path} → ${record.file}`)
      } catch (error) {
        const text = message(error)
        failures.push({ path: file.path, error: text })
        options.log(`fail ${file.path}: ${text}`)
        await output.writePage(blankRecord(fromFile(url, 0), text))
      }
    }
    await output.finish({
      tool: 'trawl',
      command: 'extract',
      files: files.map((file, i) => ({ path: file.path, url: urls[i] })),
      counts: { pages, failed: failures.length, tableRows },
      failures,
    })
  } finally {
    await closeExtraction()
  }
  return { pages, failed: failures.length, tableRows }
}
