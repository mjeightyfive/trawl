import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type BrowserContext,
  type CDPSession,
  chromium,
  type Page,
  type Response,
} from 'playwright-core'
import type { AddressGuard } from './address.ts'
import { charactersOf, headerCharset, isUnnamedUtf8, rereadAsUtf8 } from './charset.ts'
import { TRAWL_USER_AGENT } from './crawl.ts'
import { REDIRECT_STATUSES } from './fetch-http.ts'
import { sleep } from './hosts.ts'
import { profileDir, recordSite, stopPreloading } from './profiles.ts'
import {
  BrokenFileError,
  type BytesOptions,
  type FetchedBytes,
  limitFor,
  NO_CHROME,
  type Renderer,
  type RenderOptions,
  type RenderResult,
  type Screenshot,
} from './renderer.ts'
import { kindOfContentType, kindOfUrl } from './url.ts'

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

/** How long a loaded page may take to be opened up, read and photographed before it fails. */
const READ_LIMIT_MS = 150_000

/** After a page was kept from leaving, how long Chrome gets to say that it had loaded by then. */
const HELD_SETTLE_MS = 500

/** How long Chrome may take to hand over the bytes of a page that it has already loaded. */
const PAGE_BYTES_LIMIT_MS = 5_000

/** How long a tab may take to close before trawl goes on without it. */
const TAB_CLOSE_LIMIT_MS = 5_000

/** The same for Chrome. It is longer, because Chrome still saves the cookies of a profile. */
const CHROME_CLOSE_LIMIT_MS = 15_000

/**
 * Chrome for a crawl. Signals are left to trawl: Playwright's own handlers would close Chrome on
 * the first Ctrl-C and end the process before `run.json` is written.
 */
const CRAWL_LAUNCH = {
  handleSIGINT: false,
  handleSIGTERM: false,
  handleSIGHUP: false,
} as const

/** Settles as `work` does, or rejects after `ms`. The work itself is not stopped. */
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

