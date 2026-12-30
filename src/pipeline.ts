import { createHash } from 'node:crypto'
import type { CrawlOptions } from './crawl.ts'
import { looksLikeAppShell } from './detect.ts'
import { extractDocument } from './extract/document.ts'
import { decodeHtml, type FetchedResponse } from './fetch-http.ts'
import { type Fetcher, type FetchOutcome, type NotOk, outcomeReason } from './fetcher.ts'
import type { Frontier, LeafTask, PageTask, Task } from './frontier.ts'
import type { RenderMemory } from './hosts.ts'
import type { LeafContext, Output } from './output.ts'
import { blankRecord, toPageRecord } from './record.ts'
import type { Screenshot } from './renderer.ts'
import type { RunReport } from './report.ts'
import type { Extracted, LeafKind, Via } from './types.ts'
import { hostOf, inScope, kindOfContentType, kindOfUrl, normalizeUrl } from './url.ts'

/** Types that say nothing about what a file is, so the link's extension decides. */
const GENERIC_TYPES = new Set(['', 'text/plain', 'application/octet-stream', 'binary/octet-stream'])

const leafKind = (contentType: string, linked: LeafKind) => {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  return GENERIC_TYPES.has(type) ? linked : kindOfContentType(contentType)
}

/** What the pipeline works with. `crawl()` builds one of each per run. */
export interface PipelineContext {
  options: CrawlOptions
  fetcher: Fetcher
  output: Output
  renderMemory: RenderMemory
  frontier: Frontier
  report: RunReport
  /** Whether a URL matches --skip, a profile's own patterns included. */
  skip: (url: string) => boolean
}

/**
 * The work of one task. A page is fetched or rendered, extracted, checked for duplicates,
 * written, and its links and images queued; a leaf is fetched and saved within the budget.
 */
