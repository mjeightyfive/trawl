import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type BrowserContext, chromium, type Page } from 'playwright-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { crawl } from '../src/crawl.ts'
import { login, openRenderer } from '../src/fetch-browser.ts'
import { profileSites, recordSite } from '../src/profiles.ts'
import type { PageRecord } from '../src/types.ts'
import { available, hasChrome, jsonl, options, tempDir } from './helpers.ts'
import { html, serve } from './serve.ts'

const chrome = available('chrome', hasChrome())

let site: Awaited<ReturnType<typeof serve>>
let command: ChildProcess | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  delete process.env.TRAWL_PROFILES_DIR
  // A test that fails may leave its command open, with a Chrome that is stopped.
  if (command && command.exitCode === null && command.signalCode === null) {
    for (const pid of [...chromesOf(command), Number(command.pid)]) process.kill(pid, 'SIGKILL')
  }
  command = null
  await site?.close()
})

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Starts the real command on `/start` and the pages it links to. */
async function start(extra: string[]) {
  const out = join(await tempDir(), 'out')
  const args = [`${site.url}/start`, '--level', '1', '--delay', '0', '--no-cache', '-o', out]
  const child = spawn(process.execPath, ['src/cli.ts', ...args, ...extra], { stdio: 'ignore' })
  command = child
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve))
  return { child, exited, out }
}

/** The Chromes that this command started, and no other. */
const chromesOf = (child: ChildProcess) =>
  spawnSync('/usr/bin/pgrep', ['-P', String(child.pid)], { encoding: 'utf8' })
    .stdout.split('\n')
    .filter(Boolean)
    .map(Number)

