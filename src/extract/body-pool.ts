import { Worker } from 'node:worker_threads'
import type { BodyRequest, BodyResponse } from './defuddle-worker.ts'

type Body = Extract<BodyResponse, { ok: true }>

interface Job {
  request: BodyRequest
  timeoutMs: number
  resolve: (body: Body | null) => void
}

// Node runs this file as `.ts` from a checkout and as `.js` from `dist/`. The worker has to
// match, because `new URL` is not an import and the build does not rewrite it.
const workerExtension = new URL(import.meta.url).pathname.endsWith('.ts') ? '.ts' : '.js'
const WORKER = new URL(`./defuddle-worker${workerExtension}`, import.meta.url)

/**
 * Defuddle in worker threads, each job under a time limit. Its Markdown converter can spin
 * for good on some pages (deeply nested tables did it), and a worker that runs out of time is
 * replaced rather than left to hold up the crawl. A timed-out page resolves to null.
 */
export class BodyPool {
  private size: number
  private idle: Worker[] = []
  private busy = 0
  private queue: Job[] = []
  private nextId = 1

  constructor(size = 2) {
    this.size = size
  }

  run(html: string, url: string, timeoutMs: number): Promise<Body | null> {
    return new Promise((resolve) => {
      this.queue.push({ request: { id: this.nextId++, html, url }, timeoutMs, resolve })
      this.dispatch()
    })
  }

  private spawn(): Worker {
    const worker = new Worker(WORKER)
    worker.unref()
    return worker
  }

  private dispatch(): void {
    while (this.queue.length > 0 && (this.idle.length > 0 || this.busy < this.size)) {
      const job = this.queue.shift()
      if (!job) return
      const worker = this.idle.pop() ?? this.spawn()
      this.busy++
      let settled = false
      const finish = (body: Body | null, keep: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        worker.off('message', onMessage)
        worker.off('error', onError)
        this.busy--
        if (keep) this.idle.push(worker)
        else void worker.terminate()
        job.resolve(body)
        this.dispatch()
      }
      const onMessage = (message: BodyResponse) => {
        if (message.id !== job.request.id) return
        finish(message.ok ? message : null, true)
      }
      const onError = () => finish(null, false)
      const timer = setTimeout(() => finish(null, false), job.timeoutMs)
      worker.on('message', onMessage)
      worker.on('error', onError)
      worker.postMessage(job.request)
    }
  }

  async close(): Promise<void> {
    const workers = this.idle.splice(0)
    await Promise.all(workers.map((worker) => worker.terminate()))
  }
}
