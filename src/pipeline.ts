import { COULD_ACT } from './acts.ts'
import { hashOf, type PageLook, samePictures } from './copies.ts'
import type { CrawlOptions } from './crawl.ts'
import { looksLikeAppShell } from './detect.ts'
import { extractDocument } from './extract/document.ts'
import { decodeHtml, type FetchedResponse } from './fetch-http.ts'
import {
  type Fetcher,
  type FetchOutcome,
  type NotOk,
  outcomeReason,
  type RenderOutcome,
} from './fetcher.ts'
import type { Frontier, LeafTask, PageTask, Task } from './frontier.ts'
import type { RenderMemory } from './hosts.ts'
import type { LeafContext, Output } from './output.ts'
import { blankRecord, toPageRecord } from './record.ts'
import { NO_CHROME, type Screenshot } from './renderer.ts'
import type { RunReport } from './report.ts'
import type { Extracted, Kind, LeafKind, Via } from './types.ts'
import { addressKey, hostOf, inScope, kindOfContentType, kindOfUrl, normalizeUrl } from './url.ts'

/** Types that say nothing about what a file is, so the link's extension decides. */
const GENERIC_TYPES = new Set(['', 'text/plain', 'application/octet-stream', 'binary/octet-stream'])

const leafKind = (contentType: string, linked: LeafKind) => {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  return GENERIC_TYPES.has(type) ? linked : kindOfContentType(contentType)
}

/** Why a redirect to `to` is refused, or null. `asked` also has the parts that `to` leaves out. */
type Refuse = (to: string, asked: string) => string | null

/** What the pipeline works with. `crawl()` builds one of each per run. */
export interface PipelineContext {
  options: CrawlOptions
  fetcher: Fetcher
  output: Output
  renderMemory: RenderMemory
  frontier: Frontier
  report: RunReport
  /** Whether a URL matches the author's own --skip. */
  skip: (url: string) => boolean
  /** Whether opening a URL could act as the author. Always false without a profile. */
  acts: (url: string) => boolean
  /** Why the run's profile is not for this URL, or null when it is or there is none. */
  outsideProfile: (url: string) => string | null
}

/**
 * The work of one task. A page is fetched or rendered, extracted, checked for duplicates,
 * written, and its links and images queued; a leaf is fetched and saved within the budget.
 */
