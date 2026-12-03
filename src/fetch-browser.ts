import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type BrowserContext, chromium, type Page } from 'playwright-core'
import type { AddressGuard } from './address.ts'
import { TRAWL_USER_AGENT } from './crawl.ts'
import { profileDir, recordSite } from './profiles.ts'
import type { Renderer, RenderResult, Screenshot } from './renderer.ts'

const MAX_SHOTS_PER_PAGE = 20

/** How long one chart screenshot may take before it is skipped. */
const SHOT_TIMEOUT_MS = 5_000

/** Bound page interaction even when a page creates disclosures as they are opened. */
const MAX_DISCLOSURES_PER_PAGE = 100
const DISCLOSURE_PASSES = 2
const DISCLOSURE_SETTLE_MS = 150

/** After opening sections, how long to wait for content they load as they come into view. */
const LAZY_WAIT_MS = 8_000
const LAZY_POLL_MS = 250
const SCROLL_STEPS_MAX = 60
const SCROLL_STEP_PAUSE_MS = 100
/** What a section shows while its content is still on the way. */
const LOADING_SELECTOR =
  ':is(main, article) :is(.animate-pulse, [aria-busy="true"], [data-loading="true"])'

let chromeOwnAgent: Promise<string> | null = null

/** This Chrome's own User-Agent, read once per process from a short-lived browser. */
function chromeOwnUserAgent(): Promise<string> {
  chromeOwnAgent ??= (async () => {
    const executablePath = process.env.TRAWL_CHROME
    const browser = await chromium.launch({
      ...(executablePath ? { executablePath } : { channel: 'chrome' }),
      headless: true,
    })
    try {
      const page = await browser.newPage()
      try {
        return await page.evaluate(() => navigator.userAgent)
      } finally {
        await page.close()
      }
    } finally {
      await browser.close()
    }
  })().catch((error: unknown) => {
    // A failed launch is not cached, so a later renderer in the same process tries again.
    chromeOwnAgent = null
    throw error
  })
  return chromeOwnAgent
}

/**
 * Your installed Chrome, with its own profile directory. Chrome 136+ will not take remote
 * control of the default profile, and a separate one keeps your everyday sessions out of it.
 * Set TRAWL_CHROME to a browser binary to use something else.
 */
async function launch(
  userDataDir: string,
  headless: boolean,
  serviceWorkers: 'allow' | 'block',
  userAgent?: string | null,
): Promise<BrowserContext> {
  const executablePath = process.env.TRAWL_CHROME
  return chromium.launchPersistentContext(userDataDir, {
    ...(executablePath ? { executablePath } : { channel: 'chrome' }),
    ...(userAgent ? { userAgent } : {}),
    headless,
    serviceWorkers,
    viewport: { width: 1280, height: 900 },
  })
}

/**
 * Opens visible main-content disclosures so client-rendered sections are mounted before the
 * HTML is read. Each node is clicked once, with two passes for one nested level; navigation,
 * forms, popups, hidden UI and table controls are never activated. A closed button inside a
 * heading counts, because accordion libraries add `aria-controls` only after mounting.
 */
async function expandDisclosures(page: Page): Promise<void> {
  await page
    .evaluate(
      async ({ limit, passes, settleMs }) => {
        const seen = new WeakSet<Element>()
        const excluded =
          'nav, header, footer, aside, form, table, a, [role="link"], [role="navigation"], [role="banner"], [role="contentinfo"], [role="dialog"], [aria-haspopup], [role="combobox"], [role="tab"], [aria-hidden="true"], [hidden], [inert]'
        const visible = (element: HTMLElement) =>
          element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden'
        let opened = 0

        for (let pass = 0; pass < passes && opened < limit; pass++) {
          let openedThisPass = 0
          for (const details of document.querySelectorAll<HTMLDetailsElement>(
            ':is(main, article) details:not([open])',
          )) {
            if (seen.has(details) || details.closest(excluded) || !visible(details)) {
              continue
            }
            seen.add(details)
            details.open = true
            opened++
            openedThisPass++
            if (opened === limit) break
          }

          if (opened < limit) {
            for (const trigger of document.querySelectorAll(
              ':is(main, article) [aria-expanded="false"]',
            )) {
              if (!(trigger instanceof HTMLElement)) continue
              const heading = trigger.closest('h1, h2, h3, h4, h5, h6')
              const eligible =
                (trigger.dataset.state === 'closed' && trigger.matches('h1, h2, h3, h4, h5, h6')) ||
                (trigger.hasAttribute('aria-controls') &&
                  trigger.matches('button, [role="button"]')) ||
                (trigger.dataset.state === 'closed' &&
                  trigger.matches('button, [role="button"]') &&
                  heading !== null &&
                  heading !== trigger &&
                  !heading.hasAttribute('aria-expanded'))
              if (
                !eligible ||
                seen.has(trigger) ||
                trigger.closest(excluded) ||
                trigger.matches(':disabled, [aria-disabled="true"]') ||
                !visible(trigger)
              ) {
                continue
              }
              seen.add(trigger)
              try {
                trigger.click()
              } catch {
                continue
              }
              opened++
              openedThisPass++
              if (opened === limit) break
            }
          }

          if (openedThisPass === 0) break
          await new Promise<void>((resolve) => setTimeout(resolve, settleMs))
        }
      },
      {
        limit: MAX_DISCLOSURES_PER_PAGE,
        passes: DISCLOSURE_PASSES,
        settleMs: DISCLOSURE_SETTLE_MS,
      },
    )
    .catch(() => {})
}

