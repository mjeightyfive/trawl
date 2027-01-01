#!/usr/bin/env node
import { mkdir, readdir, stat } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { Command, InvalidArgumentError, Option } from 'commander'
import { defaultCacheDir } from './cache.ts'
import { crawl, VERSION } from './crawl.ts'
import { extractFiles } from './extract-files.ts'
import { sleep } from './hosts.ts'
import { OutputFolderError } from './output.ts'
import { profileDir, profileRefusal } from './profiles.ts'
import type { Scope } from './types.ts'
import { normalizeUrl, parseKinds } from './url.ts'

/** Streams whose reader has gone away, as with a closed terminal or `| head -1`. */
const gone = new Set<NodeJS.WriteStream>()
for (const stream of [process.stdout, process.stderr]) {
  // Without a listener this error ends the process, and the run loses its report.
  stream.on('error', () => gone.add(stream))
}

/** Lines that wait because the reader of a pipe is slow, and how many it has taken. */
const held: string[] = []
let taken = 0

/** Hands stderr one line at a time, so `taken` shows whether a slow reader still reads. */
function writeHeld(): void {
  if (process.stderr.writableLength > 0) return
  const line = held.shift()
  if (line === undefined) return
  process.stderr.write(line, (error) => {
    if (error) return
    taken++
    writeHeld()
  })
}

const log = (line: string) => {
  if (gone.has(process.stderr)) return
  held.push(`${line}\n`)
  writeHeld()
}

/** How long a reader may take no line at all before the command ends without it. */
const READER_LIMIT_MS = 60_000

/** Whether a reader that is still there has not taken everything yet. */
const waiting = () =>
  (!gone.has(process.stdout) && process.stdout.writableLength > 0) ||
  (!gone.has(process.stderr) && held.length + process.stderr.writableLength > 0)

/** Waits until stdout and stderr have handed over what they hold, or nobody reads it. */
async function handedOver(): Promise<void> {
  let before = taken
  let since = Date.now()
  while (waiting()) {
    if (Date.now() - since > READER_LIMIT_MS) return
    await sleep(20)
    if (taken !== before) {
      before = taken
      since = Date.now()
    }
  }
}

function integer(min: number) {
  return (value: string) => {
    const number = Number(value)
    if (value.trim() === '' || !Number.isInteger(number) || number < min) {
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

/** Says what is wrong with the command, and exits before any work. */
function usageError(message: string): never {
  log(message)
  process.exit(2)
}

const refuseFolder = (error: unknown): never => {
  if (error instanceof OutputFolderError) usageError(error.message)
  throw error
}

/**
 * `trawl-out/<name>-<time>`, made here. A second run in the same second finds the name taken,
 * and gets a number after it.
 */
async function newFolder(name: string): Promise<string> {
  const base = resolve('trawl-out', `${name}-${stamp()}`)
  for (let n = 1; ; n++) {
    const dir = n === 1 ? base : `${base}-${n}`
    try {
      await mkdir(resolve('trawl-out'), { recursive: true })
      await mkdir(dir)
      return dir
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await isFolder(dir)))
        usageError(`Cannot make ${dir}: ${(error as Error).message}`)
    }
  }
}

const isFolder = (path: string) =>
  stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  )

/**
 * The first Ctrl-C lets the work in hand finish and writes the run; the second quits. A closed
 * terminal (SIGHUP) or a time limit (SIGTERM) stops the run like the first Ctrl-C. They never quit
 * at once, because a closing terminal can send its signal twice, and they do not count as a
 * Ctrl-C.
 */
