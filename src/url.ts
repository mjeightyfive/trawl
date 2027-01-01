import { getDomain } from 'tldts'
import type { Kind, LeafKind, Scope } from './types.ts'

const TRACKING = /^(utm_\w+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_hsenc|_hsmkt|igshid)$/i

/**
 * Absolute http(s) URL without fragment or tracking parameters; null otherwise. The rest of the
 * query stays as it was written, because a server may read it, or check a signature over it, as is.
 */
export function normalizeUrl(input: string, base?: string): string | null {
  const url = webUrl(input, base)
  if (!url) return null
  url.hash = ''
  const query = queryParts(url)
    .filter((part) => !TRACKING.test(nameOf(part)))
    .join('&')
  // The setter drops one leading question mark, and the query may start with one of its own.
  url.search = query && `?${query}`
  return url.href
}

/** An absolute http(s) URL without a user name and password; null for anything else. */
function webUrl(input: string, base?: string): URL | null {
  let url: URL
  try {
    url = new URL(input.trim(), base)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  url.username = ''
  url.password = ''
  return url
}

/** Where a page or its server sends a crawl next. */
export interface Step {
  /** The usual form, without fragment or tracking parameters: for comparing and for the record. */
  url: string
  /**
   * What the site wrote, for the request. A server may redirect only to add a tracking parameter,
   * and a script may read from the fragment which view to show.
   */
  asked: string
}

/** The step a `Location` header or a script names, or null when trawl cannot fetch it. */
export function stepTo(location: string, base: string): Step | null {
  const url = normalizeUrl(location, base)
  const asked = webUrl(location, base)
  return url && asked ? { url, asked: asked.href } : null
}

const queryParts = (url: URL) => url.search.slice(1).split('&')
const nameOf = (part: string) => part.split('=', 1)[0] ?? ''

/** Turns the percent codes of printable ASCII characters that match `which` back into those. */
const decode = (text: string, which: RegExp) =>
  text.replace(/%(?:2[1-9a-f]|[3-6][0-9a-f]|7[0-9a-e])/gi, (code) => {
    const character = String.fromCharCode(Number.parseInt(code.slice(1), 16))
    return which.test(character) ? character : code
  })

/**
 * One spelling for text a URL can hold in several: `é`, `%c3%a9` and `%C3%A9` are the last, and
 * `%61` is `a`. The code of a character with a meaning in a URL, such as `%2F`, stays a code.
 */
const oneSpelling = (text: string) =>
  decode(
    text
      .toWellFormed()
      .replace(/[^!-~]+/g, encodeURIComponent)
      .replace(/%[0-9a-f]{2}/gi, (code) => code.toUpperCase()),
    /[\w.~-]/,
  )

/**
 * One spelling for a part of a query, where `[` and `%5B` mean the same, and `+` is a space. The
 * characters that divide a query, or that write a code or a space, differ from their codes.
 */
const oneQuerySpelling = (part: string) =>
  decode(oneSpelling(part).replaceAll('+', '%20'), /[^&;=+%]/)

/**
 * What two URLs of one address have in common, whatever the order of their query and the spelling
 * of their letters. Only for comparing: a request uses the URL itself.
 */
export function addressKey(url: string): string {
  const parsed = new URL(url)
  const parts = queryParts(parsed)
    .map(oneQuerySpelling)
    .map((part) => ({ part, name: nameOf(part) }))
  // Two values with one name keep their order, because a server may read it.
  parts.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  parsed.search = ''
  return `${oneSpelling(parsed.href)}?${parts.map(({ part }) => part).join('&')}`
}

const EXTENSIONS: Record<LeafKind, string[]> = {
  files: [
    'pdf',
    'doc',
    'docx',
    'ppt',
    'pptx',
    'odt',
    'odp',
    'rtf',
    'epub',
    'zip',
    'gz',
    'tgz',
    'tar',
    '7z',
    'rar',
    'dmg',
    'exe',
    'pkg',
    'msi',
    'iso',
  ],
  data: [
    'csv',
    'tsv',
    'json',
    'xml',
    'xls',
    'xlsx',
    'ods',
    'parquet',
    'ndjson',
    'jsonl',
    'geojson',
  ],
  images: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'svg', 'bmp', 'tif', 'tiff', 'ico'],
  media: [
    'mp3',
    'mp4',
    'm4a',
    'm4v',
    'mov',
    'webm',
    'wav',
    'ogg',
    'oga',
    'ogv',
    'flac',
    'avi',
    'mkv',
  ],
}

