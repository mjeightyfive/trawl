import { getDomain } from 'tldts'
import type { Kind, LeafKind, Scope } from './types.ts'

const TRACKING = /^(utm_\w+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_hsenc|_hsmkt|igshid)$/i

/** Absolute http(s) URL without fragment, tracking parameters or query order; null otherwise. */
export function normalizeUrl(input: string, base?: string): string | null {
  let url: URL
  try {
    url = new URL(input.trim(), base)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  url.hash = ''
  url.username = ''
  url.password = ''
  const kept = [...url.searchParams].filter(([key]) => !TRACKING.test(key))
  kept.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  url.search = kept.length > 0 ? new URLSearchParams(kept).toString() : ''
  return url.href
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
 * else matches the path and query, so `/tag/*` skips every tag page on any host.
 */
export function skipMatcher(patterns: string[]): (url: string) => boolean {
  const compiled = patterns.map((pattern) => {
    const whole = /^[a-z][a-z0-9+.-]*:\/\//i.test(pattern)
    const source = pattern
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')
    return { whole, regex: new RegExp(`^${source}$`) }
  })
  return (url) => {
    const parsed = new URL(url)
    const path = `${parsed.pathname}${parsed.search}`
    return compiled.some(({ whole, regex }) => regex.test(whole ? url : path))
  }
}