export function pagePipeline(context: PipelineContext) {
  const { options, fetcher, output, renderMemory, frontier, report, skip } = context

  const fail = async (task: PageTask, status: number, error: string) => {
    task.recorded = true
    report.failed++
    if (task.depth === 0) report.seedFailed = true
    report.failures.push({ url: task.url, error })
    options.log(`fail ${task.url}: ${error}`)
    const { url, depth, parent } = task
    await output.writePage(
      blankRecord({ url, finalUrl: url, depth, parent, status, via: 'http', cached: false }, error),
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
   * comes back. A seed's landing becomes the scope for its links, so the seed comes back.
   */
  const landing = (
    task: PageTask,
    finalUrl: string,
    seed: string,
  ): { skip: string } | { seed: string } => {
    if (finalUrl === task.url) return { seed }
    if (task.depth > 0 && skip(finalUrl)) return { skip: `redirected to skipped ${finalUrl}` }
    if (inScope(finalUrl, seed, options.scope)) return { seed }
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

  const saveLeaf = async (kind: LeafKind, response: FetchedResponse, context: LeafContext) => {
    if (!frontier.admitLeaf(response.url, response.body.byteLength)) return
    if (kind === 'images') {
      await output.writeImage(response, context)
      report.images++
    } else {
      await output.writeFile(kind, response, context)
      report.files++
    }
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

  async function runLeaf(task: LeafTask) {
    let outcome: FetchOutcome
    try {
      // Leaves queued before --max-bytes filled up are not fetched once it has.
      if (frontier.bytesFull) {
        frontier.refuseLeaf(task.url, '--max-bytes')
        return
      }
      // In a browser run the download rides Chrome too; with --http it goes over HTTP.
      const fetchLeaf = options.browser ? fetcher.download.bind(fetcher) : fetcher.get.bind(fetcher)
      outcome = await fetchLeaf(task.url, {
        maxBytes: options.maxFileBytes,
        shouldAbort: (contentType) => {
          const kind = leafKind(contentType, task.kind)
          return kind === 'page' || options.exclude.has(kind)
        },
        redirect: (to) => (skip(to) ? `redirected to skipped ${to}` : null),
      })
    } finally {
      frontier.leafFetched()
    }
    if (outcome.type !== 'ok') {
      report.skip(task.url, outcomeReason(outcome))
      return
    }
    const response = outcome.response
    if (response.aborted || response.status >= 400) {
      report.skip(
        task.url,
        response.aborted
          ? `excluded ${leafKind(response.contentType, task.kind)}`
          : `HTTP ${response.status}`,
      )
      return
    }
    const kind = leafKind(response.contentType, task.kind)
    await saveLeaf(kind === 'page' ? task.kind : kind, response, task.context)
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
      const outcome = await fetcher.render(task.url, {
        screenshots: options.screenshots,
        maxBytes: options.maxPageBytes,
      })
      if (outcome.type !== 'ok') return notOk(task, outcome)
      ;({ html, status } = outcome.result)
      finalUrl = normalizeUrl(outcome.result.finalUrl) ?? task.url
      shots = outcome.result.screenshots
      notes = outcome.result.notes ?? []
      via = 'browser'
      if (status >= 400) return fail(task, status, `HTTP ${status}`)
      const landed = landing(task, finalUrl, seed)
      if ('skip' in landed) {
        report.skip(task.url, landed.skip)
        return
      }
      seed = landed.seed
    } else {
      // A file-named start page in a browser run downloads through Chrome, as a leaf does.
      const fetchPage = options.browser ? fetcher.download.bind(fetcher) : fetcher.get.bind(fetcher)
      const outcome = await fetchPage(task.url, {
        maxBytes: options.maxPageBytes,
        shouldAbort: (contentType) => {
          const kind = kindOfContentType(contentType)
          return kind !== 'page' && options.exclude.has(kind)
        },
        // Seeds are never matched against --skip, so neither are their redirects.
        redirect: (to) => (task.depth > 0 && skip(to) ? `redirected to skipped ${to}` : null),
      })
      if (outcome.type !== 'ok') return notOk(task, outcome)
      const response = outcome.response
      finalUrl = normalizeUrl(response.finalUrl) ?? task.url
      status = response.status
      cached = response.cached
      if (status >= 400) return fail(task, status, `HTTP ${status}`)
      const kind = kindOfContentType(response.contentType)
      if (response.aborted) {
        report.skip(task.url, `excluded ${kind}`)
        return
      }
      if (kind !== 'page') {
        await saveLeaf(kind, response, { page: task.parent ?? task.url })
        return
      }
      const landed = landing(task, finalUrl, seed)
      if ('skip' in landed) {
        report.skip(task.url, landed.skip)
        return
      }
      seed = landed.seed
      html = decodeHtml(response.body, response.contentType)
      if (response.truncated) {
        const max = options.maxPageBytes
        notes = [`Page body was over ${max} bytes; only the first ${max} were kept.`]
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
      const outcome = await fetcher.render(task.url, {
        screenshots: options.screenshots,
        maxBytes: options.maxPageBytes,
      })
      // An error page from the browser is no better than the shell: keep the HTTP page, and
      // do not remember the host as one that needs rendering.
      if (outcome.type === 'ok' && outcome.result.status < 400) {
        await renderMemory.add(host)
        finalUrl = normalizeUrl(outcome.result.finalUrl) ?? task.url
        const landed = landing(task, finalUrl, seed)
        if ('skip' in landed) {
          report.skip(task.url, landed.skip)
          return
        }
        seed = landed.seed
        shots = outcome.result.screenshots
        notes = outcome.result.notes ?? []
        via = 'browser'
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
        options.log(`note ${task.url}: looks like an app shell, render failed: ${why}`)
      }
    }

    // A redirect can lead back to a page this run already wrote. An address or same-host
    // rel=canonical shared with a written page makes a duplicate only when the text matches too.
    const canonical = extracted.canonical
    const textHash = createHash('sha256').update(extracted.text).digest('hex')
    const ownCanonical = canonical && hostOf(canonical) === hostOf(finalUrl) ? canonical : ''
    const keys = [task.url, finalUrl, ownCanonical].filter(Boolean)
    if (frontier.isDuplicate(finalUrl, keys, textHash)) {
      report.skip(task.url, 'duplicate of a page already written')
      return
    }
    frontier.markWritten(task.url, finalUrl, keys, textHash)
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
      frontier.enqueueLeaf(image.src, 'images', {
        page: finalUrl,
        alt: image.alt,
        title: image.title,
        caption: image.caption,
        headings: image.headings,
        context: image.context,
      })
    }

    if (task.depth >= options.level) return
    for (const link of extracted.links) {
      if (skip(link.url)) continue
      const kind = kindOfUrl(link.url)
      if (kind === 'page') {
        if (inScope(link.url, seed, options.scope)) {
          frontier.enqueuePage(link.url, task.depth + 1, finalUrl, seed)
        }
      } else {
        frontier.enqueueLeaf(link.url, kind, { page: finalUrl, linkText: link.text })
      }
    }
  }

  async function runTask(task: Task) {
    if (task.type === 'page') await runPage(task)
    else await runLeaf(task)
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
