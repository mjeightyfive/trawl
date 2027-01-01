import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { jsonl, options, tempDir } from './helpers.ts'
import { type FixtureServer, startFixture } from './server.ts'

const originalPath = process.env.PATH
let server: FixtureServer

beforeAll(async () => {
  process.env.PATH = await tempDir()
  server = await startFixture()
})

afterAll(async () => {
  process.env.PATH = originalPath
  await server.close()
})

it('says why a PDF has no text when pdftotext is not installed', async () => {
  // Imported here so the module looks pdftotext up on the empty PATH.
  const { crawl } = await import('../src/crawl.ts')
  const lines: string[] = []
  // The start page links to one PDF, and the other start page is a PDF itself.
  const seeds = [`${server.url}/kinds.html`, `${server.url}/docs/report.pdf?own`]
  const opts = await options({ seeds, level: 1, log: (line) => lines.push(line) })
  await crawl(opts)
  const rows = await jsonl<{ url: string; text?: string; textError?: string }>(
    join(opts.outDir, 'files.jsonl'),
  )
  const pdfs = rows.filter((row) => row.url.includes('.pdf'))
  expect(pdfs).toHaveLength(2)
  for (const pdf of pdfs) expect(pdf.textError).toBe('pdftotext is not installed')
  expect(rows.filter((row) => row.textError)).toHaveLength(2)
  expect(lines.filter((line) => line.includes('pdftotext'))).toEqual([
    'note PDFs saved without their text: 2 (pdftotext is not installed)',
  ])
})
