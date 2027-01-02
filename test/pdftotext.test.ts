import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { Output, pdfFailure } from '../src/output.ts'
import { available, hasBinary, jsonl, tempDir } from './helpers.ts'

const pdftotext = available('pdftotext', hasBinary('pdftotext'))

/** The row of `files.jsonl` for a saved PDF. */
async function rowFor(body: string) {
  // A space in the folder, because a path is cut out of what the tool says.
  const dir = join(await tempDir(), 'my files')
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
      body: Buffer.from(body),
      cached: false,
      truncated: false,
      aborted: false,
    },
    { page: 'https://e.com/' },
  )
  const [row] = await jsonl<{ text?: string; textError?: string }>(join(dir, 'files.jsonl'))
  return row
}

const key = '00'.repeat(32)
/** Its keys fit no password, so the empty one that pdftotext tries is wrong too. */
const locked = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj
3 0 obj<</Filter/Standard/V 1/R 2/P -4/O<${key}>/U<${key}>>>endobj
trailer<</Root 1 0 R/Encrypt 3 0 R/ID[<00><00>]/Size 4>>
%%EOF
`

describe('why a PDF has no text', () => {
  it.skipIf(!pdftotext)('is the reason that pdftotext gives', async () => {
    const broken = await rowFor('%PDF-1.4\n')
    expect(broken?.text).toBeUndefined()
    expect(broken?.textError).toBe("Syntax Error: Couldn't find trailer dictionary")
    expect((await rowFor(locked))?.textError).toMatch(/^Command Line Error: Incorrect password$/)
  })

  const limits = { timeout: 60_000, maxBuffer: 64 * 1024 ** 2 }
  const path = '/Users/ann/my files/report.pdf'
  /** The reason for a program that stands in for pdftotext. */
  const reasonOf = (script: string, options = limits) =>
    promisify(execFile)('/bin/sh', ['-c', script], { ...options, killSignal: 'SIGKILL' }).then(
      () => 'it worked',
      (error: unknown) => pdfFailure(error, path, options),
    )

  it('names the limit that the PDF passed', async () => {
    expect(await reasonOf('exec sleep 20', { ...limits, timeout: 100 })).toBe(
      'pdftotext took longer than 0.1 s',
    )
    for (const script of ['echo too much text', 'echo too many warnings >&2']) {
      expect(await reasonOf(script, { ...limits, maxBuffer: 8 })).toMatch(
        /^pdftotext gave more than \S+ MB of output$/,
      )
    }
  })

  it('says so when pdftotext cannot be started, or its text cannot be saved', async () => {
    const reasonFor = (work: Promise<unknown>) =>
      work.then(
        () => 'it worked',
        (error: unknown) => pdfFailure(error, path, limits),
      )
    const dir = await tempDir()
    const start = (program: string) => reasonFor(promisify(execFile)(program))
    expect(await start(join(dir, 'missing'))).toBe('pdftotext could not be started (ENOENT)')
    expect(await start(dir)).toBe('pdftotext could not be started (EACCES)')
    expect(await reasonFor(writeFile(join(dir, 'no folder', 'report.txt'), ''))).toBe(
      "ENOENT: no such file or directory, open 'report.txt'",
    )
  })

  it('is one short line without a path of this machine', async () => {
    const said = `Syntax Warning: odd\nI/O Error: Couldn't open '${path}' with /opt/fonts/a.conf`
    expect(await reasonOf(`cat >&2 <<'X'\n${said}\nX\nexit 1`)).toBe(
      "I/O Error: Couldn't open 'report.pdf' with a.conf",
    )
    expect(await reasonOf('exit 3')).toBe('pdftotext failed without a reason (exit code 3)')
  })

  /** The reason when the tool wrote only this. */
  const reasonFrom = (stderr: string) => pdfFailure({ code: 1, stderr }, path, limits)

  it.each([
    ['I/O Error: file:/Users/ann/x/y.conf', 'I/O Error: file:y.conf'],
    ['Error: conf=/Users/ann/x/y.conf', 'Error: conf=y.conf'],
    ['Error [/Users/ann/x/y.conf]', 'Error [y.conf]'],
    ['Error <file:///Users/ann/x/y.conf>', 'Error <file:y.conf>'],
    ["Error in '/Volumes/My Disk/Ann B/secret dir/a.conf'", "Error in 'a.conf'"],
    ["Error in /Users/ann/Ann's files/a.conf", 'Error in a.conf'],
    ['Error: /Users/ann/x/a.conf: no /Users/ann/y/b.conf', 'Error: b.conf'],
  ])('keeps no path of %s', (said, reason) => {
    expect(reasonFrom(said)).toBe(reason)
  })

  it('is cut at 200 characters, and never in the middle of one', () => {
    expect(reasonFrom(`Error ${'x'.repeat(300)}`)).toBe(`Error ${'x'.repeat(194)}`)
    expect(reasonFrom(`Error ${'x'.repeat(192)}😀 more`)).toBe(`Error ${'x'.repeat(192)}😀`)
    expect(reasonFrom(`Error ${'x'.repeat(193)}😀 more`)).toBe(`Error ${'x'.repeat(193)}`)
  })
})