export function pagePipeline(context: PipelineContext) {
  const { options, fetcher, output, renderMemory, frontier, report, skip, acts, outsideProfile } =
    context

  /** Pages written, by each address they go by together with their text. */
  const writtenAs = new Map<string, PageLook[]>()
  /** Every image and file that was queued. */
  const leaves = new Map<string, LeafTask>()
  /** Pictures asked for to compare pages: the hash of each, and its answer until that is used. */
  const hashes = new Map<string, Promise<string | null>>()
  const held = new Map<string, Promise<FetchOutcome>>()

  let chromeMissed = false
  /** What the screen says of an error: one line, and what to do about a missing Chrome only once. */
  const brief = (error: string) => {
    const [line = ''] = error.split('\n')
    if (!line.startsWith(NO_CHROME)) return line
    if (chromeMissed) return NO_CHROME
    chromeMissed = true
    // --http does not go with a profile, and a run that has it needs Chrome for this page.
    return options.browser && !options.profile ? `${line} Or crawl without it: --http` : line
  }

  /**
   * Asks for `url`, and notes the addresses its redirects led to. A page that moves on by itself and
   * finds nothing there is read itself: then the addresses after it were not reached. When such a page
   * had changed its own address first, they count as reached all the same.
   */
  const follow = async <T extends FetchOutcome | RenderOutcome>(
    url: string,
    refused: Refuse,
    ask: (redirect: Refuse) => Promise<T>,
  ): Promise<T> => {
    const steps: string[] = []
    const outcome = await ask((to, asked) => {
      steps.push(to)
      return refused(to, asked)
    })
    const got: FetchOutcome | RenderOutcome = outcome
    if (got.type === 'ok') {
      const { finalUrl } = 'result' in got ? got.result : got.response
      const end = normalizeUrl(finalUrl) ?? url
      // An address that is no step is the one a page gave itself, where the last step led.
      if (end === url || steps.includes(end)) steps.length = steps.lastIndexOf(end) + 1
    }
    for (const step of steps) frontier.noteReached(step)
    return outcome
  }

  /** Why a link, image or file may not lead to `to`. `asked` is what Chrome would open for it. */
  const skippedStep: Refuse = (to, asked) => {
    if (skip(to)) return `redirected to skipped ${to}`
    return acts(asked) ? `redirected to skipped ${asked}: ${COULD_ACT}` : null
  }

  const fail = async (task: PageTask, status: number, error: string) => {
    task.recorded = true
    report.failed++
    if (task.depth === 0) report.seedFailed = true
    report.failures.push({ url: task.url, error })
    options.log(`fail ${task.url}: ${brief(error)}`)
    const { url, depth, parent, via = 'http' } = task
    await output.writePage(
      blankRecord({ url, finalUrl: url, depth, parent, status, via, cached: false }, error),
    )
  }

  /** A page whose fetch or render gave nothing to extract: skipped, or failed with a row. */
  const notOk = (task: PageTask, outcome: NotOk) => {
    if (outcome.type === 'skipped') {
      report.skip(task.url, outcome.reason)
      if (task.depth === 0 && outcome.reason !== 'interrupted') report.seedFailed = true
      return
    }
    return fail(task, outcome.status ?? 0, outcomeReason(outcome))
  }

  /**
   * Where a page landed, after the redirects HTTP or Chrome followed. A linked page that lands
   * on a --skip pattern or out of scope is not this crawl's to write, so the reason to skip it
   * comes back. Else the seed comes back that judges its links. A start page's landing becomes
   * that seed when it left the typed scope, or only added a slash: `/docs` that lands on `/docs/`
   * means that folder.
   */
  const landing = (task: PageTask, finalUrl: string): { skip: string } | { seed: string } => {
    const { seed } = task
    if (finalUrl === task.url) return { seed }
    const skipped = task.depth > 0 ? skippedStep(finalUrl, finalUrl) : null
    if (skipped) return { skip: skipped }
    if (inScope(finalUrl, seed, options.scope)) {
      const addedSlash = new URL(finalUrl).pathname === `${new URL(task.url).pathname}/`
      return { seed: task.depth === 0 && addedSlash ? finalUrl : seed }
    }
    if (task.depth > 0) return { skip: `redirected out of scope to ${finalUrl}` }
    // A signed-in profile is bound to the sites it logged in to, so its seed keeps its scope.
    if (options.profile) {
      options.log(
        `note ${task.url}: redirected to ${finalUrl}; with a profile, links stay in the start page's scope`,
      )
      return { seed }
    }
    options.log(`note ${task.url}: redirected to ${finalUrl}; following its links there`)
    return { seed: finalUrl }
  }

  /** Saves an image or file, and says whether --max-files and --max-bytes had room for it. */
  const saveLeaf = async (
    kind: LeafKind,
    response: FetchedResponse,
    context: LeafContext,
  ): Promise<boolean> => {
    const bytes = response.body.byteLength
    if (!frontier.admitLeaf(response.url, bytes)) return false
    if (kind === 'images') {
      await output.writeImage(response, context)
      report.images++
    } else {
      await output.writeFile(kind, response, context)
      report.files++
    }
    if (response.truncated) {
      options.log(
        `note ${response.url}: larger than ${bytes} bytes; only the first ${bytes} were saved`,
      )
    }
    return true
  }

  /** The file a page's address held. A start page that is a file and is not saved fails the run. */
  const savePageFile = async (task: PageTask, kind: LeafKind, response: FetchedResponse) => {
    const saved = await saveLeaf(kind, response, { page: task.parent ?? task.url })
    if (!saved && task.depth === 0) report.seedFailed = true
  }

  /** A page's address held a file of a kind that --exclude leaves out. */
  const skipExcluded = (task: PageTask, kind: Kind) => {
    report.skip(task.url, `excluded ${kind}`)
    if (task.depth === 0) report.seedFailed = true
  }

  const saveScreenshots = async (page: string, shots: Screenshot[]) => {
    for (const [i, shot] of shots.entries()) {
      const url = `${page}#${shot.kind}-${i + 1}`
      if (!frontier.admitLeaf(url, shot.png.byteLength)) continue
      await output.writeImage(
        {
          url,
          finalUrl: url,
          status: 200,
          headers: {},
          contentType: 'image/png',
          body: shot.png,
          cached: false,
          truncated: false,
          aborted: false,
        },
        { page, alt: shot.label, caption: `${shot.kind} screenshot, ${shot.width}×${shot.height}` },
        { downloaded: false },
      )
      report.images++
    }
  }

  /** Why a page may not be followed to `to`. Start pages are never matched, so neither are theirs. */
  const refusedStep =
    (task: PageTask): Refuse =>
    (to, asked) => {
      if (task.depth === 0) return null
      return skippedStep(to, asked) ?? (options.browser ? outsideProfile(to) : null)
    }

  const excluded = (contentType: string) => {
    const kind = kindOfContentType(contentType)
    return kind !== 'page' && options.exclude.has(kind)
  }

  const queueLeaf = (url: string, kind: LeafKind, context: LeafContext) => {
    const task = frontier.enqueueLeaf(url, kind, context)
    if (task) leaves.set(addressKey(url), task)
  }

  /** Runs an image or file once, whether the queue or a comparison comes to it first. */
  const runLeafOnce = (task: LeafTask) => {
    task.run ??= runLeaf(task)
    return task.run
  }

  /** The hash of a picture's bytes, or null when the run may not have them or did not get them. */
  const pictureHash = async (src: string): Promise<string | null> => {
    const key = addressKey(src)
    const leaf = leaves.get(key)
    if (leaf) return runLeafOnce(leaf)
    const known = hashes.get(key)
    if (known) return known
    if (skip(src) || acts(src) || !frontier.reserveLeaf(src)) return null
    const answer = askLeaf(src, 'images').finally(() => frontier.leafFetched())
    const hash = answer.then((got) => {
      const usable = got.type === 'ok' && !got.response.aborted && got.response.status < 400
      return usable ? hashOf(got.response.body) : null
    })
    held.set(key, answer)
    hashes.set(key, hash)
    return hash
  }

  /** Lets the bytes of a copy's picture go: a saved file has the same. */
  const noteSame = (src: string, as: string) => {
    const same: FetchOutcome = { type: 'skipped', reason: `the same picture as ${as}` }
    if (held.has(addressKey(src))) held.set(addressKey(src), Promise.resolve(same))
  }

  const askLeaf = (url: string, linked: LeafKind) => {
    // In a browser run the download rides Chrome too; with --http it goes over HTTP.
    const fetchLeaf = options.browser ? fetcher.download.bind(fetcher) : fetcher.get.bind(fetcher)
    return follow(url, skippedStep, (redirect) =>
      fetchLeaf(url, {
        maxBytes: options.maxFileBytes,
        shouldAbort: (contentType) => {
          const kind = leafKind(contentType, linked)
          return kind === 'page' || options.exclude.has(kind)
        },
        redirect,
      }),
    )
  }

  async function runLeaf(task: LeafTask): Promise<string | null> {
    const answer = held.get(addressKey(task.url))
    held.delete(addressKey(task.url))
    let outcome: FetchOutcome
    try {
      // Leaves queued before --max-bytes filled up are not fetched once it has.
      if (frontier.bytesFull) {
        frontier.refuseLeaf(task.url, '--max-bytes')
        return null
      }
      outcome = await (answer ?? askLeaf(task.url, task.kind))
    } finally {
      frontier.leafFetched()
    }
    if (outcome.type !== 'ok') {
      report.skip(task.url, outcomeReason(outcome))
      // The same picture as another has a known hash, and later pages are compared with it.
      return (await hashes.get(addressKey(task.url))) ?? null
    }
    const response = outcome.response
    if (response.aborted || response.status >= 400) {
      report.skip(
        task.url,
        response.aborted
          ? `excluded ${leafKind(response.contentType, task.kind)}`
          : `HTTP ${response.status}`,
      )
      return null
    }
    const type = leafKind(response.contentType, task.kind)
    const kind = type === 'page' ? task.kind : type
    const saved = await saveLeaf(kind, response, task.context)
    return saved && kind === 'images' ? hashOf(response.body) : null
  }

  async function runPage(task: PageTask) {
    const host = hostOf(task.url)
    let html: string
    let finalUrl = task.url
    let status = 200
    let via: Via = 'http'
    let cached = false
    let shots: Screenshot[] = []
    // What the fetch or the browser noted about the page, such as a cut body or a skipped
    // screenshot. A render replaces the HTTP fetch's notes along with its HTML.
    let notes: string[] = []
    // A seed that redirects to another site crawls that site instead.
    let seed = task.seed

    // A start page that names a file by extension is a download, not a page to render.
    if ((options.browser || renderMemory.has(host)) && kindOfUrl(task.url) === 'page') {
      task.via = 'browser'
      const outcome = await follow(task.url, refusedStep(task), (redirect) =>
        fetcher.render(task.url, {
          screenshots: options.screenshots,
          maxBytes: options.maxPageBytes,
          file: { maxBytes: options.maxFileBytes, shouldAbort: excluded },
          redirect,
        }),
      )
      if (outcome.type !== 'ok') return notOk(task, outcome)
      const { file } = outcome.result
      if (file) {
        const contentType = file.headers['content-type'] ?? ''
        // An attachment of a page type is a file too: its site says to save it, not to show it.
        const type = kindOfContentType(contentType)
        const kind = type === 'page' ? 'files' : type
        if (options.exclude.has(kind)) return skipExcluded(task, kind)
        finalUrl = normalizeUrl(outcome.result.finalUrl) ?? task.url
        const response = { ...file, url: task.url, finalUrl, contentType, cached: false }
        const whole = { ...response, truncated: file.truncated === true, aborted: false }
        return savePageFile(task, kind, whole)
      }
      ;({ html, status } = outcome.result)
      finalUrl = normalizeUrl(outcome.result.finalUrl) ?? task.url
      shots = outcome.result.screenshots
      notes = outcome.result.notes ?? []
      via = 'browser'
      if (status >= 400) return fail(task, status, `HTTP ${status}`)
      const landed = landing(task, finalUrl)
      if ('skip' in landed) {
        report.skip(task.url, landed.skip)
        return
      }
      seed = landed.seed
    } else {
      // A file-named start page in a browser run downloads through Chrome, as a leaf does.
      const fetchPage = options.browser ? fetcher.download.bind(fetcher) : fetcher.get.bind(fetcher)
      task.via = options.browser ? 'browser' : 'http'
      const { maxPageBytes, maxFileBytes } = options
      const outcome = await follow(task.url, refusedStep(task), (redirect) =>
        fetchPage(task.url, {
          // Only the answer says whether this is a page or a file, and each has its own limit.
          maxBytes: (type) => (kindOfContentType(type) === 'page' ? maxPageBytes : maxFileBytes),
          shouldAbort: excluded,
          redirect,
        }),
      )
      if (outcome.type !== 'ok') return notOk(task, outcome)
      const response = outcome.response
      finalUrl = normalizeUrl(response.finalUrl) ?? task.url
      status = response.status
      cached = response.cached
      if (status >= 400) return fail(task, status, `HTTP ${status}`)
      const kind = kindOfContentType(response.contentType)
      if (response.aborted) return skipExcluded(task, kind)
      if (kind !== 'page') return savePageFile(task, kind, response)
      const landed = landing(task, finalUrl)
      if ('skip' in landed) {
        report.skip(task.url, landed.skip)
        return
      }
      seed = landed.seed
      html = decodeHtml(response.body, response.contentType)
      if (response.truncated) {
        notes = [
          `Page body was over ${maxPageBytes} bytes; only the first ${maxPageBytes} were kept.`,
        ]
      }
    }

    // A redirect to a page already written is a duplicate before any extraction or render.
    // An app-shell render below can still change finalUrl, so the full check stays after it.
    if (frontier.isWritten(finalUrl)) {
      report.skip(task.url, 'duplicate of a page already written')
      return
    }

    let extracted: Extracted = await extractDocument(html, finalUrl)
    if (via === 'http' && looksLikeAppShell(html, extracted.text.length)) {
      const outcome = await follow(task.url, refusedStep(task), (redirect) =>
        fetcher.render(task.url, {
          screenshots: options.screenshots,
          maxBytes: options.maxPageBytes,
          redirect,
        }),
      )
      // An error page from the browser is no better than the shell: keep the HTTP page, and
      // do not remember the host as one that needs rendering.
      if (outcome.type === 'ok' && outcome.result.status < 400) {
        await renderMemory.add(host)
        const rendered = normalizeUrl(outcome.result.finalUrl) ?? task.url
        if (rendered !== finalUrl) {
          finalUrl = rendered
          const landed = landing(task, finalUrl)
          if ('skip' in landed) {
            report.skip(task.url, landed.skip)
            return
          }
          seed = landed.seed
        }
        shots = outcome.result.screenshots
        notes = outcome.result.notes ?? []
        via = 'browser'
        task.via = via
        cached = false
        extracted = await extractDocument(outcome.result.html, finalUrl)
      } else {
        // Not outcomeReason: this note has always given a challenge without its prefix.
        const why =
          outcome.type === 'ok'
            ? `HTTP ${outcome.result.status}`
            : outcome.type === 'failed'
              ? outcome.error
              : outcome.reason
        options.log(`note ${task.url}: looks like an app shell, render failed: ${brief(why)}`)
      }
    }

    // A redirect can lead back to a page this run already wrote. An address or same-host
    // rel=canonical shared with a written page makes a duplicate only when the text and pictures
    // match too: the pages of a gallery can differ in nothing but their pictures. A site that puts a
    // session number in every path gives its pictures new addresses too, so their bytes decide.
    // Where those cannot be had, a picture in the page's own folder or below it matches by the rest
    // of its address. Pages that share no address, because they name no main one, are not compared:
    // --max-pages ends such a crawl.
    const canonical = extracted.canonical
    const pictures = extracted.images.map((image) => image.src)
    const contentHash = hashOf(JSON.stringify([extracted.text, pictures]))
    const ownCanonical = canonical && hostOf(canonical) === hostOf(finalUrl) ? canonical : ''
    const keys = [task.url, finalUrl, ownCanonical].filter(Boolean)
    const page: PageLook = { task, finalUrl, pictures }
    const textHash = hashOf(extracted.text)
    const names = [...new Set(keys.map((key) => `${addressKey(key)} ${textHash}`))]
    const compared = new Set<PageLook>()
    // Other pages may be written during a comparison. So the last round finds none that is new,
    // waits for nothing, and marks this page before any other can go on.
    for (let before = -1; before < compared.size; ) {
      before = compared.size
      let copy = frontier.isDuplicate(finalUrl, keys, contentHash)
      for (const old of names.flatMap((name) => writtenAs.get(name) ?? [])) {
        if (copy) break
        if (compared.has(old)) continue
        compared.add(old)
        copy = await samePictures(old, page, pictureHash, noteSame)
      }
      if (copy) {
        // A stop can end a comparison too early to tell.
        const unsure = compared.size > 0 && options.signal?.aborted
        report.skip(task.url, unsure ? 'interrupted' : 'duplicate of a page already written')
        return
      }
    }
    frontier.markWritten(task.url, finalUrl, keys, contentHash)
    for (const name of names) {
      const same = writtenAs.get(name)
      if (same) same.push(page)
      else writtenAs.set(name, [page])
    }
    task.recorded = true

    const tables = output.addTables(finalUrl, extracted.tables)
    report.tableRows += extracted.tables.reduce((sum, table) => sum + table.rows.length, 0)
    const { url, depth, parent } = task
    const source = { url, finalUrl, depth, parent, status, via, cached }
    const record = toPageRecord(source, extracted, tables, notes)
    await output.writePage(record)
    report.pages++
    options.log(`${status} ${via}${cached ? ' cached' : ''} ${finalUrl}`)

    if (shots.length > 0) await saveScreenshots(finalUrl, shots)

    for (const image of extracted.images) {
      if (skip(image.src)) continue
      if (acts(image.src)) {
        frontier.leaveOut(image.src, 'images', COULD_ACT)
        continue
      }
      queueLeaf(image.src, 'images', {
        page: finalUrl,
        alt: image.alt,
        title: image.title,
        caption: image.caption,
        headings: image.headings,
        context: image.context,
      })
    }
    // Pictures that a comparison asked for are saved now, so that their bytes do not pile up. An
    // error is reported when the queue comes to them.
    for (const src of pictures) {
      if (held.has(addressKey(src))) await pictureHash(src).catch(() => null)
      held.delete(addressKey(src))
    }

    if (task.depth >= options.level) return
    for (const link of extracted.links) {
      if (skip(link.url)) continue
      const kind = kindOfUrl(link.url)
      if (kind === 'page' && !inScope(link.url, seed, options.scope)) continue
      if (acts(link.url)) {
        frontier.leaveOut(link.url, kind, COULD_ACT)
      } else if (link.nofollow) {
        if (kind === 'page' || !options.exclude.has(kind)) frontier.noteNofollow(link.url)
      } else if (kind === 'page') {
        frontier.enqueuePage(link.url, task.depth + 1, finalUrl, seed)
      } else {
        queueLeaf(link.url, kind, { page: finalUrl, linkText: link.text })
      }
    }
  }

  async function runTask(task: Task) {
    if (task.type === 'page') task.run = runPage(task)
    else runLeafOnce(task)
    await task.run
  }

  /** An error thrown inside a task: a page gets a failed row, a leaf an entry in failures. */
  const taskFailed = async (task: Task, error: unknown) => {
    const text = error instanceof Error ? error.message : String(error)
    try {
      if (task.type === 'page') await fail(task, 0, text)
      else {
        report.failures.push({ url: task.url, error: text })
        options.log(`fail ${task.url}: ${text}`)
      }
    } catch (inner) {
      report.failures.push({
        url: task.url,
        error: `${text}; then ${inner instanceof Error ? inner.message : String(inner)}`,
      })
    }
  }

  return { runTask, taskFailed }
}