/**
 * Scrolls the page so sections opened above load as they enter view, then waits until their
 * placeholders are gone. Returns a note when they are still loading at the time limit.
 */
async function settleExpanded(page: Page): Promise<string | null> {
  try {
    await page.evaluate(
      async ({ stepsMax, pauseMs }) => {
        const distance = Math.max(1, Math.floor(window.innerHeight * 0.9))
        let y = 0
        for (let step = 0; step < stepsMax; step++) {
          const limit = Math.max(0, document.documentElement.scrollHeight - window.innerHeight)
          if (y >= limit) break
          y = Math.min(y + distance, limit)
          window.scrollTo(0, y)
          await new Promise<void>((resolve) => setTimeout(resolve, pauseMs))
        }
        window.scrollTo(0, 0)
      },
      { stepsMax: SCROLL_STEPS_MAX, pauseMs: SCROLL_STEP_PAUSE_MS },
    )
  } catch {
    return null
  }

  const started = Date.now()
  let zeros = 0
  let visible = 0
  while (Date.now() - started < LAZY_WAIT_MS) {
    visible = await page.evaluate((selector) => {
      let count = 0
      for (const el of document.querySelectorAll(selector)) {
        if (el.getClientRects().length > 0) count += 1
      }
      return count
    }, LOADING_SELECTOR)
    if (visible === 0) {
      zeros += 1
      if (zeros >= 2) return null
    } else {
      zeros = 0
    }
    if (Date.now() - started >= LAZY_WAIT_MS) break
    await new Promise<void>((resolve) => setTimeout(resolve, LAZY_POLL_MS))
  }
  if (visible === 0) return null
  const seconds = LAZY_WAIT_MS / 1000
  return `Some opened sections were still loading after ${seconds} s; their content may be missing.`
}

