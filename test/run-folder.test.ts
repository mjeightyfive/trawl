import { type ChildProcess, spawn } from 'node:child_process'
import type * as FsPromises from 'node:fs/promises'
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { crawl } from '../src/crawl.ts'
import { extractFiles } from '../src/extract-files.ts'
import { Output } from '../src/output.ts'
import type { PageRecord } from '../src/types.ts'
import { jsonl, options, tempDir } from './helpers.ts'
import { serve } from './server.ts'

// Appends work as usual unless a test asks for one that stops half way, as on a full disk.
const disk = vi.hoisted(() => ({ cutNextAppend: false, cutRepeatedly: false }))
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof FsPromises>()
  const appendFile = async (path: string, data: string) => {
    if (!disk.cutNextAppend) return real.appendFile(path, data)
    disk.cutNextAppend = disk.cutRepeatedly
    await real.appendFile(path, data.slice(0, data.length / 2))
    throw new Error('ENOSPC: no space left on device, write')
  }
  return { ...real, appendFile }
})

let site: Awaited<ReturnType<typeof serve>>
afterEach(async () => {
  await site?.close()
})

const TABLE =
  '<table><tr><th>Name</th><th>Value</th></tr><tr><td>a</td><td>1</td></tr><tr><td>b</td><td>2</td></tr></table>'

const html = (title: string, body = '') =>
  `<!doctype html><html lang="en"><head><title>${title}</title></head><body><main><h1>${title}</h1><p>This is the text of ${title}, long enough to be kept as the main text of the page.</p>${body}</main></body></html>`

const page = (res: ServerResponse, title: string, body = '') => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(html(title, body))
}

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')

/** Starts the command in `cwd` with a cache and a profiles folder of its own. */
async function start(args: string[], cwd: string) {
  const env = {
    ...process.env,
    TRAWL_CACHE_DIR: await tempDir(),
    TRAWL_PROFILES_DIR: await tempDir(),
  }
  const child: ChildProcess = spawn(process.execPath, [CLI, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    // A command that never ends must not outlive its test.
    timeout: 15_000,
    killSignal: 'SIGKILL',
  })
  let text = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', (chunk) => {
      text += chunk
    })
  }
  const exited = new Promise<{ code: number | null; text: string }>((resolve) =>
    child.on('close', (code) => resolve({ code, text })),
  )
  return { child, exited }
}
const trawl = async (args: string[], cwd: string) => (await start(args, cwd)).exited

const readRun = async (dir: string) => JSON.parse(await readFile(join(dir, 'run.json'), 'utf8'))

