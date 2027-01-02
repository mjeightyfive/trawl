import { describe, expect, it } from 'vitest'
import { Frontier, type FrontierOptions, type PageTask } from '../src/frontier.ts'

const A = 'https://a.test'

/** A frontier with a run's defaults, and what it records and logs. */
function frontier(overrides: Partial<FrontierOptions> = {}) {
  const skipped: { url: string; reason: string }[] = []
  const lines: string[] = []
  let stopping = false
  const f = new Frontier({
    maxPages: 500,
    maxFiles: 2000,
    maxBytes: 2 * 1024 ** 3,
    exclude: new Set(['media']),
    knownRefusal: () => null,
    stopping: () => stopping,
    skip: (url, reason) => skipped.push({ url, reason }),
    log: (line) => lines.push(line),
    ...overrides,
  })
  const stop = () => {
    stopping = true
  }
  return { f, skipped, lines, stop }
}

/** Takes every queued task, as `page <url>` or `<kind> <url>`, in order. */
function drain(f: Frontier): string[] {
  const tasks: string[] = []
  for (let task = f.next(); task; task = f.next()) {
    tasks.push(`${task.type === 'page' ? 'page' : task.kind} ${task.url}`)
  }
  return tasks
}

/** Queues a link to `path`, found on the start page. */
const link = (f: Frontier, path: string) => f.enqueuePage(`${A}${path}`, 1, `${A}/`, `${A}/`)