describe.skipIf(!chrome)('a crawl in Chrome writes its report', { timeout: 60_000 }, () => {
  it('writes run.json and the tables after one Ctrl-C', async () => {
    site = await serve((path, res) => {
      if (path === '/start')
        return html(
          res,
          '<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table><a href="/slow">slow</a>',
        )
      if (path === '/slow') {
        setTimeout(() => html(res, '<p>Slow.</p>'), 1_500)
        return true
      }
    })
    const { child, exited, out } = await start([])
    await vi.waitFor(() => expect(site.hits('/slow')).toBe(1), { timeout: 30_000 })
    child.kill('SIGINT')
    expect(await exited).toBe(130)
    expect(JSON.parse(await readFile(join(out, 'run.json'), 'utf8')).interrupted).toBe(true)
    expect(await readdir(join(out, 'tables'))).not.toEqual([])
  })

  it('ends and writes run.json when Chrome stops answering', async () => {
    site = await serve((path, res) => {
      if (path === '/start') return html(res, '<a href="/1">1</a>')
      if (path === '/1') return true
    })
    const { child, exited, out } = await start(['--timeout', '2000'])
    await vi.waitFor(() => expect(site.hits('/1')).toBe(1), { timeout: 30_000 })
    for (const pid of chromesOf(child)) process.kill(pid, 'SIGSTOP')
    expect(await exited).toBe(0)
    expect(existsSync(join(out, 'run.json'))).toBe(true)
  })

  it('refuses a download that a page starts, so nothing keeps Chrome open', async () => {
    const launch = vi.spyOn(chromium, 'launchPersistentContext')
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 5_000 })
    await renderer.close()
    expect(launch.mock.calls[0]?.[1]).toMatchObject({ acceptDownloads: false })
  })

  it('fails a page whose script never yields, and goes on', async () => {
    site = await serve((path, res) => {
      if (path === '/stuck')
        return html(
          res,
          '<script>addEventListener("DOMContentLoaded",()=>setTimeout(()=>{for(;;);},100))</script>',
        )
      if (path === '/fine') return html(res, '<p>Fine.</p>')
    })
    const renderer = await openRenderer({
      profile: null,
      headless: true,
      timeoutMs: 5_000,
      readLimitMs: 2_000,
    })
    try {
      await expect(renderer.render(`${site.url}/stuck`, { screenshots: false })).rejects.toThrow(
        'reading the page took longer than 2 s',
      )
      const fine = await renderer.render(`${site.url}/fine`, { screenshots: false })
      expect(fine.html).toContain('Fine.')
    } finally {
      await renderer.close()
    }
  })

  it('lets no request out of a tab that a page opens', async () => {
    site = await serve((path, res) => {
      if (path === '/opener')
        return html(
          res,
          `<a id="a" target="_blank" href="/tab-link">x</a>
          <form id="f" target="_blank" action="/tab-form"></form>
          <script>window.open('/tab-open');document.getElementById('a').click();document.getElementById('f').submit()</script>`,
        )
      if (path.startsWith('/tab-')) return html(res, '<p>Tab.</p>')
    })
    const renderer = await openRenderer({ profile: null, headless: true, timeoutMs: 5_000 })
    try {
      await renderer.render(`${site.url}/opener`, { screenshots: false })
      await wait(300)
      expect(site.seen.filter((request) => request.path.startsWith('/tab-'))).toEqual([])
    } finally {
      await renderer.close()
    }
  })

  it('opens Chrome again after it dies, and reads the pages that are left', async () => {
    site = await serve((path, res) => {
      if (path === '/start') return html(res, '<a href="/1">1</a><a href="/2">2</a>')
      if (path === '/1') return true
      if (path === '/2') return html(res, '<p>Second.</p>')
    })
    const { child, exited, out } = await start(['--concurrency', '1'])
    await vi.waitFor(() => expect(site.hits('/1')).toBe(1), { timeout: 30_000 })
    for (const pid of chromesOf(child)) process.kill(pid, 'SIGKILL')
    expect(await exited).toBe(0)
    const rows = await jsonl<PageRecord>(join(out, 'pages.jsonl'))
    expect(rows.filter((row) => !row.error).map((row) => new URL(row.url).pathname)).toEqual([
      '/start',
      '/2',
    ])
  })

  it.each(['/robots.txt', '/named.csv', '/unnamed'])(
    'asks a new Chrome at once when it dies while it reads %s',
    async (held) => {
      site = await serve((path, res) => {
        const first = path === held && site.hits(path) === 1
        if (path === '/start')
          return html(res, '<a href="/named.csv">1</a><a href="/unnamed">2</a>')
        const robots = path === '/robots.txt'
        if (!robots && path !== '/named.csv' && path !== '/unnamed') return
        const text = robots ? 'User-agent: *\nAllow: /\n# more\n' : '1,2\n'
        const body = text.repeat(400)
        res.writeHead(200, {
          'content-type': robots ? 'text/plain' : 'text/csv',
          'content-length': body.length,
        })
        // The rest of the first answer never comes.
        if (first) res.write(body.slice(0, -100))
        else res.end(body)
        return true
      })
      const { child, exited, out } = await start(['--concurrency', '1', '--timeout', '40000'])
      await vi.waitFor(() => expect(site.hits(held)).toBe(1), { timeout: 30_000 })
      // By then Chrome has reported the headers, and trawl reads the body.
      await wait(1_000)
      for (const pid of chromesOf(child)) process.kill(pid, 'SIGKILL')
      // Far less than --timeout, so trawl noticed the end and did not wait for the limit.
      expect(await Promise.race([exited, wait(25_000).then(() => 'still open')])).toBe(0)
      expect(site.hits(held)).toBe(2)
      const rows = await jsonl<PageRecord>(join(out, 'pages.jsonl'))
      expect(rows.map((row) => [new URL(row.url).pathname, row.error])).toEqual([['/start', null]])
      const files = await jsonl<{ url: string }>(join(out, 'files.jsonl'))
      expect(files.map((file) => new URL(file.url).pathname).sort()).toEqual([
        '/named.csv',
        '/unnamed',
      ])
    },
  )

  /** The real command opens a visible window; here it is headless, with a short time limit. */
  const signIn = async (url: string, opened: (context: BrowserContext) => void = () => {}) => {
    process.env.TRAWL_PROFILES_DIR ??= await tempDir()
    const real = chromium.launchPersistentContext.bind(chromium)
    vi.spyOn(chromium, 'launchPersistentContext').mockImplementation(async (dir, launch) => {
      const context = await real(dir, { ...launch, headless: true })
      context.setDefaultTimeout(5_000)
      opened(context)
      return context
    })
    const ended = login(url, 'test', () => {}).then(
      () => 'closed by the author',
      (error: Error) => error.message,
    )
    return Promise.race([ended, wait(15_000).then(() => 'still open')])
  }

  it('lists no site for a sign-in page that never opened, and keeps the earlier ones', async () => {
    site = await serve((path, res) => {
      if (path !== '/broken') return
      res.destroy()
      return true
    })
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    expect(await signIn(`${site.url}/broken`)).toMatch(/ERR_EMPTY_RESPONSE/)
    expect(await profileSites('test')).toEqual([])
    vi.restoreAllMocks()
    await recordSite('test', 'https://other.test/')
    expect(await signIn(`${site.url}/broken`)).toMatch(/ERR_EMPTY_RESPONSE/)
    expect(await profileSites('test')).toEqual(['https://other.test'])
  })

  it('lists the site of a sign-in page that opened, also when Chrome is closed at once', async () => {
    site = await serve((_path, res) => html(res, '<p>Sign in.</p>'))
    const ended = await signIn(`${site.url}/login`, (context) => {
      const page = context.pages()[0] as Page
      const open = page.goto.bind(page)
      vi.spyOn(page, 'goto').mockImplementation(async (url, how) => {
        const answer = await open(url, how)
        await context.close()
        return answer
      })
    })
    expect(ended).toBe('closed by the author')
    expect(await profileSites('test')).toEqual([site.url])
  })

  it('keeps the sign-in window open while a picture on the page never arrives', async () => {
    site = await serve((path, res) => {
      if (path === '/login') return html(res, '<img src="/never.png">')
      if (path === '/never.png') return true
    })
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    // The real command opens a visible window; here it is headless, with a short time limit.
    const real = chromium.launchPersistentContext.bind(chromium)
    let close = async () => {}
    vi.spyOn(chromium, 'launchPersistentContext').mockImplementation(async (dir, launch) => {
      const context = await real(dir, { ...launch, headless: true })
      context.setDefaultTimeout(1_000)
      close = () => context.close()
      return context
    })
    const ended = login(`${site.url}/login`, 'test', () => {}).then(
      () => 'closed by the author',
      (error: Error) => error.message,
    )
    expect(await Promise.race([ended, wait(3_000).then(() => 'still open')])).toBe('still open')
    await close()
    expect(await ended).toBe('closed by the author')
  })
})

it('writes run.json when closing Chrome fails', async () => {
  const log: string[] = []
  const opts = await options({
    seeds: ['https://example.test/'],
    browser: true,
    log: (line) => log.push(line),
    ignoreRobots: true,
    allowPrivate: true,
    renderer: async () => ({
      render: async (url) => ({
        status: 200,
        finalUrl: url,
        html: '<main><h1>Page</h1><p>Text.</p></main>',
        screenshots: [],
      }),
      fetchBytes: async () => ({ status: 404, headers: {}, body: Buffer.alloc(0) }),
      close: async () => {
        throw new Error('Chrome would not close')
      },
    }),
  })
  expect(await crawl(opts)).toMatchObject({ pages: 1 })
  expect(existsSync(join(opts.outDir, 'run.json'))).toBe(true)
  expect(log).toContain('note Chrome: Chrome would not close')
})
