import type { LeafContext } from './output.ts'
import type { LeafKind } from './types.ts'

/** The limit that stopped a run saving images and files. */
export type LeafLimit = '--max-files' | '--max-bytes'

export interface PageTask {
  type: 'page'
  url: string
  depth: number
  parent: string | null
  seed: string
  /** Set once the page has a row in pages.jsonl, written or failed. */
  recorded?: boolean
}

export interface LeafTask {
  type: 'leaf'
  url: string
  kind: LeafKind
  context: LeafContext
}

export type Task = PageTask | LeafTask

type PageArgs = Omit<PageTask, 'type' | 'recorded'>

/** Pages under one path that differ only in their query, e.g. an endless `?page=N`. */
const QUERY_VARIANTS_PER_PATH = 25

export interface FrontierOptions {
  maxPages: number
  maxFiles: number
  maxBytes: number
  exclude: Set<LeafKind>
  /** Why a URL is already known to be refused, without a request; null when nothing is known. */
  knownRefusal: (url: string) => string | null
  /** True once the run has been asked to stop; no waiting page is queued after that. */
  stopping: () => boolean
  /** Records a URL the run leaves out, for `skipped` in run.json. */
  skip: (url: string, reason: string) => void
  log: (line: string) => void
}

/**
 * What a crawl has seen and will fetch next: the task queue, the --max-pages slots, the
 * query-variant cap, the run's budget for images and files, and the pages written so far.
 */
export class Frontier {
  private options: FrontierOptions
  private queue: Task[] = []
  private seen = new Set<string>()
  private written = new Set<string>()
  // Text hashes of the pages written under each URL or naming it as their same-host canonical.
  private textsAt = new Map<string, Set<string>>()
  private variants = new Map<string, number>()
  private cappedPaths = new Set<string>()
  private pagesAccepted = 0
  // URLs refused for --max-pages, waiting for a slot a page task gives back.
  private deferred: PageArgs[] = []
  // The run's leaf budget. A queued leaf holds a slot until its fetch ends; a save is counted
  // when it is admitted, before its write, so concurrent saves cannot pass either limit.
  private leafSlots = 0
  private leavesSaved = 0
  private leafBytes = 0
  private budgetFull = false
  /** The first limit that refused an image or file, or null if none did. */
  leafCapped: LeafLimit | null = null

  constructor(options: FrontierOptions) {
    this.options = options
  }

  /** The next task to run, in the order tasks were queued. */
  next(): Task | undefined {
    return this.queue.shift()
  }

  /** Tasks queued and not yet taken. */
  get queued(): number {
    return this.queue.length
  }

  /** Whether a page is still waiting for a --max-pages slot. */
  get capped(): boolean {
    return this.deferred.length > 0
  }

  /** Whether --max-bytes has refused a save, after which no leaf is fetched. */
  get bytesFull(): boolean {
    return this.budgetFull
  }

  enqueuePage(url: string, depth: number, parent: string | null, seed: string): void {
    if (this.seen.has(url)) return
    const parsed = new URL(url)
    if (parsed.search) {
      const path = `${parsed.origin}${parsed.pathname}`
      const count = this.variants.get(path) ?? 0
      if (count >= QUERY_VARIANTS_PER_PATH) {
        this.seen.add(url)
        this.options.skip(url, `query variant cap (${QUERY_VARIANTS_PER_PATH}) for ${path}`)
        if (!this.cappedPaths.has(path)) {
          this.cappedPaths.add(path)
          this.options.log(
            `note ${path}: over ${QUERY_VARIANTS_PER_PATH} query variants, skipping the rest`,
          )
        }
        return
      }
      this.variants.set(path, count + 1)
    }
    this.seen.add(url)
    this.admitPage({ url, depth, parent, seed })
  }

  // A page holds a --max-pages slot from when it is queued until it has a row in pages.jsonl.
  // Past the cap it waits in `deferred` for a slot that a page ending without a row gives back.
  private admitPage(page: PageArgs): void {
    // Pages already known to be refused are recorded here, so they cost no --max-pages slot.
    const refusal = this.options.knownRefusal(page.url)
    if (refusal) {
      this.options.skip(page.url, refusal)
      return
    }
    if (this.pagesAccepted >= this.options.maxPages) {
      this.deferred.push(page)
      return
    }
    this.pagesAccepted++
    this.queue.push({ type: 'page', ...page })
  }

  /** A page task ended without a row in pages.jsonl, so its slot goes to a waiting page. */
  releaseSlot(): void {
    this.pagesAccepted--
    while (!this.options.stopping() && this.pagesAccepted < this.options.maxPages) {
      const next = this.deferred.shift()
      if (!next) break
      if (!this.written.has(next.url)) this.admitPage(next)
    }
  }

  enqueueLeaf(url: string, kind: LeafKind, context: LeafContext): void {
    if (this.seen.has(url) || this.options.exclude.has(kind)) return
    this.seen.add(url)
    // Past the budget a leaf is not fetched at all. A slot a failed leaf gives back is reused.
    if (this.budgetFull) {
      this.refuseLeaf(url, '--max-bytes')
      return
    }
    if (this.leavesSaved + this.leafSlots >= this.options.maxFiles) {
      this.refuseLeaf(url, '--max-files')
      return
    }
    this.leafSlots++
    this.queue.push({ type: 'leaf', url, kind, context })
  }

  /** A queued leaf's fetch has ended, saved or not, so its slot is free. */
  leafFetched(): void {
    this.leafSlots--
  }

  refuseLeaf(url: string, limit: LeafLimit): void {
    const reason =
      limit === '--max-files'
        ? `--max-files (${this.options.maxFiles}) reached`
        : `--max-bytes (${this.options.maxBytes} bytes) reached`
    this.options.skip(url, reason)
    if (this.leafCapped === null) {
      this.leafCapped = limit
      this.options.log(`note ${url}: ${reason}, skipping images and files over the limit`)
    }
  }

  /** Whether a leaf of `bytes` still fits the run's budget; it is counted if so. */
  admitLeaf(url: string, bytes: number): boolean {
    if (this.leavesSaved >= this.options.maxFiles) {
      this.refuseLeaf(url, '--max-files')
      return false
    }
    if (this.budgetFull || this.leafBytes + bytes > this.options.maxBytes) {
      this.budgetFull = true
      this.refuseLeaf(url, '--max-bytes')
      return false
    }
    this.leavesSaved++
    this.leafBytes += bytes
    return true
  }

  /** Whether a page was written at this address. */
  isWritten(url: string): boolean {
    return this.written.has(url)
  }

  /** Whether a page landing at `finalUrl` repeats one written there, or its text under a key. */
  isDuplicate(finalUrl: string, keys: string[], textHash: string): boolean {
    return this.written.has(finalUrl) || keys.some((key) => this.textsAt.get(key)?.has(textHash))
  }

  /** Records a page as written where it was asked for and where it landed, and its text. */
  markWritten(url: string, finalUrl: string, keys: string[], textHash: string): void {
    this.written.add(url)
    this.written.add(finalUrl)
    this.seen.add(finalUrl)
    for (const key of keys) {
      const hashes = this.textsAt.get(key) ?? new Set<string>()
      hashes.add(textHash)
      this.textsAt.set(key, hashes)
    }
  }
}