/** The error of a Chrome that did not start. A missing one says what to do about it. */
function startError(error: unknown): unknown {
  if (!/executable doesn't exist|distribution '.+' is not found/i.test(String(error))) return error
  return new Error(`${NO_CHROME}. Install it, or set TRAWL_CHROME to a browser binary.`)
}

let chromeOwnAgent: Promise<string> | null = null

/** This Chrome's own User-Agent, read once per process from a short-lived browser. */
function chromeOwnUserAgent(): Promise<string> {
  chromeOwnAgent ??= (async () => {
    const executablePath = process.env.TRAWL_CHROME
    const browser = await chromium.launch({
      ...CRAWL_LAUNCH,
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
    throw startError(error)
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
  options: Parameters<typeof chromium.launchPersistentContext>[1],
): Promise<BrowserContext> {
  const executablePath = process.env.TRAWL_CHROME
  return chromium
    .launchPersistentContext(userDataDir, {
      ...(executablePath ? { executablePath } : { channel: 'chrome' }),
      viewport: { width: 1280, height: 900 },
      ...options,
    })
    .catch((error: unknown) => {
      throw startError(error)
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

/** How much of a body one read asks Chrome for. */
const READ_PIECE_BYTES = 1024 * 1024

/**
 * A paused response's body, unpacked, read in pieces up to `maxBytes`. Asking for it whole would
 * bring all of it into memory, and Node cannot hold the text of one over about 384 MB.
 */
async function readBody(
  cdp: CDPSession,
  requestId: string,
  maxBytes: number,
): Promise<{ body: Buffer; truncated: boolean }> {
  const { stream } = await cdp.send('Fetch.takeResponseBodyAsStream', { requestId })
  const pieces: Buffer[] = []
  let total = 0
  let eof = false
  while (!eof && total <= maxBytes) {
    const piece = await cdp.send('IO.read', { handle: stream, size: READ_PIECE_BYTES })
    const bytes = Buffer.from(piece.data, piece.base64Encoded ? 'base64' : 'utf8')
    pieces.push(bytes)
    total += bytes.byteLength
    eof = piece.eof
  }
  await cdp.send('IO.close', { handle: stream }).catch(() => {})
  return { body: Buffer.concat(pieces).subarray(0, maxBytes), truncated: total > maxBytes }
}

/** What `Fetch.requestPaused` reports about an answer, once Chrome has its headers. */
interface PausedAnswer {
  requestId: string
  responseStatusCode?: number
  responseHeaders?: { name: string; value: string }[]
}

const headersOf = (answer: PausedAnswer): Record<string, string> =>
  Object.fromEntries(
    (answer.responseHeaders ?? []).map(({ name, value }) => [name.toLowerCase(), value]),
  )

const isRedirect = (status: number, headers: Record<string, string>) =>
  REDIRECT_STATUSES.has(status) && headers.location !== undefined

/** The body of a paused answer that is not a redirect, or an error when it broke off. */
async function readFile(
  cdp: CDPSession,
  answer: PausedAnswer,
  { maxBytes, shouldAbort }: BytesOptions,
): Promise<FetchedBytes> {
  const status = answer.responseStatusCode ?? 0
  const headers = headersOf(answer)
  // An error page is read whatever its kind, because it may be a bot check.
  if (status < 400 && shouldAbort?.(headers['content-type'] ?? '')) {
    return { status, headers, body: Buffer.alloc(0) }
  }
  const limit = limitFor(maxBytes, headers['content-type'] ?? '')
  const read = await readBody(cdp, answer.requestId, limit)
  // Chrome ends a broken body without an error, so its length is the only sign. The header
  // counts compressed bytes and Chrome hands over unpacked ones, so a compressed body cannot be
  // compared. Beside Transfer-Encoding, HTTP gives the length no meaning.
  // An error page is kept as far as it came: its status says whether to wait or stop.
  const comparable = status < 400 && !headers['content-encoding'] && !headers['transfer-encoding']
  const expected = comparable ? Number(headers['content-length']) : NaN
  if (!read.truncated && read.body.byteLength < expected) {
    throw new Error(`the connection closed after ${read.body.byteLength} of ${expected} bytes`)
  }
  return { status, headers, ...read }
}

/** What the steps of one page load came to, filled in by `watchPage`. */
interface Steps {
  status: number | null
  headers: Record<string, string>
  redirect: string | null
  /** The page itself moved on, by a script or a `<meta>` tag. */
  byPage: boolean
  file: Promise<FetchedBytes> | null
}

/**
 * Watches the page's own document, not its frames. Its first answer is paused: a redirect is
 * noted and not followed, a file is read, and a page is let through. After that the page may not
 * leave: a script or a `<meta>` tag that moves it to another address is noted, and stays put. One
 * that starts a download is only stopped. `held` is called each time that happens.
 *
 * Everything else the page loads goes on, but each request of it passes `refused` first, because
 * the route in `openRenderer` sees only the address a request starts from. Chrome does not mark
 * every redirect as one, so none is taken for a first request here.
 */
async function watchPage(
  cdp: CDPSession,
  { file, stay }: RenderOptions,
  refused: (url: string) => Promise<boolean>,
  held: () => void,
): Promise<Steps> {
  const steps: Steps = {
    status: null,
    headers: {},
    redirect: null,
    byPage: false,
    file: null,
  }
  const { frameTree } = await cdp.send('Page.getFrameTree')
  const stop = (requestId: string) =>
    cdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {})
  cdp.on('Fetch.requestPaused', (event) => {
    const { requestId } = event
    const go = () => void cdp.send('Fetch.continueRequest', { requestId }).catch(() => {})
    if (event.frameId !== frameTree.frame.id || event.resourceType !== 'Document') {
      return void refused(event.request.url).then((no) => (no ? stop(requestId) : go()))
    }
    if (steps.status !== null) {
      // A form that sends data cannot be repeated as a plain request, so it is only refused. An
      // error page is read where it is, as over HTTP: it may be a bot check that moves on.
      const { method, url, urlFragment = '' } = event.request
      const download = kindOfUrl(url) !== 'page'
      if (method === 'GET' && !stay && !download && steps.status < 400 && !steps.redirect) {
        steps.redirect = url + urlFragment
        steps.byPage = true
      }
      held()
      return void stop(requestId)
    }
    if (event.responseStatusCode === undefined) return go()
    steps.status = event.responseStatusCode
    steps.headers = headersOf(event)
    if (isRedirect(steps.status, steps.headers)) {
      const location = steps.headers.location ?? ''
      // As in a browser, a redirect without a fragment keeps the one of the address it came from.
      const fragment = location.includes('#') ? '' : (event.request.urlFragment ?? '')
      steps.redirect = location + fragment
      return void stop(requestId)
    }
    const attached = /^\s*attachment/i.test(steps.headers['content-disposition'] ?? '')
    const page = kindOfContentType(steps.headers['content-type'] ?? '') === 'page'
    if (!file || steps.status >= 400 || (page && !attached)) return go()
    steps.file = readFile(cdp, event, file).finally(() => stop(requestId))
    // The load ends only at `stop`, so a failed read is handled there and thrown again later.
    steps.file.catch(() => {})
  })
  await cdp.send('Fetch.enable', {
    patterns: [
      { urlPattern: '*', requestStage: 'Request' },
      { urlPattern: '*', resourceType: 'Document', requestStage: 'Response' },
    ],
  })
  return steps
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
  /** Replaces READ_LIMIT_MS, for tests. */
  readLimitMs?: number
}): Promise<Renderer> {
  const temporary = options.profile ? null : await mkdtemp(join(tmpdir(), 'trawl-chrome-'))
  const userDataDir = options.profile ? profileDir(options.profile) : (temporary as string)
  const contextUserAgent =
    options.userAgent ||
    (options.profile ? null : `${await chromeOwnUserAgent()} ${TRAWL_USER_AGENT}`)
  await stopPreloading(userDataDir)
  // No crawled page may leave a worker in the profile, or reach the network around the route.
  // A download that Playwright accepts can keep Chrome from closing, and `fetchBytes` needs none.
  const context = await launch(userDataDir, {
    ...CRAWL_LAUNCH,
    acceptDownloads: false,
    headless: options.headless,
    serviceWorkers: 'block',
    ...(contextUserAgent ? { userAgent: contextUserAgent } : {}),
  })
  let closed = false
  context.on('close', () => {
    closed = true
  })
  /**
   * Settles as `work` does, or rejects when Chrome is gone: what trawl waits for from a Chrome
   * that died may never settle. It stops listening then, so that no body is kept until the end.
   */
  const whileOpen = async <T>(work: Promise<T>): Promise<T> => {
    let gone = () => {}
    const end = new Promise<never>((_, reject) => {
      gone = () => reject(new Error('Chrome closed before the file was read'))
      if (closed) gone()
      else context.on('close', gone)
    })
    try {
      return await Promise.race([work, end])
    } finally {
      context.off('close', gone)
    }
  }
  const guard = options.addresses
  const refusedAddress = async (url: string): Promise<boolean> =>
    guard != null && /^https?:/i.test(url) && (await guard.refusal(url)) !== null
  /** The tabs trawl opened. Any other tab was opened by a page: trawl closes it on sight. */
  const own = new Set<Page>()
  // Every request a page makes: refused from a tab a page opened, and, with a guard, its address
  // checked just before Chrome connects. Chrome resolves names itself, so this is a check, not a
  // pin. A page that writes into its new tab at once can still get a request out before trawl
  // sees that tab. Routing turns off Chrome's HTTP cache.
  await context.route('**/*', async (route) => {
    const request = route.request()
    let page: Page | null = null
    try {
      page = request.frame().page()
    } catch {
      // Playwright has no frame yet for the first request of a tab that a page opened.
    }
    const url = request.url()
    const refused = !page || !own.has(page) || (await refusedAddress(url))
    // The page may close while the name resolves; then there is nothing left to answer.
    await (refused ? route.abort('blockedbyclient') : route.continue()).catch(() => {})
  })
  if (guard) {
    // The route above does not see WebSockets.
    await context.routeWebSocket('**/*', async (socket) => {
      const refused = await refusedAddress(socket.url().replace(/^ws/i, 'http'))
      if (refused) await socket.close()
      else socket.connectToServer()
    })
  }
  const closePage = async (page: Page): Promise<void> => {
    await within(TAB_CLOSE_LIMIT_MS, 'closing a tab', page.close()).catch(() => {})
    own.delete(page)
  }
  const openPage = async (): Promise<{ page: Page; cdp: CDPSession }> => {
    const page = await within(options.timeoutMs, 'opening a tab', context.newPage())
    own.add(page)
    page.on('popup', (popup) => void popup.close().catch(() => {}))
    try {
      const session = context.newCDPSession(page)
      return { page, cdp: await within(options.timeoutMs, 'opening a tab', session) }
    } catch (error) {
      await closePage(page)
      throw error
    }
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

  /**
   * The characters of a UTF-8 page that Chrome read as windows-1252, as it does when the page names
   * no set, and null for any other page. Null too when its bytes cannot be had: Chrome gave those
   * of a page of 14 MB, and had dropped those of one of 16 MB. It also drops them when a script puts
   * a page of its own, from a `blob:` address, in the place of this one.
   */
  const misreadCharacters = async (
    page: Page,
    steps: Steps,
    response: Response,
  ): Promise<Set<string> | null> => {
    if (headerCharset(steps.headers['content-type'] ?? '')) return null
    try {
      const set = await page.evaluate(() => document.characterSet)
      if (set !== 'windows-1252') return null
      const reading = whileOpen(response.body())
      const body = await within(PAGE_BYTES_LIMIT_MS, 'reading the bytes of the page', reading)
      return isUnnamedUtf8(body) ? charactersOf(body) : null
    } catch {
      return null
    }
  }

  const readPage = async (
    page: Page,
    screenshots: boolean,
    misread: () => Promise<Set<string> | null>,
  ) => {
    await expandDisclosures(page)
    const notes: string[] = []
    const pending = await settleExpanded(page)
    if (pending) notes.push(pending)
    const given = await page.content()
    const held = await misread()
    const right = (text: string) => (held ? rereadAsUtf8(text, held) : text)
    const html = right(given)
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
            label: right(info.label),
          })
        } catch (error) {
          const reason = error instanceof Error ? error.message.split('\n')[0] : String(error)
          notes.push(`A chart screenshot failed and was skipped: ${reason}`)
        }
      }
    }
    return { finalUrl: page.url(), html, screenshots: shots, notes }
  }

  return {
    userAgent,
    closed: () => closed,

    async render(url, load): Promise<RenderResult> {
      const { page, cdp } = await openPage()
      try {
        let hold = () => {}
        const held = new Promise<void>((resolve) => {
          hold = resolve
        })
        const steps = await within(
          options.timeoutMs,
          'opening a tab',
          watchPage(cdp, load, refusedAddress, () => hold()),
        )
        const loading = page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: options.timeoutMs,
        })
        // Chrome stops reading a page that starts to leave, so one that is held while it loads
        // would never count as loaded. What it has by then is all there will be.
        const cut = held.then(async () => {
          if (!steps.redirect) await sleep(HELD_SETTLE_MS)
          return 'cut' as const
        })
        const loaded = await Promise.race([loading, cut]).catch((error: unknown) => {
          // Chrome gives an error for an answer it does not show: a step trawl stopped, or an
          // error status without a body.
          const { status } = steps
          if (steps.redirect || steps.file || (status !== null && status >= 400)) return null
          throw error
        })
        loading.catch(() => {})
        const answer = {
          status: steps.status ?? 200,
          finalUrl: url,
          html: '',
          screenshots: [],
          headers: steps.headers,
        }
        if (steps.file) {
          const reading = within(options.timeoutMs, 'reading the file', whileOpen(steps.file))
          const file = await reading.catch((error: unknown) => {
            throw new BrokenFileError(error instanceof Error ? error.message : String(error))
          })
          return { ...answer, file }
        }
        if (!steps.redirect && loaded && loaded !== 'cut') {
          const quiet = page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {})
          await Promise.race([quiet, held.then(() => (steps.redirect ? undefined : quiet))])
        }
        if (steps.redirect) {
          return { ...answer, redirect: steps.redirect, byPage: steps.byPage }
        }
        if (!loaded) return answer
        // Playwright gives code that runs in the page no time limit of its own.
        const read = await within(
          options.readLimitMs ?? READ_LIMIT_MS,
          'reading the page',
          readPage(page, load.screenshots, async () =>
            loaded === 'cut' ? null : misreadCharacters(page, steps, loaded),
          ),
        )
        if (loaded === 'cut') {
          read.notes.push(
            'The page moved on while it was loading; what came after that is missing.',
          )
        }
        return { ...answer, ...read }
      } finally {
        await closePage(page)
      }
    },

    async fetchBytes(url, limits) {
      // Chrome's own network stack (its TLS, HTTP/2, Client Hints and cookies), paused at the
      // response stage so redirects and attachments come back raw without following a hop.
      const { page, cdp } = await openPage()
      const state: {
        result: FetchedBytes | null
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
            const headers = headersOf(event)
            state.result = isRedirect(status, headers)
              ? { status, headers, body: Buffer.alloc(0) }
              : await readFile(cdp, event, limits)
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
        const watching = cdp.send('Fetch.enable', {
          patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Response' }],
        })
        await within(options.timeoutMs, 'opening a tab', watching)
        let gotoError: unknown = null
        await page
          .goto(url, { waitUntil: 'commit', timeout: options.timeoutMs })
          .catch((error: unknown) => {
            gotoError = error
          })
        // Reading the body can still be pending after navigation times out. Closing the page in
        // finally cancels it; awaiting it here would turn --timeout into an unbounded wait.
        if (gotoError instanceof Error && gotoError.name === 'TimeoutError') throw gotoError
        const settled = state.settled
        if (!settled) throw gotoError ?? new Error(`Failed to fetch ${url}`)
        // Chrome may have died instead, and then nothing settles this.
        await within(options.timeoutMs, 'reading the file', whileOpen(settled))
        if (!state.result) throw gotoError ?? new Error(`Failed to fetch ${url}`)
        return state.result
      } finally {
        await closePage(page)
      }
    },

    async close() {
      try {
        await within(CHROME_CLOSE_LIMIT_MS, 'closing Chrome', context.close())
      } finally {
        if (temporary) await rm(temporary, { recursive: true, force: true, maxRetries: 5 })
      }
    },
  }
}

/**
 * Open a visible Chrome on a saved profile and wait until you close it. The profile lists the site
 * only once its page has opened, because a crawl takes a listed site for one you signed in to.
 */
export async function login(url: string, profile: string, log: (line: string) => void) {
  await mkdir(profileDir(profile), { recursive: true })
  const context = await launch(profileDir(profile), { headless: false, serviceWorkers: 'allow' })
  // From here on, because you may close the window at any moment.
  const closed = new Promise<void>((resolve) => context.on('close', () => resolve()))
  const page = context.pages()[0] ?? (await context.newPage())
  // Only until the page starts to show: a picture that never arrives must not end the sign-in.
  await page.goto(url, { waitUntil: 'commit' }).catch(async (error: unknown) => {
    await within(CHROME_CLOSE_LIMIT_MS, 'closing Chrome', context.close()).catch(() => {})
    throw error
  })
  await recordSite(profile, url)
  log(`Sign in in the Chrome window, then close it. Profile "${profile}" keeps the session.`)
  await closed
}
