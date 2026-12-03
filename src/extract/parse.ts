import { parseHTML } from 'linkedom'

/** linkedom, with the two DOM APIs Defuddle reads that linkedom does not provide. */
export function parseDocument(html: string, url: string): Document {
  const { document } = parseHTML(html)
  const loose = document as unknown as {
    styleSheets?: unknown[]
    defaultView: { getComputedStyle?: unknown } | null
    URL: string
  }
  loose.styleSheets ??= []
  if (loose.defaultView && !loose.defaultView.getComputedStyle) {
    loose.defaultView.getComputedStyle = () => ({ display: '' })
  }
  // linkedom lets URL be set, and Defuddle resolves relative links against it.
  loose.URL = url
  return document as unknown as Document
}
