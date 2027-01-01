export interface Screenshot {
  kind: 'canvas' | 'svg'
  png: Buffer
  width: number
  height: number
  label: string
}

export interface RenderResult {
  status: number
  finalUrl: string
  html: string
  screenshots: Screenshot[]
  /** The main response's headers, names lower-cased, when the browser reports them. */
  headers?: Record<string, string>
  /** What went wrong without stopping the render, such as a screenshot that failed. */
  notes?: string[]
  /**
   * The page sent the browser on to this address, by its server or by a script, and the browser
   * did not go: the caller checks each step. There is no HTML then.
   */
  redirect?: string
  /** That step was the page's own, by a script or a `<meta>` tag, and not its server's. */
  byPage?: boolean
  /** The address held a file, not a page, and `file` was asked for. There is no HTML then. */
  file?: FetchedBytes
}

/** One download made by the browser: status and headers as reported, body up to the limit. */
export interface FetchedBytes {
  status: number
  headers: Record<string, string>
  body: Buffer
  /** The body was longer than `maxBytes` and is cut there; test doubles may omit it. */
  truncated?: boolean
}

/** A size limit, or one that depends on the Content-Type and is chosen once that is known. */
export type ByteLimit = number | ((contentType: string) => number)

export const limitFor = (limit: ByteLimit, contentType: string): number =>
  typeof limit === 'number' ? limit : limit(contentType)

export interface BytesOptions {
  /** Reading stops here, so a body of any size takes a bounded amount of memory. */
  maxBytes: ByteLimit
  /** Asked before a body is read, unless it is an error page: true leaves it unread. */
  shouldAbort?: (contentType: string) => boolean
}

export interface RenderOptions {
  screenshots: boolean
  /** How to read an address that holds a file; left out, only pages are taken. */
  file?: BytesOptions
  /** Read the page even when its script moves on: it was loaded before, and moved on then too. */
  stay?: boolean
}

/** How the error of a Chrome that is not there starts. */
export const NO_CHROME = 'Google Chrome was not found'

/** The address held a file, and reading it failed. The caller may ask for it again. */
export class BrokenFileError extends Error {}

/** A real browser. The crawler loads its implementation only when a page needs one. */
export interface Renderer {
  /** The User-Agent the browser itself sends, when it can be read; test doubles may omit it. */
  userAgent?: string
  /** Loads one page, following no redirects: the caller checks each step. */
  render(url: string, options: RenderOptions): Promise<RenderResult>
  /**
   * Downloads one URL through the browser, following no redirects: the caller checks each hop.
   * Rejects when the body ended before its Content-Length, unless it is an error page.
   */
  fetchBytes(url: string, options: BytesOptions): Promise<FetchedBytes>
  /** Whether this browser has gone, crashed or closed; test doubles may omit it. */
  closed?(): boolean
  close(): Promise<void>
}