describe('Frontier', () => {
  it('queues each URL once, pages and files alike, in the order found', () => {
    const { f, skipped } = frontier()
    f.enqueuePage(`${A}/`, 0, null, `${A}/`)
    link(f, '/one')
    link(f, '/')
    f.enqueueLeaf(`${A}/one`, 'files', { page: `${A}/` })
    f.enqueueLeaf(`${A}/a.pdf`, 'files', { page: `${A}/` })
    f.enqueueLeaf(`${A}/a.pdf`, 'files', { page: `${A}/one` })
    expect(f.queued).toBe(3)
    const start: PageTask = { type: 'page', url: `${A}/`, depth: 0, parent: null, seed: `${A}/` }
    expect(f.next()).toEqual(start)
    f.pageDone(start)
    expect(f.next()).toEqual({
      type: 'page',
      url: `${A}/one`,
      depth: 1,
      parent: `${A}/`,
      seed: `${A}/`,
    })
    expect(f.next()).toEqual({
      type: 'leaf',
      url: `${A}/a.pdf`,
      kind: 'files',
      context: { page: `${A}/` },
    })
    expect(f.next()).toBeUndefined()
    expect(skipped).toEqual([])
  })

  it('gives files and pages in the order they were queued, at every depth', () => {
    const { f } = frontier()
    const file = (path: string) => f.enqueueLeaf(`${A}${path}`, 'files', { page: `${A}/` })
    const take = () => {
      const task = f.next()
      return { task: task as PageTask, path: task?.url.slice(A.length) }
    }
    f.enqueuePage(`${A}/`, 0, null, `${A}/`)
    f.enqueuePage(`${A}/start`, 0, null, `${A}/start`)
    const first = take()
    file('/a.pdf')
    const second = take()
    expect([first.path, second.path]).toEqual(['/', '/start'])
    link(f, '/one')
    file('/b.pdf')
    link(f, '/two')
    file('/c.pdf')
    f.pageDone(first.task)
    f.pageDone(second.task)
    expect(take().path).toBe('/a.pdf')
    const one = take()
    expect(one.path).toBe('/one')
    file('/d.pdf')
    f.enqueuePage(`${A}/deep`, 2, `${A}/one`, `${A}/`)
    file('/e.pdf')
    expect(take().path).toBe('/b.pdf')
    const two = take()
    expect(two.path).toBe('/two')
    f.pageDone(one.task)
    f.pageDone(two.task)
    expect([take(), take(), take(), take()].map(({ path }) => path)).toEqual([
      '/c.pdf',
      '/d.pdf',
      '/deep',
      '/e.pdf',
    ])
  })

  it('holds a page until every page nearer to the start is done, but no image or file', () => {
    const { f } = frontier()
    f.enqueuePage(`${A}/`, 0, null, `${A}/`)
    f.enqueuePage(`${A}/other`, 0, null, `${A}/other`)
    const [first, second] = [f.next(), f.next()] as [PageTask, PageTask]
    link(f, '/one')
    f.enqueueLeaf(`${A}/a.pdf`, 'files', { page: `${A}/` })
    f.pageDone(first)
    expect(drain(f)).toEqual([`files ${A}/a.pdf`])
    f.pageDone(second)
    expect(drain(f)).toEqual([`page ${A}/one`])
  })

  it('gives the slot of a page without a row to a waiting one nearer to the start', () => {
    const { f } = frontier({ maxPages: 2 })
    f.enqueuePage(`${A}/`, 0, null, `${A}/`)
    const start = f.next() as PageTask
    link(f, '/one')
    f.enqueuePage(`${A}/late`, 0, null, `${A}/late`)
    f.pageDone(start)
    expect(drain(f)).toEqual([`page ${A}/late`])
    f.pageDone({ ...start, url: `${A}/late`, recorded: true })
    expect(drain(f)).toEqual([`page ${A}/one`])
    expect(f.capped).toBe(false)
  })

  it('leaves out an excluded kind without recording it', () => {
    const { f, skipped } = frontier()
    f.enqueueLeaf(`${A}/clip.mp4`, 'media', { page: `${A}/` })
    expect(f.queued).toBe(0)
    expect(skipped).toEqual([])
  })

  it('caps query variants at 25 per path, records each one left out and logs the path once', () => {
    const { f, skipped, lines } = frontier()
    for (let n = 1; n <= 27; n++) link(f, `/list?page=${n}`)
    link(f, '/list?page=26')
    link(f, '/other?page=1')
    expect(f.queued).toBe(26)
    expect(skipped).toEqual(
      [26, 27].map((n) => ({
        url: `${A}/list?page=${n}`,
        reason: `query variant cap (25) for ${A}/list`,
      })),
    )
    expect(lines).toEqual([`note ${A}/list: over 25 query variants, skipping the rest`])
  })

  it('records a URL already known to be refused, without spending a --max-pages slot', () => {
    const { f, skipped } = frontier({
      maxPages: 1,
      knownRefusal: (url) => (url.endsWith('/private') ? 'disallowed by robots.txt' : null),
    })
    link(f, '/private')
    link(f, '/public')
    expect(skipped).toEqual([{ url: `${A}/private`, reason: 'disallowed by robots.txt' }])
    expect(drain(f)).toEqual([`page ${A}/public`])
    expect(f.capped).toBe(false)
  })

  it('holds pages past --max-pages until a page task gives its slot back', () => {
    const { f } = frontier({ maxPages: 2 })
    for (const n of [1, 2, 3, 4]) link(f, `/${n}`)
    expect(drain(f)).toEqual([`page ${A}/1`, `page ${A}/2`])
    expect(f.capped).toBe(true)
    f.releaseSlot()
    expect(drain(f)).toEqual([`page ${A}/3`])
    expect(f.capped).toBe(true)
    f.releaseSlot()
    expect(drain(f)).toEqual([`page ${A}/4`])
    expect(f.capped).toBe(false)
  })

  it('gives no slot to a waiting page written meanwhile, or to any once stopping', () => {
    const { f, stop } = frontier({ maxPages: 1 })
    for (const n of [1, 2, 3, 4]) link(f, `/${n}`)
    expect(drain(f)).toEqual([`page ${A}/1`])
    // Page 1 redirected to page 2 and was written there.
    f.markWritten(`${A}/1`, `${A}/2`, [`${A}/1`, `${A}/2`], 'text')
    f.releaseSlot()
    expect(drain(f)).toEqual([`page ${A}/3`])
    stop()
    f.releaseSlot()
    expect(drain(f)).toEqual([])
    expect(f.capped).toBe(true)
  })

  it('refuses leaves past --max-files, reuses an unsaved leaf slot, and logs once', () => {
    const { f, skipped, lines } = frontier({ maxFiles: 2 })
    const image = (n: number) => f.enqueueLeaf(`${A}/${n}.png`, 'images', { page: `${A}/` })
    image(1)
    image(2)
    image(3)
    expect(drain(f)).toEqual([`images ${A}/1.png`, `images ${A}/2.png`])
    // Image 1's fetch ends without a save: its slot is free again.
    f.leafFetched()
    image(4)
    expect(drain(f)).toEqual([`images ${A}/4.png`])
    // Image 2's fetch ends and it is saved: it keeps its place in the budget.
    f.leafFetched()
    expect(f.admitLeaf(`${A}/2.png`, 10)).toBe(true)
    image(5)
    expect(f.queued).toBe(0)
    expect(skipped).toEqual(
      [3, 5].map((n) => ({ url: `${A}/${n}.png`, reason: '--max-files (2) reached' })),
    )
    expect(f.leafCapped).toBe('--max-files')
    expect(lines).toEqual([
      `note ${A}/3.png: --max-files (2) reached, skipping images and files over the limit`,
    ])
  })

  it('refuses a save past --max-files even when its bytes fit', () => {
    const { f, skipped } = frontier({ maxFiles: 1 })
    expect(f.admitLeaf(`${A}/1.png`, 1)).toBe(true)
    expect(f.admitLeaf(`${A}/2.png`, 1)).toBe(false)
    expect(skipped).toEqual([{ url: `${A}/2.png`, reason: '--max-files (1) reached' }])
    expect(f.leafCapped).toBe('--max-files')
    expect(f.bytesFull).toBe(false)
  })

  it('admits saves up to --max-bytes, then refuses every leaf without queueing it', () => {
    const { f, skipped, lines } = frontier({ maxBytes: 100 })
    expect(f.admitLeaf(`${A}/1.png`, 60)).toBe(true)
    expect(f.bytesFull).toBe(false)
    expect(f.admitLeaf(`${A}/2.png`, 60)).toBe(false)
    expect(f.bytesFull).toBe(true)
    // Once the budget is full, even a leaf that would fit is refused.
    expect(f.admitLeaf(`${A}/3.png`, 1)).toBe(false)
    f.enqueueLeaf(`${A}/4.png`, 'images', { page: `${A}/` })
    expect(f.queued).toBe(0)
    expect(skipped).toEqual(
      [2, 3, 4].map((n) => ({ url: `${A}/${n}.png`, reason: '--max-bytes (100 bytes) reached' })),
    )
    expect(f.leafCapped).toBe('--max-bytes')
    expect(lines).toHaveLength(1)
  })

  it('finds a duplicate by where it landed, or by the same text under a shared key', () => {
    const { f } = frontier()
    f.enqueuePage(`${A}/a`, 0, null, `${A}/a`)
    drain(f)
    f.markWritten(`${A}/a`, `${A}/a2`, [`${A}/a`, `${A}/a2`, `${A}/canonical`], 'one')
    expect(f.isWritten(`${A}/a`)).toBe(true)
    expect(f.isWritten(`${A}/a2`)).toBe(true)
    expect(f.isWritten(`${A}/canonical`)).toBe(false)
    expect(f.isDuplicate(`${A}/a2`, [], 'two')).toBe(true)
    expect(f.isDuplicate(`${A}/b`, [`${A}/b`, `${A}/canonical`], 'one')).toBe(true)
    expect(f.isDuplicate(`${A}/b`, [`${A}/b`, `${A}/canonical`], 'two')).toBe(false)
    // Where a written page landed counts as seen, so a link to it is not queued.
    link(f, '/a2')
    expect(f.queued).toBe(0)
  })

  it('knows a written page by its address, whatever the order or spelling of its query', () => {
    const { f } = frontier()
    f.markWritten(`${A}/a`, `${A}/list?b=2&a=1`, [`${A}/c?b=2&a=1`], 'one')
    expect(f.isWritten(`${A}/list?b=2&%61=1`)).toBe(true)
    expect(f.isDuplicate(`${A}/b`, [`${A}/c?b=2&%61=1`], 'one')).toBe(true)
    expect(f.isDuplicate(`${A}/b`, [`${A}/c?b=2&%61=1`], 'two')).toBe(false)
  })
})