describe('one folder holds one run', () => {
  it('refuses a folder that holds a run, before any request, and leaves that run whole', async () => {
    site = await serve((req, res) => page(res, String(req.url)))
    const cwd = await realpath(await tempDir())
    const first = await trawl([`${site.url}/one`, '--http', '-o', 'out'], cwd)
    expect(first.code).toBe(0)
    const before = site.requests.length

    await writeFile(join(cwd, 'saved.html'), html('Saved'))
    for (const args of [
      [`${site.url}/two`, '--http', '-o', 'out'],
      ['extract', 'saved.html', '-o', 'out'],
    ]) {
      const { code, text } = await trawl(args, cwd)
      expect(text).toBe(
        `${join(cwd, 'out')} already holds a run. Give -o a new folder, or leave -o out.\n`,
      )
      expect(code).toBe(2)
    }
    expect(site.requests).toHaveLength(before)
    const rows = await jsonl<PageRecord>(join(cwd, 'out', 'pages.jsonl'))
    expect(rows.map((row) => row.title)).toEqual(['/one'])
  })

  it.each([
    ['run.json', 'run.json'],
    ['images.jsonl', 'images.jsonl'],
    ['files.jsonl', 'files.jsonl'],
    ['ocr.jsonl', 'ocr.jsonl'],
    ['pages', 'pages/0.md'],
    ['tables', 'tables/name-value.csv'],
    ['images', 'images/own.png'],
    ['files', 'files/own.pdf'],
  ])('refuses a folder that holds only %s, and leaves it as it was', async (name, file) => {
    site = await serve((_req, res) => page(res, 'Page', TABLE))
    const cwd = await realpath(await tempDir())
    await mkdir(dirname(join(cwd, 'out', file)), { recursive: true })
    await writeFile(join(cwd, 'out', file), 'my own')
    await writeFile(join(cwd, 'saved.html'), html('Saved', TABLE))
    const before = (await readdir(join(cwd, 'out'), { recursive: true })).sort()
    for (const args of [
      [`${site.url}/0`, '--http', '-o', 'out'],
      ['extract', 'saved.html', '-o', 'out'],
    ]) {
      const { code, text } = await trawl(args, cwd)
      expect(text).toBe(
        `${join(cwd, 'out')} already holds ${name}, which a run writes. Give -o a new folder, or leave -o out.\n`,
      )
      expect(code).toBe(2)
    }
    expect(site.requests).toEqual([])
    expect((await readdir(join(cwd, 'out'), { recursive: true })).sort()).toEqual(before)
    expect(await readFile(join(cwd, 'out', file), 'utf8')).toBe('my own')
  })

  it('names everything in the folder that a run would write', async () => {
    const cwd = await tempDir()
    await mkdir(join(cwd, 'tables'))
    await writeFile(join(cwd, 'run.json'), '{}')
    await expect(new Output(cwd, null).init()).rejects.toThrow(
      `${cwd} already holds tables and run.json, which a run writes.`,
    )
  })

  it('uses a folder that holds only files no run writes, and keeps them', async () => {
    site = await serve((_req, res) => page(res, 'Page', TABLE))
    const cwd = await tempDir()
    await mkdir(join(cwd, 'out', 'my pages'), { recursive: true })
    for (const name of ['.DS_Store', 'note.md']) await writeFile(join(cwd, 'out', name), 'my own')
    const { code } = await trawl([`${site.url}/0`, '--http', '-o', 'out'], cwd)
    expect(code).toBe(0)
    expect((await readdir(join(cwd, 'out'))).sort()).toEqual(
      ['.DS_Store', 'my pages', 'note.md', 'pages', 'pages.jsonl', 'run.json', 'tables'].sort(),
    )
    for (const name of ['.DS_Store', 'note.md'])
      expect(await readFile(join(cwd, 'out', name), 'utf8')).toBe('my own')
  })

  it('lets one of two runs that start together have the folder', async () => {
    const cwd = await tempDir()
    const claims = await Promise.allSettled([1, 2].map(() => new Output(cwd, null).init()))
    expect(claims.map((claim) => claim.status).sort()).toEqual(['fulfilled', 'rejected'])
  })

  it('gives runs that start in the same second a folder each', async () => {
    site = await serve((req, res) => page(res, String(req.url)))
    const cwd = await tempDir()
    const runs = ['a', 'b', 'c'].map((path) =>
      trawl([`${site.url}/${path}`, '--http', '--delay', '0'], cwd),
    )
    await Promise.all(runs)
    const folders = await readdir(join(cwd, 'trawl-out'))
    expect(folders).toHaveLength(3)
    for (const folder of folders) {
      expect(await jsonl(join(cwd, 'trawl-out', folder, 'pages.jsonl'))).toHaveLength(1)
    }
  })
})

