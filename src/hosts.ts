import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Resolves after `ms`, or as soon as `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

export interface HostLimits {
  concurrency: number
  delayMs: number
}

/**
 * One host's politeness: at most `concurrency` requests in flight, and a gap of `delayMs`
 * (with jitter) between request starts. `Crawl-delay` can raise the gap and `Retry-After`
 * can pause the host. A challenge blocks it for the rest of the run.
 */
export class HostQueue {
  readonly host: string
  private concurrency: number
  private delayMs: number
  private floorMs = 0
  private active = 0
  private nextAt = 0
  private pausedUntil = 0
  private waiters: (() => void)[] = []
  private signal: AbortSignal | undefined
  blocked: { reason: string; url: string } | null = null

  constructor(host: string, limits: HostLimits, signal?: AbortSignal) {
    this.host = host
    this.concurrency = Math.max(1, limits.concurrency)
    this.delayMs = Math.max(0, limits.delayMs)
    this.signal = signal
    signal?.addEventListener(
      'abort',
      () => {
        for (const wake of this.waiters.splice(0)) wake()
      },
      { once: true },
    )
  }

  /** `Crawl-delay` is a floor, never a ceiling: the jitter does not go below it. */
  raiseDelay(ms: number): void {
    this.delayMs = Math.max(this.delayMs, ms)
    this.floorMs = Math.max(this.floorMs, ms)
  }

  pause(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms)
  }

  block(reason: string, url: string): void {
    this.blocked ??= { reason, url }
  }

  private gap(): number {
    return Math.max(this.floorMs, this.delayMs * (0.75 + Math.random() * 0.5))
  }

  async acquire(): Promise<void> {
    while (true) {
      // Once the run stops, nothing waits: the slot is taken so release() stays balanced,
      // and the task itself sees the signal and does nothing.
      if (this.signal?.aborted) {
        this.active++
        return
      }
      if (this.active < this.concurrency) {
        const wait = Math.max(this.nextAt, this.pausedUntil) - Date.now()
        if (wait <= 0) {
          this.active++
          this.nextAt = Date.now() + this.gap()
          return
        }
        await sleep(wait, this.signal)
        continue
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
  }

  release(): void {
    this.active--
    this.waiters.shift()?.()
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire()
    try {
      return await task()
    } finally {
      this.release()
    }
  }
}

export class Hosts {
  private queues = new Map<string, HostQueue>()
  private limits: HostLimits
  private signal: AbortSignal | undefined

  constructor(limits: HostLimits, signal?: AbortSignal) {
    this.limits = limits
    this.signal = signal
  }

  get(host: string): HostQueue {
    let queue = this.queues.get(host)
    if (!queue) {
      queue = new HostQueue(host, this.limits, this.signal)
      this.queues.set(host, queue)
    }
    return queue
  }

  blocked(): { host: string; reason: string; url: string }[] {
    return [...this.queues.values()].flatMap((queue) =>
      queue.blocked ? [{ host: queue.host, ...queue.blocked }] : [],
    )
  }
}

/** Hosts that only render in a browser, remembered across runs so none is fetched twice. */
export class RenderMemory {
  private path: string | null
  private hosts = new Set<string>()

  constructor(path: string | null) {
    this.path = path
  }

  async load(): Promise<void> {
    if (!this.path) return
    try {
      const saved = JSON.parse(await readFile(this.path, 'utf8')) as { render?: string[] }
      for (const host of saved.render ?? []) this.hosts.add(host)
    } catch {}
  }

  has(host: string): boolean {
    return this.hosts.has(host)
  }

  async add(host: string): Promise<void> {
    if (this.hosts.has(host)) return
    this.hosts.add(host)
    if (!this.path) return
    await mkdir(dirname(this.path), { recursive: true })
    await writeFile(this.path, JSON.stringify({ render: [...this.hosts].sort() }, null, 2))
  }
}
