import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { FetchedResponse } from '../src/fetch-http.ts'
import { Output } from '../src/output.ts'
import { available, hasBinary, jsonl, quarantineOf, tempDir } from './helpers.ts'
import { tinyPdf } from './server.ts'

const pdftotext = available('pdftotext', hasBinary('pdftotext'))
const FLAG = /^0081;[0-9a-f]+;trawl;$/
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

const response = (path: string, contentType: string, body: Buffer): FetchedResponse => ({
  url: `https://e.com${path}`,
  finalUrl: `https://e.com${path}`,
  status: 200,
  headers: {},
  contentType,
  body,
  cached: false,
  truncated: false,
  aborted: false,
})

describe.skipIf(process.platform !== 'darwin')('quarantine on macOS', () => {
  it('flags a downloaded file and adds nothing to its row', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    const body = Buffer.from('not really a disk image')
    const file = await out.writeFile(
      'files',
      response('/setup.dmg', 'application/x-apple-diskimage', body),
      { page: 'https://e.com/' },
    )
    await out.finish({})
    expect(file).toBe('files/setup.dmg')
    expect(quarantineOf(join(dir, file))).toMatch(FLAG)
    const [row] = await jsonl(join(dir, 'files.jsonl'))
    expect(row).not.toHaveProperty('quarantine')
  })

  it('flags a downloaded image', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    const file = await out.writeImage(response('/logo.png', 'image/png', PNG), {
      page: 'https://e.com/',
    })
    await out.finish({})
    expect(quarantineOf(join(dir, file))).toMatch(FLAG)
    const [row] = await jsonl(join(dir, 'images.jsonl'))
    expect(row).not.toHaveProperty('quarantine')
  })

  it('leaves an image trawl made itself unflagged', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    const file = await out.writeImage(
      response('/#canvas-1', 'image/png', PNG),
      { page: 'https://e.com/' },
      { downloaded: false },
    )
    await out.finish({})
    expect(quarantineOf(join(dir, file))).toBeNull()
  })

  it.skipIf(!pdftotext)('flags a PDF but not the text pdftotext derives from it', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    await out.writeFile('files', response('/report.pdf', 'application/pdf', tinyPdf('Report')), {
      page: 'https://e.com/',
    })
    await out.finish({})
    expect(await readdir(join(dir, 'files'))).toEqual(['report.pdf', 'report.txt'])
    expect(quarantineOf(join(dir, 'files', 'report.pdf'))).toMatch(FLAG)
    expect(quarantineOf(join(dir, 'files', 'report.txt'))).toBeNull()
  })
})