describe('the report of a run', () => {
  /** Time for the command to act on a signal. */
  const pause = () => new Promise((resolve) => setTimeout(resolve, 200))

  /** A crawl that waits for its fifth page, so it cannot end before `answerHeld` is called. */
  async function heldRun() {
    let answerHeld: (() => void) | undefined
    site = await serve((req, res) => {
      const n = Number(String(req.url).slice(1))
      const answer = () => page(res, `Page ${n}`, `${TABLE}<a href="/${n + 1}">Next</a>`)
      if (n === 4) answerHeld = answer
      else answer()
    })
    const cwd = await tempDir()
    const args = [`${site.url}/0`, '-l', '500', '--http', '--delay', '0', '-o', 'out']
    const { child, exited } = await start(args, cwd)
    await vi.waitFor(() => expect(answerHeld).toBeDefined(), 10_000)
    return { cwd, child, exited, answerHeld: () => answerHeld?.() }
  }

  it.each(['SIGTERM', 'SIGHUP'] as const)(
    'is written when one Ctrl-C follows %s, and a second Ctrl-C quits at once',
    async (signal) => {
      const first = await heldRun()
      first.child.kill(signal)
      await pause()
      first.child.kill('SIGINT')
      await pause()
      first.answerHeld()
      const { code, text } = await first.exited
      expect(code).toBe(130)
      expect((await readRun(join(first.cwd, 'out'))).interrupted).toBe(true)
      expect(text.match(/Press Ctrl-C again to quit now\./g)).toHaveLength(2)
      await site.close()

      const second = await heldRun()
      for (const next of [signal, 'SIGINT', 'SIGINT'] as const) {
        second.child.kill(next)
        await pause()
      }
      expect((await second.exited).code).toBe(130)
      expect(await readdir(join(second.cwd, 'out'))).not.toContain('run.json')
    },
  )

  /** `trawl extract` on 60 saved pages, once it has saved the first of them. */
  async function extractRun() {
    const cwd = await tempDir()
    await mkdir(join(cwd, 'saved'))
    for (let n = 0; n < 60; n++)
      await writeFile(join(cwd, 'saved', `${n}.html`), html(`Page ${n}`, TABLE.repeat(30)))
    const { child, exited } = await start(['extract', 'saved', '-o', 'out'], cwd)
    await new Promise((resolve) => child.stderr?.once('data', resolve))
    return { cwd, child, exited, out: join(cwd, 'out') }
  }

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
    'is written with the tables when %s stops trawl extract',
    async (signal) => {
      const { child, exited, out } = await extractRun()
      child.kill(signal)
      const { code, text } = await exited
      expect(code).toBe(130)
      expect(text).toContain('Stopping: finishing the file being read.')
      const run = await readRun(out)
      expect(run.interrupted).toBe(true)
      expect(run.counts.pages).toBeGreaterThan(0)
      expect(run.counts.pages).toBeLessThan(60)
      // Each file is either saved or listed as left out.
      expect(run.skipped).toHaveLength(60 - run.counts.pages)
      expect(run.skipped[0]).toEqual({
        path: expect.stringMatching(/\.html$/),
        reason: 'interrupted',
      })
      expect(await jsonl(join(out, 'pages.jsonl'))).toHaveLength(run.counts.pages)
      const csv = await readFile(join(out, 'tables', 'name-value.csv'), 'utf8')
      expect(csv.trim().split('\n')).toHaveLength(1 + run.counts.tableRows)
    },
  )

  it('lists every file when trawl extract is stopped before it saved one', async () => {
    const outDir = await tempDir()
    const files = ['a.html', 'b.html']
    const signal = AbortSignal.abort()
    const result = await extractFiles({ files, outDir, url: null, signal, log: () => {} })
    expect(result).toEqual({ pages: 0, failed: 0, tableRows: 0, interrupted: true })
    expect((await readRun(outDir)).skipped).toEqual(
      files.map((path) => ({ path, reason: 'interrupted' })),
    )
  })

  it('is left out when a second Ctrl-C quits trawl extract at once', async () => {
    const { child, exited, out } = await extractRun()
    child.stderr?.on('data', (chunk) => {
      if (String(chunk).includes('Stopping')) child.kill('SIGINT')
    })
    child.kill('SIGINT')
    expect((await exited).code).toBe(130)
    expect(await readdir(out)).not.toContain('run.json')
  })

  it.each(['a crawl', 'trawl extract'])(
    'names every lost file and exits 1 when %s cannot write run.json',
    async (name) => {
      const block = async (out: string) => {
        await mkdir(join(out, 'run.json'))
        await writeFile(join(out, 'tables'), 'in the way')
      }
      let result: Promise<{ code: number | null; text: string }>
      if (name === 'a crawl') {
        const cwd = await tempDir()
        site = await serve((_req, res) => {
          void block(join(cwd, 'out')).then(() => page(res, 'Page', TABLE))
        })
        result = trawl([`${site.url}/0`, '--http', '-o', 'out'], cwd)
      } else {
        const { exited, out } = await extractRun()
        await block(out)
        result = exited
      }
      const { code, text } = await result
      expect(text).toMatch(/^note tables\/name-value\.csv: not written: .+$/m)
      expect(text).toMatch(/^note run\.json: not written: .+$/m)
      expect(text).not.toMatch(/\n\s+at /)
      expect(text).not.toContain('reasons in run.json')
      expect(code).toBe(1)
    },
  )

  it('is written when a full disk loses the rows of trawl extract', async () => {
    const dir = await tempDir()
    const file = join(dir, 'a.html')
    await writeFile(file, html('A'))
    const outDir = join(dir, 'out')
    const lines: string[] = []
    disk.cutNextAppend = true
    disk.cutRepeatedly = true
    const result = await extractFiles({
      files: [file],
      outDir,
      url: 'https://a.test/',
      log: (line) => lines.push(line),
    }).finally(() => {
      disk.cutNextAppend = false
      disk.cutRepeatedly = false
    })
    expect(result.failed).toBe(1)
    expect((await readRun(outDir)).writeErrors).toHaveLength(2)
    expect(lines).toContainEqual(expect.stringMatching(/^note pages\.jsonl: not written: ENOSPC/))
  })

  it.each(['SIGTERM', 'SIGHUP'] as const)(
    'is written with the tables when %s stops the run and nobody reads its messages',
    async (signal) => {
      const { cwd, child, exited, answerHeld } = await heldRun()
      // A closed terminal takes the messages away and can send its signal twice.
      child.stderr?.destroy()
      child.kill(signal)
      await pause()
      child.kill(signal)
      await pause()
      answerHeld()
      expect((await exited).code).toBe(130)
      expect(await readdir(join(cwd, 'out', 'tables'))).toEqual(['name-value.csv'])
      expect((await readRun(join(cwd, 'out'))).interrupted).toBe(true)
    },
  )

  it.each([
    ['a crawl', (url: string) => [`${url}/0`, '-l', '20', '--http', '--delay', '0']],
    ['trawl extract', () => ['extract', 'saved']],
  ])('is written when the reader of %s leaves after the first line', async (_name, args) => {
    site = await serve((req, res) => {
      const n = Number(String(req.url).slice(1))
      page(res, `Page ${n}`, `<a href="/${n + 1}">Next</a>`)
    })
    const cwd = await tempDir()
    await mkdir(join(cwd, 'saved'))
    for (let n = 0; n <= 20; n++)
      await writeFile(join(cwd, 'saved', `${n}.html`), html(`Page ${n}`))
    const { child, exited } = await start([...args(site.url), '-o', 'out'], cwd)
    child.stderr?.once('data', () => child.stderr?.destroy())
    expect((await exited).code).toBe(0)
    expect((await readRun(join(cwd, 'out'))).counts.pages).toBe(21)
  })

  /**
   * A crawl whose reader takes no line, so lines wait for it. Resolves when every page but the
   * last is saved; `answerLast` lets the last one arrive.
   */
  async function unreadRun() {
    // Long addresses, so their lines are more than a pipe holds while nobody reads.
    const links = Array.from({ length: 100 }, (_, n) => `/${n}-${'long-'.repeat(300)}`)
    let answerLast = () => {}
    site = await serve((req, res) => {
      if (req.url === '/') {
        const anchors = [...links, '/last'].map((href) => `<a href="${href}">Next</a>`)
        page(res, 'Start', anchors.join(' '))
      } else if (req.url === '/last') {
        answerLast = () => page(res, 'Last')
      } else page(res, 'Linked')
    })
    const cwd = await tempDir()
    const child = spawn(
      process.execPath,
      [CLI, `${site.url}/`, '-l', '1', '--http', '--no-cache', '--delay', '0', '-o', 'out'],
      { cwd, stdio: ['ignore', 'ignore', 'pipe'] },
    )
    const exited = new Promise<number | null>((resolve) => child.on('exit', resolve))
    const out = join(cwd, 'out')
    await vi.waitFor(
      async () => expect(await jsonl(join(out, 'pages.jsonl'))).toHaveLength(101),
      15_000,
    )
    return { child, exited, out, answerLast: () => answerLast() }
  }

  it('does not wait for a reader that left while lines were still held for it', async () => {
    const { child, exited, out, answerLast } = await unreadRun()
    child.stderr.destroy()
    // Time for the command to notice, so that this error is over when the run ends.
    await new Promise((resolve) => setTimeout(resolve, 300))
    const since = Date.now()
    answerLast()
    expect(await exited).toBe(0)
    expect(Date.now() - since).toBeLessThan(10_000)
    expect((await readRun(out)).counts.pages).toBe(102)
  })

  it('keeps its exit code when the second signal comes after the report', async () => {
    const { child, exited, out, answerLast } = await unreadRun()
    child.kill('SIGHUP')
    answerLast()
    await vi.waitFor(() => readRun(out), 10_000)
    // Now the command only waits for its reader.
    await new Promise((resolve) => setTimeout(resolve, 200))
    child.kill('SIGHUP')
    await new Promise((resolve) => setTimeout(resolve, 100))
    child.stderr.resume()
    expect(await exited).toBe(130)
  })

  it('is written and names the CSV when a table cannot be written', async () => {
    const lines: string[] = []
    const outDir = await tempDir()
    site = await serve((_req, res) => {
      // A file where the folder for tables belongs, so the write fails. It comes after the run
      // has claimed its folder, which would be refused with it.
      void writeFile(join(outDir, 'tables'), 'in the way').then(() => page(res, 'Table', TABLE))
    })
    const opts = await options({ seeds: [`${site.url}/`], outDir, log: (line) => lines.push(line) })
    await crawl(opts)
    const run = await readRun(opts.outDir)
    expect(run.writeErrors).toEqual([{ file: 'tables/name-value.csv', error: expect.any(String) }])
    expect(run.counts).toMatchObject({ pages: 1, tableRows: 2 })
    expect(lines).toContainEqual(
      expect.stringMatching(/^note tables\/name-value\.csv: not written/),
    )
  })
})

