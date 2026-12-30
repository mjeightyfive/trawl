#!/usr/bin/env node
import { readdir, stat } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { Command, InvalidArgumentError, Option } from 'commander'
import { defaultCacheDir } from './cache.ts'
import { crawl, VERSION } from './crawl.ts'
import { extractFiles } from './extract-files.ts'
import { profileRefusal } from './profiles.ts'
import type { Scope } from './types.ts'
import { normalizeUrl, parseKinds } from './url.ts'

const log = (line: string) => process.stderr.write(`${line}\n`)

function integer(min: number) {
  return (value: string) => {
    const number = Number(value)
    if (!Number.isInteger(number) || number < min) {
      throw new InvalidArgumentError(`Expected a whole number of at least ${min}.`)
    }
    return number
  }
}

const UNITS: Record<string, number> = {
  '': 1,
  b: 1,
  k: 1024,
  kb: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
}

/** `2GB`, `500MB`, `1.5G` or a number of bytes, in binary units; null when unreadable. */
function parseSize(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/i.exec(value.trim())
  const unit = UNITS[(match?.[2] ?? '').toLowerCase()]
  if (!match || unit === undefined) return null
  const bytes = Math.floor(Number(match[1]) * unit)
  return Number.isSafeInteger(bytes) ? bytes : null
}

function size(value: string) {
  const bytes = parseSize(value)
  if (bytes === null || bytes < 1) {
    throw new InvalidArgumentError('Expected a size such as 500MB or 2GB.')
  }
  return bytes
}

function kinds(value: string) {
  try {
    return parseKinds(value)
  } catch (error) {
    throw new InvalidArgumentError((error as Error).message)
  }
}

const collect = (value: string, previous: string[]) => [...previous, value]

function stamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** First Ctrl-C lets in-flight requests finish and writes the run; the second quits. */
function interruptible(): { signal: AbortSignal; release: () => void } {
  const controller = new AbortController()
  const onSigint = () => {
    if (controller.signal.aborted) process.exit(130)
    log('Stopping: finishing requests in flight. Press Ctrl-C again to quit now.')
    controller.abort()
  }
  process.on('SIGINT', onSigint)
  return { signal: controller.signal, release: () => process.off('SIGINT', onSigint) }
}

const program = new Command()
  .name('trawl')
  .description('Crawl a site to a set depth and keep its text and data.')
  .version(VERSION)
  .showHelpAfterError()
  // An option after a subcommand's name is that subcommand's, even where the crawl has one
  // of the same name (login --profile, extract -o).
  .enablePositionalOptions()
  .exitOverride((error) => {
    if (error.code === 'commander.helpDisplayed' || error.code === 'commander.version')
      process.exit(0)
    process.exit(2)
  })

program
  .argument('<url...>', 'start pages')
  .option(
    '-l, --level <n>',
    'links to follow from the start page; 0 is that page only',
    integer(0),
    0,
  )
  .addOption(
    new Option('-x, --exclude <kinds>', 'skip these kinds: files, data, images, media')
      .argParser(kinds)
      .default(parseKinds('media'), 'media'),
  )
  .option('--skip <pattern>', 'URL glob to leave out, * matches anything; repeatable', collect, [])
  .addOption(
    new Option('--scope <scope>', 'which links count as the same site')
      .choices(['host', 'domain', 'path'])
      .default('host'),
  )
  .option('--max-pages <n>', 'stop after this many pages', integer(1), 500)
  .option('--max-files <n>', 'save at most this many images and files', integer(1), 2000)
  .addOption(
    new Option('--max-bytes <size>', 'save at most this much in images and files, e.g. 500MB')
      .argParser(size)
      .default(2 * 1024 ** 3, '2GB'),
  )
  .option('--browser', 'render every page in Chrome (the default)', false)
  .option('--http', 'fetch pages over HTTP; only empty app shells render in Chrome', false)
  .option('--profile <name>', 'render with a saved, signed-in profile (implies --browser)')
  .option(
    '--profile-any-site',
    'let --profile render pages and download files outside its sites',
    false,
  )
  .option('--delay <ms>', 'gap between requests to one host', integer(0), 1000)
  .option('--concurrency <n>', 'requests in flight per host', integer(1), 2)
  .option('--refresh', 'revalidate cached responses', false)
  .option('--ignore-robots', 'for sites you own or may crawl regardless', false)
  .option('--allow-private', 'reach loopback, LAN and link-local addresses from any site', false)
  .option('--ocr', 'read the text in images and chart screenshots, on this machine', false)
  .option('-o, --out <dir>', 'output directory')
  .option(
    '--user-agent <ua>',
    'User-Agent to send; left out, HTTP sends trawl/<version> (+https://github.com/mjeightyfive/trawl) and Chrome adds that token to its own, except with --profile',
  )
  .option('--timeout <ms>', 'per-request timeout', integer(1000), 30_000)
  .option('--no-cache', 'neither read nor write the disk cache')
  .action(async (urls: string[], options) => {
    if (options.http && (options.browser || options.profile)) {
      log('--http cannot be combined with --browser or --profile.')
      process.exit(2)
    }
    for (const url of urls) {
      if (!normalizeUrl(url)) {
        log(`Not an http(s) URL: ${url}`)
        process.exit(2)
      }
    }
    const cacheLimit = process.env.TRAWL_CACHE_MAX_BYTES || '5GB'
    const cacheMaxBytes = parseSize(cacheLimit)
    if (cacheMaxBytes === null) {
      log(`TRAWL_CACHE_MAX_BYTES must be a size such as 500MB or 5GB, not "${cacheLimit}".`)
      process.exit(2)
    }
    if (options.profile && !options.profileAnySite) {
      // A bad profile name is refused here too, with exit 2.
      const refusal = await profileRefusal(options.profile, urls).catch(
        (error: Error) => error.message,
      )
      if (refusal) {
        log(refusal)
        process.exit(2)
      }
    }
    const firstHost = new URL(urls[0] as string).host
    const outDir = resolve(options.out ?? join('trawl-out', `${firstHost}-${stamp()}`))
    if (options.ocr) {
      const { findEngine, NO_ENGINE } = await import('./ocr.ts')
      if (!(await findEngine('auto'))) {
        log(NO_ENGINE)
        process.exit(2)
      }
    }
    const interrupt = interruptible()
    const result = await crawl({
      seeds: urls,
      level: options.level,
      exclude: options.exclude,
      skip: options.skip,
      scope: options.scope as Scope,
      maxPages: options.maxPages,
      browser: !options.http,
      profile: options.profile ?? null,
      profileAnySite: options.profileAnySite,
      delayMs: options.delay,
      concurrency: options.concurrency,
      refresh: options.refresh,
      ignoreRobots: options.ignoreRobots,
      allowPrivate: options.allowPrivate,
      outDir,
      userAgent: options.userAgent ?? null,
      timeoutMs: options.timeout,
      maxPageBytes: 20 * 1024 * 1024,
      maxFileBytes: 50 * 1024 * 1024,
      maxFiles: options.maxFiles,
      maxBytes: options.maxBytes,
      cacheDir: options.cache ? defaultCacheDir() : null,
      cacheMaxBytes,
      screenshots: options.ocr,
      backoffMs: 1000,
      maxRetryAfterMs: 120_000,
      attempts: 4,
      signal: interrupt.signal,
      log,
    })
    interrupt.release()

    log('')
    log(
      `${result.pages} pages, ${result.images} images, ${result.files} files, ${result.failed} failed`,
    )
    if (result.capped) log('Stopped adding pages at --max-pages.')
    if (result.leafCapped) log(`Stopped saving images and files at ${result.leafCapped}.`)
    for (const blocked of result.blockedHosts) {
      log(`Stopped crawling ${blocked.host}: ${blocked.reason}.`)
    }
    if (result.skipped.length > 0)
      log(`${result.skipped.length} URLs skipped; reasons in run.json.`)
    log(`Output: ${outDir}`)

    let ocrFailed = false
    if (options.ocr && !result.interrupted) {
      const { runOcr } = await import('./ocr.ts')
      try {
        await runOcr({ dir: outDir, log })
      } catch (error) {
        log(`OCR failed: ${error instanceof Error ? error.message : String(error)}`)
        ocrFailed = true
      }
    }
    process.exitCode = result.seedFailed || ocrFailed ? 1 : result.interrupted ? 130 : 0
  })

