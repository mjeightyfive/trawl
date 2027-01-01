import { parseHTML } from 'linkedom'

/** What belongs in `<head>`. Any other element outside `<body>` is page content. */
const HEAD_ONLY = /^(BASE|LINK|META|NOSCRIPT|SCRIPT|STYLE|TEMPLATE|TITLE)$/

/**
 * HTML lets a page leave out its `<html>`, `<head>` and `<body>` tags. A browser adds them and
 * linkedom does not, so without this the content of such a page is outside `document.body`.
 */
function addOptionalTags(document: Document): void {
  const root = document.documentElement
  const html = root?.tagName === 'HTML' ? root : document.createElement('html')
  const head = document.querySelector('head') ?? document.createElement('head')
  const body = document.querySelector('body, frameset') ?? document.createElement('body')
  const inOrder = (parent: Node): Node[] =>
    [...parent.childNodes].flatMap((node) =>
      node === html || node === head ? inOrder(node) : [node],
    )
  const firstInBody = body.firstChild
  let beforeBody = true
  for (const node of inOrder(document)) {
    if (node === body) {
      beforeBody = false
    } else if (node.nodeType === 1 && beforeBody && HEAD_ONLY.test((node as Element).tagName)) {
      if (node.parentNode !== head) head.append(node)
    } else if (node.nodeType === 1 || (node.nodeType === 3 && node.textContent?.trim())) {
      body.insertBefore(node, beforeBody ? firstInBody : null)
    }
  }
  if (html.parentNode !== document) document.append(html)
  if (html.firstElementChild !== head) html.prepend(head)
  if (head.nextElementSibling !== body) head.after(body)
}

/** linkedom, with the optional tags and the two DOM APIs Defuddle reads that it leaves out. */
export function parseDocument(html: string, url: string): Document {
  const { document } = parseHTML(html)
  addOptionalTags(document as unknown as Document)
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
