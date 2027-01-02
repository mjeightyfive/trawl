import type { LeafContext } from './output.ts'
import type { Kind, LeafKind, Via } from './types.ts'
import { addressKey } from './url.ts'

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
  /** How the page was asked for, for its row when it fails. */
  via?: Via
  /** The work on it, once that has begun. */
  run?: Promise<void>
}

export interface LeafTask {
  type: 'leaf'
  url: string
  kind: LeafKind
  context: LeafContext
  /** The work on it, once that has begun. It gives the hash of a picture that was saved. */
  run?: Promise<string | null>
}

export type Task = PageTask | LeafTask

type PageArgs = Omit<PageTask, 'type' | 'recorded' | 'via' | 'run'>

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

/** First in, first out. Taking from the front of a long array would move all of the rest. */
class Fifo<T> {
  private items: T[] = []
  private taken = 0

  get first(): T | undefined {
    return this.items[this.taken]
  }

  push(item: T): void {
    this.items.push(item)
  }

  shift(): T | undefined {
    const item = this.first
    if (item === undefined) return undefined
    this.taken++
    // Dropped only when they are half of the array, so each item is moved about once.
    if (this.taken * 2 >= this.items.length) {
      this.items = this.items.slice(this.taken)
      this.taken = 0
    }
    return item
  }

  some(test: (item: T) => boolean): boolean {
    return this.items.slice(this.taken).some(test)
  }
}

/** A task and its place in the order all tasks were queued in. */
interface Queued {
  order: number
  task: Task
}

/** URLs compared by address, so two spellings of one address are one entry. */
class AddressSet {
  private keys = new Set<string>()

  has(url: string): boolean {
    return this.keys.has(addressKey(url))
  }

  add(url: string): void {
    this.keys.add(addressKey(url))
  }
}

/**
 * What a crawl has seen and will fetch next: the task queue, the --max-pages slots, the
 * query-variant cap, the run's budget for images and files, and the pages written so far.
 */
export class Frontier {
  private options: FrontierOptions
  // Apart, so that the next task is at the front of one of two queues, however many wait.
  private leaves = new Fifo<Queued>()
  private pagesAt: Fifo<Queued>[] = []
  private added = 0
  private takenOut = 0
  // Pages queued or running at each depth. The next depth waits until these are done.
  private openPages: number[] = []
  private seen = new AddressSet()
  private written = new AddressSet()
  // Addresses that redirects led to. Unlike `seen`, a link to one of them is still followed.
  private reached = new AddressSet()
  // Links found with rel="nofollow". Another page may still link to one without the mark.
  private marked = new Map<string, string>()
  // Content hashes of the pages written under each URL or naming it as their same-host canonical.
  private contentsAt = new Map<string, Set<string>>()
  private variants = new Map<string, number>()
  private cappedPaths = new Set<string>()
  private pagesAccepted = 0
  // URLs refused for --max-pages, waiting for a slot a page task gives back.
  private deferred = new Fifo<PageArgs>()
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

  /**
   * The next task to run, in the order tasks were queued. A page waits until every page nearer to
   * the start pages is done, so the first way a page is found is always its shortest. Undefined
   * when only such pages are left, and then a page is still running.
   */
  next(): Task | undefined {
    const depth = this.openPages.findIndex((count) => count > 0)
    const pages = this.pagesAt[depth]
    const page = pages?.first
    const leaf = this.leaves.first
    const queue = page && !(leaf && leaf.order < page.order) ? pages : this.leaves
    const next = queue?.shift()
    if (next) this.takenOut++
    return next?.task
  }

  private queueTask(task: Task): void {
    let queue = this.leaves
    if (task.type === 'page') {
      queue = this.pagesAt[task.depth] ?? new Fifo<Queued>()
      this.pagesAt[task.depth] = queue
    }
    queue.push({ order: this.added++, task })
  }

  /**
   * A page task that `next` gave has ended, and the links it found are queued. Call it once for
   * each: a page that never ends holds back every deeper one.
   */
  pageDone(task: PageTask): void {
    this.openPages[task.depth] = (this.openPages[task.depth] ?? 0) - 1
    if (!task.recorded) this.releaseSlot()
  }

  /** Tasks queued and not yet taken. */
  get queued(): number {
    return this.added - this.takenOut
  }

  /** Whether a page was left out for want of a --max-pages slot. */
  get capped(): boolean {
    return this.deferred.some((page) => !this.written.has(page.url))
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
      // The cap is for links a site makes without end, so it never refuses a start page.
      if (count >= QUERY_VARIANTS_PER_PATH && depth > 0) {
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
    this.openPages[page.depth] = (this.openPages[page.depth] ?? 0) + 1
    this.queueTask({ type: 'page', ...page })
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

  /** Queues an image or file, and gives its task unless it is known already or refused. */
  enqueueLeaf(url: string, kind: LeafKind, context: LeafContext): LeafTask | undefined {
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
    const task: LeafTask = { type: 'leaf', url, kind, context }
    this.queueTask(task)
    return task
  }

  /** Takes a slot to ask for a picture that is not queued; `leafFetched` gives it back. */
  reserveLeaf(url: string): boolean {
    const full = this.budgetFull || this.leavesSaved + this.leafSlots >= this.options.maxFiles
    if (full || this.seen.has(url) || this.options.exclude.has('images')) return false
    this.leafSlots++
    return true
  }

  /** A link, image or file this run would take, but for a rule of its own. Recorded once. */
  leaveOut(url: string, kind: Kind, reason: string): void {
    if (this.seen.has(url) || (kind !== 'page' && this.options.exclude.has(kind))) return
    this.seen.add(url)
    this.options.skip(url, reason)
  }

  /** A link this run would take, but for the site's rel="nofollow" on it. */
  noteNofollow(url: string): void {
    const key = addressKey(url)
    if (!this.marked.has(key)) this.marked.set(key, url)
  }

  /** A redirect led the run to this address. */
  noteReached(url: string): void {
    this.reached.add(url)
  }

  /** Records the marked links that the run came to in no other way. Called once, at the end. */
  recordNofollow(): void {
    for (const url of this.marked.values()) {
      if (this.seen.has(url) || this.reached.has(url)) continue
      this.options.skip(url, 'the site marked the link nofollow')
    }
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

  /** Whether a page landing at `finalUrl` repeats one written there, or its content under a key. */
  isDuplicate(finalUrl: string, keys: string[], contentHash: string): boolean {
    return (
      this.written.has(finalUrl) ||
      keys.some((key) => this.contentsAt.get(addressKey(key))?.has(contentHash))
    )
  }

  /** Records a page as written where it was asked for and where it landed, and its content. */
  markWritten(url: string, finalUrl: string, keys: string[], contentHash: string): void {
    this.written.add(url)
    this.written.add(finalUrl)
    this.seen.add(finalUrl)
    for (const key of keys.map(addressKey)) {
      const hashes = this.contentsAt.get(key) ?? new Set<string>()
      hashes.add(contentHash)
      this.contentsAt.set(key, hashes)
    }
  }
}