describe('what a run writes', () => {
  it('loses only its own row when a write stops half way', async () => {
    const dir = await tempDir()
    const out = new Output(dir, null)
    await out.init()
    const image = (name: string) =>
      out.writeImage(
        {
          url: `https://a.test/${name}`,
          finalUrl: `https://a.test/${name}`,
          status: 200,
          headers: {},
          contentType: 'image/png',
          body: Buffer.from(name),
          cached: false,
          truncated: false,
          aborted: false,
        },
        { page: 'https://a.test/' },
      )
    await image('one')
    disk.cutNextAppend = true
    await expect(image('two')).rejects.toThrow('ENOSPC')
    await image('three')
    const lines = (await readFile(join(dir, 'images.jsonl'), 'utf8')).split('\n')
    expect(lines).toHaveLength(4)
    expect([lines[0], lines[2]].map((line) => JSON.parse(line ?? '').src)).toEqual([
      'https://a.test/one',
      'https://a.test/three',
    ])
  })

  it('keeps two tables whose headers give one file name', async () => {
    const dir = await tempDir()
    const out = new Output(dir, null)
    await out.init()
    const table = (header: string, cell: string) => ({
      index: 0,
      caption: '',
      headings: [],
      header: [header],
      rows: [[cell]],
    })
    out.addTables('https://a.test/', [table('Price ($)', 'dollars'), table('Price (€)', 'euros')])
    await out.finish({})
    const names = await readdir(join(dir, 'tables'))
    const texts = await Promise.all(names.map((n) => readFile(join(dir, 'tables', n), 'utf8')))
    expect(texts.map((text) => /dollars|euros/.exec(text)?.[0]).sort()).toEqual([
      'dollars',
      'euros',
    ])
  })
})