const BY_EXTENSION = new Map<string, LeafKind>(
  Object.entries(EXTENSIONS).flatMap(([kind, list]) =>
    list.map((ext) => [ext, kind as LeafKind] as const),
  ),
)

/** The kind a URL's path extension implies. Paths with no known extension are pages. */
export function kindOfUrl(url: string): Kind {
  const path = new URL(url).pathname
  const dot = path.lastIndexOf('.')
  if (dot === -1 || dot < path.lastIndexOf('/')) return 'page'
  return BY_EXTENSION.get(path.slice(dot + 1).toLowerCase()) ?? 'page'
}

/** The kind a response's Content-Type implies. */
export function kindOfContentType(contentType: string): Kind {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (type === '' || type === 'text/html' || type === 'application/xhtml+xml') return 'page'
  if (type.startsWith('image/')) return 'images'
  if (type.startsWith('audio/') || type.startsWith('video/')) return 'media'
  if (
    type === 'text/csv' ||
    type === 'text/tab-separated-values' ||
    type === 'application/json' ||
    type.endsWith('+json') ||
    type === 'application/xml' ||
    type === 'text/xml' ||
    type.includes('spreadsheet') ||
    type === 'application/vnd.ms-excel'
  ) {
    return 'data'
  }
  if (type.startsWith('text/')) return 'page'
  return 'files'
}

export const LEAF_KINDS: readonly LeafKind[] = ['files', 'data', 'images', 'media']

export function parseKinds(value: string): Set<LeafKind> {
  const kinds = new Set<LeafKind>()
  for (const part of value.split(',')) {
    const kind = part.trim().toLowerCase()
    if (kind === '') continue
    if (!(LEAF_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`Unknown kind "${kind}". Use any of: ${LEAF_KINDS.join(', ')}.`)
    }
    kinds.add(kind as LeafKind)
  }
  return kinds
}

function bareHost(host: string): string {
  return host.startsWith('www.') ? host.slice(4) : host
}

export function hostOf(url: string): string {
  return new URL(url).host
}

/**
 * The registrable domain of a host name. An IP address, `localhost`, a single-label name or a
 * bare public suffix has none, so it stands for itself.
 */
function siteOf(hostname: string): string {
  return getDomain(hostname, { allowPrivateDomains: true }) ?? hostname
}

/** Whether a page URL belongs to the site the seed started. */
export function inScope(url: string, seed: string, scope: Scope): boolean {
  const target = new URL(url)
  const start = new URL(seed)
  if (scope === 'domain') return siteOf(target.hostname) === siteOf(start.hostname)
  if (bareHost(target.host) !== bareHost(start.host)) return false
  if (scope === 'host') return true
  const prefix = start.pathname.endsWith('/')
    ? start.pathname
    : start.pathname.slice(0, start.pathname.lastIndexOf('/') + 1)
  return target.pathname.startsWith(prefix)
}

/**
 * Glob patterns: `*` matches anything and every other character is literal, so a colon or a
 * question mark means itself. One that starts with a scheme matches the whole URL; anything
 * else matches the path and query, so `/tag/*` skips every tag page on any host. `anySpelling`
 * also matches upper and lower case alike, and reads each code of a plain character, such as
 * `%2F`, as that character.
 */
export function skipMatcher(
  patterns: readonly string[],
  { anySpelling = false }: { anySpelling?: boolean } = {},
): (url: string) => boolean {
  const compiled = patterns.map((pattern) => {
    const whole = /^[a-z][a-z0-9+.-]*:\/\//i.test(pattern)
    const source = oneSpelling(pattern)
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')
    return { whole, regex: new RegExp(`^${source}$`, anySpelling ? 'i' : '') }
  })
  return (url) => {
    const parsed = new URL(url)
    const path = `${parsed.pathname}${parsed.search}`
    const spelled = (text: string) => (anySpelling ? decode(text, /./) : oneSpelling(text))
    return compiled.some(({ whole, regex }) => regex.test(spelled(whole ? url : path)))
  }
}
