import type { Dispatcher } from 'undici'
import { type CachedResponse, type DiskCache, RESPONSES } from './cache.ts'
import { type ByteLimit, limitFor } from './renderer.ts'

export interface FetchedResponse {
  url: string
  finalUrl: string
  status: number
  headers: Record<string, string>
  contentType: string
  body: Buffer
  cached: boolean
  /** The body passed the size cap and was cut short. */
  truncated: boolean
  /** The Content-Type was excluded, so the body was not downloaded. */
  aborted: boolean
}

export interface HttpOptions {
  /** Sent as the User-Agent; null sends Node's own. */
  userAgent: string | null
  timeoutMs: number
  maxBytes: ByteLimit
  accept?: string
  cache?: DiskCache | null
  refresh?: boolean
  /**
   * What the caller already read from the cache for this URL: the entry, or null for none.
   * Left out, httpGet reads the cache itself.
   */
  hit?: CachedResponse | null
  /** Called once headers arrive; returning true cancels the body. */
  shouldAbort?: (contentType: string) => boolean
  signal?: AbortSignal
  /** Opens the connections: the run's address check. Left out, fetch uses Node's own. */
  dispatcher?: Dispatcher
}

/** Statuses trawl follows to their `location` itself, one hop at a time. */
export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

function headerRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {}
  for (const [key, value] of headers) record[key] = value
  return record
}

/**
 * A body up to `maxBytes`. An error page that breaks off is kept as far as it came, because its
 * status and headers say whether to wait or stop. A timeout is not such a break, so it rejects.
 */
async function readCapped(response: Response, maxBytes: number, signal: AbortSignal) {
  const reader = response.body?.getReader()
  if (!reader) return { body: Buffer.alloc(0), truncated: false }
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const piece = await reader.read().catch((error: unknown) => {
      if (response.status < 400 || signal.aborted) throw error
      return null
    })
    if (!piece || piece.done) break
    const { value } = piece
    total += value.byteLength
    if (total > maxBytes) {
      chunks.push(value.subarray(0, value.byteLength - (total - maxBytes)))
      await reader.cancel()
      return { body: Buffer.concat(chunks), truncated: true }
    }
    chunks.push(value)
  }
  return { body: Buffer.concat(chunks), truncated: false }
}

/** A response from the cache, under the same exclude check as a fresh one. */
function fromCache(url: string, hit: CachedResponse, options: HttpOptions): FetchedResponse {
  const contentType = hit.headers['content-type'] ?? ''
  const aborted = options.shouldAbort?.(contentType) === true
  return {
    url,
    finalUrl: hit.finalUrl,
    status: hit.status,
    headers: hit.headers,
    contentType,
    body: aborted ? Buffer.alloc(0) : hit.body,
    cached: true,
    truncated: false,
    aborted,
  }
}

/**
 * One GET, with no retries and no redirects followed: the caller owns politeness, backoff and
 * redirects. It reads the cache; the caller writes it.
 */
export async function httpGet(url: string, options: HttpOptions): Promise<FetchedResponse> {
  const cache = options.cache ?? null
  const hit =
    options.hit !== undefined ? options.hit : cache ? await cache.get(RESPONSES, url) : null
  if (hit && !options.refresh) {
    return fromCache(url, hit, options)
  }

  const headers: Record<string, string> = {
    ...(options.userAgent ? { 'user-agent': options.userAgent } : {}),
    accept: options.accept ?? 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
  }
  if (hit?.headers.etag) headers['if-none-match'] = hit.headers.etag
  if (hit?.headers['last-modified']) headers['if-modified-since'] = hit.headers['last-modified']

  const timeout = AbortSignal.timeout(options.timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  // A redirect comes back to the caller, so each hop passes its own host's checks.
  // Node's fetch takes undici's `dispatcher`; the DOM types fetch is checked against lack it.
  const init = { headers, redirect: 'manual', signal, dispatcher: options.dispatcher }
  const response = await fetch(url, init as RequestInit)
  const record = headerRecord(response.headers)

  if (response.status === 304 && hit) {
    await response.body?.cancel()
    return fromCache(url, hit, options)
  }

  const contentType = record['content-type'] ?? ''
  if (REDIRECT_STATUSES.has(response.status) && record.location) {
    await response.body?.cancel()
    return {
      url,
      finalUrl: url,
      status: response.status,
      headers: record,
      contentType,
      body: Buffer.alloc(0),
      cached: false,
      truncated: false,
      aborted: false,
    }
  }
  // An error page is read whatever its kind, because it may be a bot check.
  if (response.status < 400 && options.shouldAbort?.(contentType)) {
    await response.body?.cancel()
    return {
      url,
      finalUrl: url,
      status: response.status,
      headers: record,
      contentType,
      body: Buffer.alloc(0),
      cached: false,
      truncated: false,
      aborted: true,
    }
  }

  const maxBytes = limitFor(options.maxBytes, contentType)
  const { body, truncated } = await readCapped(response, maxBytes, signal)
  return {
    url,
    finalUrl: url,
    status: response.status,
    headers: record,
    contentType,
    body,
    cached: false,
    truncated,
    aborted: false,
  }
}

/** Decode an HTML body using the header charset, then a `<meta>` charset, then UTF-8. */
export function decodeHtml(body: Buffer, contentType: string): string {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType)?.[1]
  const head = body.subarray(0, 4096).toString('latin1')
  const fromMeta =
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ??
    /<meta[^>]+content=["'][^"']*charset=([\w-]+)/i.exec(head)?.[1]
  for (const label of [fromHeader, fromMeta, 'utf-8']) {
    if (!label) continue
    try {
      return new TextDecoder(label).decode(body)
    } catch {}
  }
  return body.toString('utf8')
}

/** An HTTP date names its weekday or month; other strings `Date.parse` reads are not dates. */
const HTTP_DATE_NAME =
  /\b(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i

/** Seconds from a Retry-After header: delay-seconds or an HTTP date, else null. */
export function parseRetryAfter(value: string | undefined, now = Date.now()): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  if (!HTTP_DATE_NAME.test(trimmed)) return null
  const date = Date.parse(trimmed)
  if (Number.isNaN(date)) return null
  return Math.max(0, Math.ceil((date - now) / 1000))
}
