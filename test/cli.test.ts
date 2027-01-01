import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { TRAWL_USER_AGENT } from '../src/crawl.ts'
import { available, hasChrome, tempDir } from './helpers.ts'
import { type FixtureServer, startFixture } from './server.ts'

const chrome = available('chrome', hasChrome())

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')

let site: FixtureServer
beforeAll(async () => {
  site = await startFixture()
})
afterAll(() => site.close())

interface Exit {
  code: number | null
  stderr: string
}

/**
 * Starts the CLI in a temporary folder with a temporary cache. Not spawnSync: the fixture
 * server runs in this process, and it cannot answer while this process is blocked.
 */
async function start(
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ child: ChildProcess; exited: Promise<Exit> }> {
  const cwd = await tempDir()
  const env = { ...process.env, TRAWL_CACHE_DIR: await tempDir(), ...extraEnv }
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk
  })
  const exited = new Promise<Exit>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stderr }))
  })
  return { child, exited }
}

const trawl = async (args: string[], extraEnv?: Record<string, string>): Promise<Exit> =>
  (await start(args, extraEnv)).exited

/** Resolves once `ready()` holds, checking every 20 ms, and fails after 10 s. */
async function waitFor(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('trawl exit codes', () => {
  it('exits 0 for a good start page with --http and records it in run.json', async () => {
    const out = join(await tempDir(), 'out')
    // An empty TRAWL_CACHE_MAX_BYTES means the default, whatever the shell running the tests set.
    const { code, stderr } = await trawl([`${site.url}/chain/0.html`, '--http', '-o', out], {
      TRAWL_CACHE_MAX_BYTES: '',
    })
    expect(stderr).toMatch(/^1 pages, 0 images, 0 files, 0 failed$/m)
    expect(code).toBe(0)
    const run = JSON.parse(await readFile(join(out, 'run.json'), 'utf8'))
    expect(run.options).toEqual({
      seeds: [`${site.url}/chain/0.html`],
      level: 0,
      exclude: ['media'],
      skip: [],
      scope: 'host',
      maxPages: 500,
      maxFiles: 2000,
      maxBytes: 2147483648,
      browser: false,
      profile: null,
      profileAnySite: false,
      delayMs: 1000,
      concurrency: 2,
      refresh: false,
      ignoreRobots: false,
      allowPrivate: false,
      userAgent: TRAWL_USER_AGENT,
      timeoutMs: 30000,
      maxPageBytes: 20971520,
      maxFileBytes: 52428800,
      cache: true,
      cacheMaxBytes: 5368709120,
      screenshots: false,
      backoffMs: 1000,
      maxRetryAfterMs: 120000,
      attempts: 4,
    })
  })

  it.skipIf(!chrome)('renders a good start page in Chrome by default', async () => {
    const out = join(await tempDir(), 'out')
    const { code, stderr } = await trawl([`${site.url}/chain/0.html`, '--delay', '0', '-o', out])
    expect(stderr).toMatch(/^1 pages, 0 images, 0 files, 0 failed$/m)
    expect(code).toBe(0)
    const run = JSON.parse(await readFile(join(out, 'run.json'), 'utf8'))
    expect(run.options.browser).toBe(true)
    expect(run.options.userAgent).toMatch(/Chrome\//)
    expect(run.options.userAgent).toMatch(
      / trawl\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/mjeightyfive\/trawl\)$/,
    )
    const [page] = (await readFile(join(out, 'pages.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { via: string })
    expect(page?.via).toBe('browser')
  })

  it('exits 1 when a start page fails', async () => {
    const out = join(await tempDir(), 'out')
    const { code, stderr } = await trawl([
      `${site.url}/missing.html`,
      '--http',
      '--delay',
      '0',
      '-o',
      out,
    ])
    expect(stderr).toContain(`fail ${site.url}/missing.html: HTTP 404`)
    expect(code).toBe(1)
  })

  it('exits 0 when only a linked page fails', async () => {
    const seed = `${site.url}/away.html?to=${encodeURIComponent('/missing.html')}`
    const out = join(await tempDir(), 'out')
    const { code, stderr } = await trawl([
      seed,
      '--http',
      '--level',
      '1',
      '--delay',
      '0',
      '-o',
      out,
    ])
    expect(stderr).toMatch(/^1 pages, 0 images, 0 files, 1 failed$/m)
    expect(code).toBe(0)
  })

  it.each([
    ['an unknown flag', ['--no-such-flag'], "unknown option '--no-such-flag'"],
    ['a negative --level', ['--level', '-1'], 'Expected a whole number of at least 0.'],
    ['an unknown --exclude kind', ['--exclude', 'pictures'], 'Unknown kind "pictures"'],
    ['a start page that is not http(s)', ['ftp://example.com/'], 'Not an http(s) URL: ftp://'],
    ['an unreadable --max-bytes', ['--max-bytes', 'lots'], 'Expected a size such as 500MB or 2GB.'],
    [
      '--http with --browser',
      ['--http', '--browser'],
      '--http cannot be combined with --browser or --profile.',
    ],
    [
      '--http with --profile',
      ['--http', '--profile', 'work'],
      '--http cannot be combined with --browser or --profile.',
    ],
  ])('exits 2 on %s, before sending any request', async (_case, extra, message) => {
    const before = site.requests.length
    const { code, stderr } = await trawl([`${site.url}/chain/0.html`, ...extra])
    expect(stderr).toContain(message)
    expect(code).toBe(2)
    expect(site.requests.length).toBe(before)
  })

  it('exits 2 on an unreadable TRAWL_CACHE_MAX_BYTES, before sending any request', async () => {
    const before = site.requests.length
    const { code, stderr } = await trawl([`${site.url}/chain/0.html`], {
      TRAWL_CACHE_MAX_BYTES: 'lots',
    })
    expect(stderr).toContain(
      'TRAWL_CACHE_MAX_BYTES must be a size such as 500MB or 5GB, not "lots".',
    )
    expect(code).toBe(2)
    expect(site.requests.length).toBe(before)
  })

  it('exits 2 when --profile is for another site, before sending any request', async () => {
    const profiles = await tempDir()
    await mkdir(join(profiles, 'work'))
    await writeFile(
      join(profiles, 'work', 'trawl.json'),
      JSON.stringify({ sites: ['https://example.test'] }),
    )
    const before = site.requests.length
    const { code, stderr } = await trawl([`${site.url}/chain/0.html`, '--profile', 'work'], {
      TRAWL_PROFILES_DIR: profiles,
    })
    expect(stderr).toContain(
      `Profile "work" is signed in to https://example.test, not ${site.url}. Add a site with trawl login <url> --profile work, or pass --profile-any-site.`,
    )
    expect(code).toBe(2)
    expect(site.requests.length).toBe(before)
  })

  it('reads --max-files and --max-bytes, and says when it stopped saving files', async () => {
    const out = join(await tempDir(), 'out')
    const { code, stderr } = await trawl([
      `${site.url}/gallery.html`,
      '--http',
      '--max-files',
      '1',
      '--max-bytes',
      '1MB',
      '--delay',
      '0',
      '-o',
      out,
    ])
    expect(stderr).toMatch(/^1 pages, 1 images, 0 files, 0 failed$/m)
    expect(stderr).toContain('Stopped saving images and files at --max-files.')
    expect(code).toBe(0)
    const run = JSON.parse(await readFile(join(out, 'run.json'), 'utf8'))
    expect(run.options).toMatchObject({ maxFiles: 1, maxBytes: 1048576 })
    expect(run.leafCapped).toBe('--max-files')
  })

  it('passes --allow-private on to the crawl and records it in run.json', async () => {
    const out = join(await tempDir(), 'out')
    const args = [
      `${site.url}/chain/0.html`,
      '--http',
      '--allow-private',
      '--delay',
      '0',
      '-o',
      out,
    ]
    const { code } = await trawl(args)
    expect(code).toBe(0)
    const run = JSON.parse(await readFile(join(out, 'run.json'), 'utf8'))
    expect(run.options.allowPrivate).toBe(true)
  })

  it('exits 2 when trawl extract finds no HTML files', async () => {
    const { code, stderr } = await trawl(['extract', await tempDir()])
    expect(stderr).toBe('No .html files found.\n')
    expect(code).toBe(2)
  })

  it('exits 130 after one Ctrl-C, with run.json written', async () => {
    const out = join(await tempDir(), 'out')
    const before = site.hits('/busy')
    const { child, exited } = await start([`${site.url}/busy`, '--http', '-o', out])
    // /busy answers 503 with Retry-After: 3, so the run is waiting when the signal lands.
    await waitFor(() => site.hits('/busy') > before)
    child.kill('SIGINT')
    const { code, stderr } = await exited
    expect(stderr).toContain('Stopping: finishing requests in flight.')
    expect(code).toBe(130)
    const run = JSON.parse(await readFile(join(out, 'run.json'), 'utf8'))
    expect(run.interrupted).toBe(true)
    expect(site.hits('/busy')).toBe(before + 1)
  })

  it('gives trawl login its own --profile', async () => {
    // A profiles folder under a plain file cannot be made, so login stops before opening
    // Chrome, naming the profile folder it tried.
    const blocker = join(await tempDir(), 'file')
    await writeFile(blocker, '')
    const { code, stderr } = await trawl(['login', 'https://example.test/', '--profile', 'work'], {
      TRAWL_PROFILES_DIR: blocker,
    })
    expect(stderr).toContain(`mkdir '${join(blocker, 'work')}'`)
    expect(code).toBe(1)
  })

  it('says in one line that Chrome is missing, and signs a profile in to nothing', async () => {
    const profiles = await tempDir()
    const sites = join(profiles, 'work', 'trawl.json')
    const env = {
      TRAWL_CHROME: join(profiles, 'no-such-chrome'),
      TRAWL_PROFILES_DIR: profiles,
    }
    const { code, stderr } = await trawl(
      ['login', 'https://example.test/', '--profile', 'work'],
      env,
    )
    expect(stderr).toMatch(/^Sign-in failed: Google Chrome was not found\. .*TRAWL_CHROME.*\n$/)
    expect(code).toBe(1)
    await expect(readFile(sites, 'utf8')).rejects.toThrow(/ENOENT/)
    // A site from an earlier sign-in stays.
    const before = JSON.stringify({ sites: ['https://other.test'] })
    await writeFile(sites, before)
    expect((await trawl(['login', 'https://example.test/', '--profile', 'work'], env)).code).toBe(1)
    expect(await readFile(sites, 'utf8')).toBe(before)
    // A crawl with a profile cannot go without Chrome, so nothing tells you to.
    const crawled = await trawl(['https://other.test/', '--profile', 'work'], env)
    expect(crawled.stderr).toMatch(/^fail .*: Google Chrome was not found\..*browser binary\.$/m)
  })

  it('says what Chrome itself said when it ended at once', async () => {
    const dir = await tempDir()
    const env = { TRAWL_CHROME: join(dir, 'chrome'), TRAWL_PROFILES_DIR: dir }
    await writeFile(env.TRAWL_CHROME, '#!/bin/sh\necho "The profile is in use" >&2\nexit 21\n')
    await chmod(env.TRAWL_CHROME, 0o755)
    const { code, stderr } = await trawl(['login', 'https://example.test/'], env)
    expect(stderr).toMatch(/^Sign-in failed: .* \(The profile is in use\)\n$/)
    expect(code).toBe(1)
  })

  it('names --http when a crawl finds no Chrome, once for all pages', async () => {
    const pages = [0, 1, 2].map((n) => `${site.url}/chain/${n}.html`)
    const { code, stderr } = await trawl(pages, {
      TRAWL_CHROME: join(await tempDir(), 'no-such-chrome'),
    })
    const fails = stderr.split('\n').filter((line) => line.startsWith('fail '))
    expect(fails).toHaveLength(3)
    expect(fails[0]).toMatch(/: Google Chrome was not found\. .*TRAWL_CHROME.*--http$/)
    for (const line of fails.slice(1)) expect(line).toMatch(/: Google Chrome was not found$/)
    expect(code).toBe(1)
  })

  it('says in one line that Chrome cannot start', async () => {
    const dir = await tempDir()
    const env = { TRAWL_CHROME: join(dir, 'chrome'), TRAWL_PROFILES_DIR: dir }
    await writeFile(env.TRAWL_CHROME, 'not a program')
    const login = await trawl(['login', 'https://example.test/'], env)
    expect(login).toEqual({
      code: 1,
      stderr: expect.stringMatching(/^Sign-in failed: .*EACCES\n$/),
    })
    const { code, stderr } = await trawl([`${site.url}/chain/0.html`], env)
    expect(stderr).toMatch(/^fail .*EACCES\n\n0 pages, 0 images, 0 files, 1 failed\nOutput: .*\n$/)
    expect(code).toBe(1)
  })

  it.each([
    ['after the paths', (dir: string, out: string) => ['extract', dir, '-o', out]],
    ['before the paths', (dir: string, out: string) => ['extract', '-o', out, dir]],
  ])('writes trawl extract -o %s to that folder', async (_case, args) => {
    const dir = await tempDir()
    await copyFile(
      join(import.meta.dirname, 'fixtures', 'saved', 'evidence.html'),
      join(dir, 'evidence.html'),
    )
    const out = join(await tempDir(), 'out')
    const { code, stderr } = await trawl(args(dir, out))
    expect(stderr).toContain(`Output: ${out}`)
    expect(code).toBe(0)
    const run = JSON.parse(await readFile(join(out, 'run.json'), 'utf8'))
    expect(run.counts.pages).toBe(1)
  })

  it('hands every line to a reader that starts late and reads slowly', async () => {
    const dir = await tempDir()
    const count = 300
    // Long names, so the lines are more than a pipe holds while nobody reads.
    const name = 'long-name-'.repeat(20)
    for (let n = 0; n < count; n++) {
      await writeFile(join(dir, `${name}${n}.html`), `<main><h1>${n}</h1><p>Text ${n}.</p></main>`)
    }
    const out = join(await tempDir(), 'out')
    const child = spawn(process.execPath, [CLI, 'extract', dir, '-o', out], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    const closed = new Promise<number | null>((resolve) => child.on('close', resolve))
    let stderr = ''
    child.stderr.setEncoding('utf8')
    for await (const chunk of child.stderr) {
      // run.json is the last file written: after it the command only has lines to hand over.
      if (stderr === '') {
        await waitFor(() => existsSync(join(out, 'run.json')))
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      stderr += chunk
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(await closed).toBe(0)
    expect(stderr.match(/^file /gm)).toHaveLength(count)
    expect(stderr).toMatch(/Output: .+\n$/)
  })

  it('exits 2 on a crawl option given to trawl extract', async () => {
    const { code, stderr } = await trawl(['extract', await tempDir(), '--level', '1'])
    expect(stderr).toContain("unknown option '--level'")
    expect(code).toBe(2)
  })
})
