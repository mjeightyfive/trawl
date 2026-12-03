import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { FetchedResponse } from '../src/fetch-http.ts'
import { Output } from '../src/output.ts'
import { jsonl, tempDir } from './helpers.ts'

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  const runReal = promisify(real.execFile) as (...args: unknown[]) => Promise<unknown>
  const execFile = Object.assign(
    (...args: unknown[]) => (real.execFile as (...args: unknown[]) => unknown)(...args),
    {
      [promisify.custom]: (file: string, ...rest: unknown[]) =>
        file === '/usr/bin/xattr'
          ? Promise.reject(new Error('xattr: Operation not permitted'))
          : runReal(file, ...rest),
    },
  )
  return { ...real, execFile }
})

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

describe.skipIf(process.platform !== 'darwin')('quarantine failures', () => {
  it('saves the download anyway and records quarantine: false in its row', async () => {
    const dir = await tempDir()
    const out = new Output(dir, 'e.com')
    await out.init()
    const page = { page: 'https://e.com/' }
    const file = await out.writeFile(
      'files',
      response('/setup.dmg', 'application/x-apple-diskimage', Buffer.from('disk image')),
      page,
    )
    const image = await out.writeImage(response('/logo.png', 'image/png', Buffer.from('png')), page)
    await out.finish({})
    expect(await readFile(join(dir, file), 'utf8')).toBe('disk image')
    expect(await readFile(join(dir, image), 'utf8')).toBe('png')
    const [fileRow] = await jsonl(join(dir, 'files.jsonl'))
    const [imageRow] = await jsonl(join(dir, 'images.jsonl'))
    expect(fileRow?.quarantine).toBe(false)
    expect(imageRow?.quarantine).toBe(false)
  })
})
