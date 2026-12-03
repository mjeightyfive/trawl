import { chmod, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { jsonl, tempDir } from './helpers.ts'

const originalPath = process.env.PATH

describe('pdftotext', () => {
  beforeAll(async () => {
    const bin = await tempDir()
    const stub = join(bin, 'pdftotext')
    await writeFile(stub, '#!/bin/sh\necho "broken pdf" >&2\nexit 1\n')
    await chmod(stub, 0o755)
    process.env.PATH = `${bin}:${originalPath}`
  })

  afterAll(() => {
    process.env.PATH = originalPath
  })

  it('records why a PDF has no text when pdftotext fails', async () => {
    // Imported here so the module looks pdftotext up on the stubbed PATH.
    const { Output } = await import('../src/output.ts')
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    await out.writeFile(
      'files',
      {
        url: 'https://e.com/report.pdf',
        finalUrl: 'https://e.com/report.pdf',
        status: 200,
        headers: {},
        contentType: 'application/pdf',
        body: Buffer.from('%PDF-1.4\n'),
        cached: false,
        truncated: false,
        aborted: false,
      },
      { page: 'https://e.com/' },
    )
    const [row] = await jsonl<{ text?: string; textError?: string }>(join(dir, 'files.jsonl'))
    expect(row?.text).toBeUndefined()
    expect(row?.textError).toMatch(/Command failed/)
  })
})