describe('a command that cannot be right', () => {
  it.each([
    ['an option before the command', ['-o', 'out', 'extract', 'a.html'], /after "extract"/],
    ['a bad profile name', ['login', 'https://a.test', '--profile', 'a b'], /^Profile names/],
    ['-o that names a file', ['http://127.0.0.1:1/', '--http', '-o', 'taken'], /taken/],
    ['extract -o that names a file', ['extract', 'a.html', '-o', 'taken'], /taken/],
    ['--url without http', ['extract', 'a.html', '--url', 'a.test/x'], /^Not an http\(s\) URL/],
    ['an empty --url', ['extract', 'a.html', '--url', ''], /^Not an http\(s\) URL: \n$/],
    ['--url for two files', ['extract', 'a.html', 'b.html', '--url', 'https://a.test/'], /^--url/],
    ['an empty number', ['http://127.0.0.1:1/', '--http', '--delay', ''], /whole number/],
  ])('exits 2 and names %s', async (_name, args, says) => {
    const cwd = await tempDir()
    await writeFile(join(cwd, 'a.html'), html('A'))
    await writeFile(join(cwd, 'b.html'), html('B'))
    await writeFile(join(cwd, 'taken'), 'a file')
    const { code, text } = await trawl(args, cwd)
    expect(text).toMatch(says)
    expect(text).not.toMatch(/\n\s+at /)
    expect(code).toBe(2)
    expect((await readdir(cwd)).sort()).toEqual(['a.html', 'b.html', 'taken'])
  })

  it('exits 2 when trawl-out is a file, before any request', async () => {
    site = await serve((_req, res) => page(res, 'Page'))
    const cwd = await tempDir()
    await writeFile(join(cwd, 'trawl-out'), 'a file')
    await writeFile(join(cwd, 'a.html'), html('A'))
    for (const args of [
      [`${site.url}/`, '--http'],
      ['extract', 'a.html'],
    ]) {
      const { code, text } = await trawl(args, cwd)
      expect(text).toMatch(/^Cannot make .*trawl-out.*\n$/)
      expect(code).toBe(2)
    }
    expect(site.requests).toEqual([])
    expect(await readFile(join(cwd, 'trawl-out'), 'utf8')).toBe('a file')
  })

  it('shows the help of a command with trawl help', async () => {
    const { code, text } = await trawl(['help', 'login'], await tempDir())
    expect(text).toContain('Usage: trawl login')
    expect(code).toBe(0)
  })
})