function interruptible(finishing: string): { signal: AbortSignal; release: () => void } {
  const controller = new AbortController()
  let pressed = false
  const stop = () => {
    if (controller.signal.aborted) return
    log(`Stopping: finishing ${finishing}. Press Ctrl-C again to quit now.`)
    controller.abort()
  }
  const onSigint = () => {
    if (pressed) process.exit(130)
    pressed = true
    if (controller.signal.aborted) log('Still stopping. Press Ctrl-C again to quit now.')
    stop()
  }
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', stop)
  process.on('SIGHUP', stop)
  return {
    signal: controller.signal,
    release: () => {
      process.off('SIGINT', onSigint)
      // A stopped run is about to end, and a closing terminal's second signal may still come.
      if (controller.signal.aborted) return
      process.off('SIGTERM', stop)
      process.off('SIGHUP', stop)
    },
  }
}

const program = new Command()
  .name('trawl')
  .description('Crawl a site to a set depth and keep its text and data.')
  .version(VERSION)
  .showHelpAfterError()
  // An option after a subcommand's name is that subcommand's, even where the crawl has one
  // of the same name (login --profile, extract -o).
  .enablePositionalOptions()
  .exitOverride((error) => process.exit(error.exitCode === 0 ? 0 : 2))
  // Without this, "help" is read as a start page, because a crawl needs no command name.
  .helpCommand(true)
  .hook('preSubcommand', (crawlCommand, command) => {
    const early = crawlCommand.options.find(
      (option) => crawlCommand.getOptionValueSource(option.attributeName()) === 'cli',
    )
    if (early)
      usageError(`Write ${early.flags} after "${command.name()}"; before it, trawl ignores it.`)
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
    if (options.ocr) {
      const { findEngine, NO_ENGINE } = await import('./ocr.ts')
      if (!(await findEngine('auto'))) {
        log(NO_ENGINE)
        process.exit(2)
      }
    }
    const outDir = options.out ? resolve(options.out) : await newFolder(firstHost)
    const interrupt = interruptible('requests in flight')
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
    }).catch(refuseFolder)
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
      log(
        `${result.skipped.length} URLs skipped${result.reportLost ? '' : '; reasons in run.json'}.`,
      )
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
    const failed = result.seedFailed || result.reportLost || ocrFailed
    process.exitCode = failed ? 1 : result.interrupted ? 130 : 0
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
    try {
      profileDir(options.profile)
    } catch (error) {
      usageError((error as Error).message)
    }
    const { login } = await import('./fetch-browser.ts')
    try {
      await login(url, options.profile, log)
    } catch (error) {
      // The message goes on for many lines. Of these, the last one Chrome wrote itself says why.
      const lines = String((error as Error).message).split('\n')
      const said = lines.map((line) => /^\[pid=\d+\]\[err\] (.+)/.exec(line)?.[1]).findLast(Boolean)
      log(`Sign-in failed: ${lines[0]}${said ? ` (${said})` : ''}`)
      process.exitCode = 1
      return
    }
    log(`Saved. Crawl with: trawl ${url} --profile ${options.profile}`)
  })

program
  .command('extract')
  .description('extract from HTML files you saved yourself')
  .argument('<path...>', 'HTML files, or folders of them')
  .option('-o, --out <dir>', 'output directory')
  .option('--url <url>', 'the page address, when a single file does not record it')
  .action(async (paths: string[], options: { out?: string; url?: string }) => {
    if (options.url !== undefined && !normalizeUrl(options.url))
      usageError(`Not an http(s) URL: ${options.url}`)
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
    if (options.url && files.length > 1)
      usageError(`--url gives the address of one file, and ${files.length} were found.`)
    const outDir = options.out ? resolve(options.out) : await newFolder('extract')
    const interrupt = interruptible('the file being read')
    const result = await extractFiles({
      files,
      outDir,
      url: options.url ?? null,
      signal: interrupt.signal,
      log,
    }).catch(refuseFolder)
    interrupt.release()
    log(
      `${result.pages} pages, ${result.failed} failed, ${result.tableRows} table rows. Output: ${outDir}`,
    )
    process.exitCode = result.failed > 0 || result.reportLost ? 1 : result.interrupted ? 130 : 0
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
// On a pipe, exiting drops the lines that its reader has not taken yet.
await handedOver()
// A Chrome that would not close must not keep the command open; Playwright ends it as this
// process exits.
process.exit()
