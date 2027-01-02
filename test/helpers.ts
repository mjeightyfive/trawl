import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import type { CrawlOptions } from '../src/crawl.ts'
import { parseKinds } from '../src/url.ts'

const temporary: string[] = []

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** Whether a binary is on PATH. */
export function hasBinary(binary: string): boolean {
  try {
    execFileSync('/usr/bin/which', [binary], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Google Chrome: `TRAWL_CHROME`, the macOS app, or `google-chrome` on PATH (Linux). */
export function hasChrome(): boolean {
  return (
    Boolean(process.env.TRAWL_CHROME) ||
    existsSync('/Applications/Google Chrome.app') ||
    hasBinary('google-chrome') ||
    hasBinary('google-chrome-stable')
  )
}

/**
 * Whether a tool the tests need is here. TRAWL_REQUIRE (comma-separated: chrome, vision,
 * tesseract, pdftotext) turns a missing tool into a failure instead of a skipped test, for CI.
 */
export function available(tool: string, present: boolean): boolean {
  const required = (process.env.TRAWL_REQUIRE ?? '').split(',').map((name) => name.trim())
  if (!present && required.includes(tool)) {
    throw new Error(`TRAWL_REQUIRE lists ${tool}, but it is not available here`)
  }
  return present
}

export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'trawl-test-'))
  temporary.push(dir)
  return dir
}

/** Fast, offline defaults: no delay, no cache, short backoff, and no browser unless given one. */
export async function options(
  overrides: Partial<CrawlOptions> & { seeds: string[] },
): Promise<CrawlOptions> {
  return {
    level: 0,
    exclude: parseKinds('media'),
    skip: [],
    scope: 'host',
    maxPages: 500,
    browser: false,
    profile: null,
    delayMs: 0,
    concurrency: 4,
    refresh: false,
    ignoreRobots: false,
    outDir: await tempDir(),
    userAgent: 'test-agent/0',
    timeoutMs: 10_000,
    maxPageBytes: 5 * 1024 * 1024,
    maxFileBytes: 5 * 1024 * 1024,
    maxFiles: 2000,
    maxBytes: 2 * 1024 ** 3,
    cacheDir: null,
    cacheMaxBytes: 5 * 1024 ** 3,
    screenshots: false,
    backoffMs: 50,
    maxRetryAfterMs: 5_000,
    attempts: 4,
    renderer: () => Promise.reject(new Error('no browser in this test')),
    log: () => {},
    ...overrides,
  }
}

export async function jsonl<T = Record<string, unknown>>(path: string): Promise<T[]> {
  const text = await readFile(path, 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T)
}

/** How many times longer `big` takes than `small`: the best of a few turns, so a busy machine adds little. */
export function timesLonger(big: () => void, small: () => void): number {
  const best = { big: Infinity, small: Infinity }
  for (let turn = 0; turn < 5; turn++) {
    for (const [name, work] of [
      ['big', big],
      ['small', small],
    ] as const) {
      const start = performance.now()
      work()
      best[name] = Math.min(best[name], performance.now() - start)
    }
  }
  return best.big / best.small
}

/** A file's com.apple.quarantine value, or null when it has none or xattr is not here. */
export function quarantineOf(path: string): string | null {
  try {
    return execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}