program
  .command('login')
  .description('open Chrome on a saved profile so you can sign in once')
  .argument('<url>', 'page to sign in on')
  .option('--profile <name>', 'profile to keep the session in', 'default')
  .action(async (url: string, options: { profile: string }) => {
    if (!normalizeUrl(url)) {
      log(`Not an http(s) URL: ${url}`)
      process.exit(2)
    }
    const { login } = await import('./fetch-browser.ts')
    await login(url, options.profile, log)
    log(`Saved. Crawl with: trawl ${url} --profile ${options.profile}`)
  })

program
  .command('extract')
  .description('extract from HTML files you saved yourself')
  .argument('<path...>', 'HTML files, or folders of them')
  .option('-o, --out <dir>', 'output directory')
  .option('--url <url>', 'the page address, when a single file does not record it')
  .action(async (paths: string[], options: { out?: string; url?: string }) => {
    const files: string[] = []
    for (const path of paths) {
      const info = await stat(path).catch(() => null)
      if (!info) {
        log(`No such file or folder: ${path}`)
        process.exit(2)
      }
      if (info.isDirectory()) {
        for (const entry of await readdir(path, { recursive: true })) {
          if (/\.html?$/i.test(entry)) files.push(join(path, entry))
        }
      } else if (/\.html?$/i.test(extname(path)) || options.url) {
        files.push(path)
      }
    }
    if (files.length === 0) {
      log('No .html files found.')
      process.exit(2)
    }
    const outDir = resolve(options.out ?? join('trawl-out', `extract-${stamp()}`))
    const result = await extractFiles({ files, outDir, url: options.url ?? null, log })
    log(
      `${result.pages} pages, ${result.failed} failed, ${result.tableRows} table rows. Output: ${outDir}`,
    )
    process.exitCode = result.failed > 0 ? 1 : 0
  })

program
  .command('ocr')
  .description('read the text in a finished crawl’s images, free and offline')
  .argument('<dir>', 'a trawl output directory')
  .addOption(
    new Option('--engine <engine>', 'Apple Vision, or tesseract')
      .choices(['auto', 'vision', 'tesseract'])
      .default('auto'),
  )
  .option('--lang <codes>', 'tesseract languages, e.g. eng or eng+fin', 'eng')
  .option('--limit <n>', 'at most this many images', integer(1))
  .action(async (dir: string, options) => {
    const info = await stat(dir).catch(() => null)
    if (!info?.isDirectory()) {
      log(info ? `Not a folder: ${dir}` : `No such folder: ${dir}`)
      process.exit(2)
    }
    const { findEngine, NO_ENGINE, runOcr } = await import('./ocr.ts')
    if (!(await findEngine(options.engine))) {
      log(
        options.engine === 'auto'
          ? NO_ENGINE
          : `OCR engine "${options.engine}" is not available here.`,
      )
      process.exit(2)
    }
    try {
      await runOcr({
        dir: resolve(dir),
        engine: options.engine,
        lang: options.lang,
        limit: options.limit,
        log,
      })
    } catch (error) {
      log(`OCR failed: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    }
  })

await program.parseAsync()