export async function openRenderer(options: {
  profile: string | null
  headless: boolean
  /** Navigation timeout for each page, from --timeout. */
  timeoutMs: number
  /** Aborts every request the run's address check refuses; null or left out, none. */
  addresses?: AddressGuard | null
  /**
   * Replaces Chrome's User-Agent, from `--user-agent`. Left out, an anonymous crawl adds the
   * trawl token to Chrome's own string; a profile keeps Chrome's own.
   */
  userAgent?: string | null
}): Promise<Renderer> {
  const temporary = options.profile ? null : await mkdtemp(join(tmpdir(), 'trawl-chrome-'))
  const userDataDir = options.profile ? profileDir(options.profile) : (temporary as string)
  const contextUserAgent =
    options.userAgent ||
    (options.profile ? null : `${await chromeOwnUserAgent()} ${TRAWL_USER_AGENT}`)
  // No crawled page may leave a worker in the profile, or reach the network around the route.
  const context = await launch(userDataDir, options.headless, 'block', contextUserAgent)
  const guard = options.addresses
  if (guard) {
    // Every request a page makes, its own address checked just before Chrome connects. Chrome
    // resolves names itself, so this is a check, not a pin. Routing turns off Chrome's HTTP
    // cache; --allow-private leaves it on.
    await context.route('**/*', async (route) => {
      const url = route.request().url()
      const refused = /^https?:/i.test(url) ? await guard.refusal(url) : null
      // The page may close while the name resolves; then there is nothing left to answer.
      await (refused ? route.abort('blockedbyclient') : route.continue()).catch(() => {})
    })
  }

  // The User-Agent this context sends, read once so a run can record it.
  let userAgent = ''
  try {
    const probe = await context.newPage()
    try {
      userAgent = await probe.evaluate(() => navigator.userAgent)
    } finally {
      await probe.close()
    }
  } catch {}

  return {
    userAgent,

    async render(url, { screenshots }): Promise<RenderResult> {
      const page = await context.newPage()
      try {
        const response = await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: options.timeoutMs,
        })
        await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {})
        await expandDisclosures(page)
        const notes: string[] = []
        const pending = await settleExpanded(page)
        if (pending) notes.push(pending)
        const html = await page.content()
        const shots: Screenshot[] = []
        if (screenshots) {
          for (const handle of await page.$$('canvas, svg')) {
            if (shots.length >= MAX_SHOTS_PER_PAGE) break
            // One chart that detaches or stalls must not cost the page its HTML.
            try {
              const box = await handle.boundingBox()
              if (!box) continue
              const info = await handle.evaluate((el) => ({
                tag: el.tagName.toLowerCase(),
                named: Boolean(
                  el.getAttribute('aria-label') ||
                    el.getAttribute('aria-labelledby') ||
                    el.querySelector(':scope > title'),
                ),
                hidden: el.closest('[aria-hidden="true"]') !== null,
                nested: el.parentElement?.closest('svg') !== null,
                label: el.getAttribute('aria-label') ?? '',
              }))
              if (info.hidden || info.nested) continue
              const big =
                info.tag === 'canvas'
                  ? box.width >= 200 && box.height >= 150
                  : box.width >= 300 && box.height >= 150
              // A labelled SVG already gave its value to the extractor; only unlabelled charts need eyes.
              if (!big || (info.tag === 'svg' && info.named)) continue
              shots.push({
                kind: info.tag === 'canvas' ? 'canvas' : 'svg',
                png: await handle.screenshot({ timeout: SHOT_TIMEOUT_MS }),
                width: Math.round(box.width),
                height: Math.round(box.height),
                label: info.label,
              })
            } catch (error) {
              const reason = error instanceof Error ? error.message.split('\n')[0] : String(error)
              notes.push(`A chart screenshot failed and was skipped: ${reason}`)
            }
          }
        }
        return {
          status: response?.status() ?? 200,
          finalUrl: page.url(),
          html,
          screenshots: shots,
          headers: response?.headers() ?? {},
          notes,
        }
      } finally {
        await page.close()
      }
    },

    async fetchText(url) {
      const page = await context.newPage()
      try {
        const response = await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: options.timeoutMs,
        })
        return { status: response?.status() ?? 0, text: (await response?.text()) ?? '' }
      } catch {
        return { status: 0, text: '' }
      } finally {
        await page.close()
      }
    },

    async fetchBytes(url) {
      // Chrome's own network stack (its TLS, HTTP/2, Client Hints and cookies), paused at the
      // response stage so redirects and attachments come back raw without following a hop.
      const page = await context.newPage()
      const cdp = await context.newCDPSession(page)
      await cdp.send('Fetch.enable', {
        patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Response' }],
      })
      const state: {
        result: { status: number; headers: Record<string, string>; body: Buffer } | null
        settled: Promise<void> | null
      } = { result: null, settled: null }
      cdp.on('Fetch.requestPaused', (event) => {
        if (state.settled) return
        const settled = (async () => {
          try {
            if (event.responseErrorReason) {
              throw new Error(`Chrome download failed: ${event.responseErrorReason}`)
            }
            const status = event.responseStatusCode
            if (status === undefined) {
              throw new Error('Chrome paused the download before receiving a response')
            }
            const headers: Record<string, string> = {}
            for (const entry of event.responseHeaders ?? []) {
              headers[entry.name.toLowerCase()] = entry.value
            }
            let body: Buffer = Buffer.alloc(0)
            const redirect =
              [301, 302, 303, 307, 308].includes(status) && headers.location !== undefined
            if (!redirect) {
              const raw = await cdp.send('Fetch.getResponseBody', {
                requestId: event.requestId,
              })
              body = Buffer.from(raw.body, raw.base64Encoded ? 'base64' : 'utf8')
            }
            state.result = { status, headers, body }
          } finally {
            await cdp
              .send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Aborted' })
              .catch(() => {})
          }
        })()
        state.settled = settled
        // The navigation does not settle until failRequest above; handle a rejection now, then
        // rethrow it at the awaited synchronization point below.
        void settled.catch(() => {})
      })
      try {
        let gotoError: unknown = null
        await page
          .goto(url, { waitUntil: 'commit', timeout: options.timeoutMs })
          .catch((error: unknown) => {
            gotoError = error
          })
        // getResponseBody can still be pending after navigation times out. Closing the page in
        // finally cancels it; awaiting it here would turn --timeout into an unbounded wait.
        if (gotoError instanceof Error && gotoError.name === 'TimeoutError') throw gotoError
        const settled = state.settled
        if (!settled) throw gotoError ?? new Error(`Failed to fetch ${url}`)
        await settled
        if (!state.result) throw gotoError ?? new Error(`Failed to fetch ${url}`)
        return state.result
      } finally {
        await page.close()
      }
    },

    async close() {
      await context.close()
      if (temporary) await rm(temporary, { recursive: true, force: true })
    },
  }
}

/** Open a visible Chrome on a saved profile and wait until you close it. */
export async function login(url: string, profile: string, log: (line: string) => void) {
  await recordSite(profile, url)
  const context = await launch(profileDir(profile), false, 'allow')
  const page = context.pages()[0] ?? (await context.newPage())
  await page.goto(url)
  log(`Sign in in the Chrome window, then close it. Profile "${profile}" keeps the session.`)
  await new Promise<void>((resolve) => context.on('close', () => resolve()))
}
