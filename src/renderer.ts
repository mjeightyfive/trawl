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
}

/** One download made by the browser: status and headers as reported, body whole. */
export interface FetchedBytes {
  status: number
  headers: Record<string, string>
  body: Buffer
}

/** A real browser. The crawler loads its implementation only when a page needs one. */
export interface Renderer {
  /** The User-Agent the browser itself sends, when it can be read; test doubles may omit it. */
  userAgent?: string
  render(url: string, options: { screenshots: boolean }): Promise<RenderResult>
  fetchText(url: string): Promise<{ status: number; text: string }>
  /** Downloads one URL through the browser, following no redirects: the caller checks each hop. */
  fetchBytes(url: string): Promise<FetchedBytes>
  close(): Promise<void>
}
