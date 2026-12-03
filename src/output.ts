import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { promisify } from 'node:util'
import type { FetchedResponse } from './fetch-http.ts'
import type { LeafKind, PageRecord, TableRecord } from './types.ts'

const run = promisify(execFile)

/** A PDF that pdftotext cannot finish in this time gets no text, and a note saying why. */
const PDFTOTEXT_TIMEOUT_MS = 60_000

const hash = (value: string | Buffer, length = 8) =>
  createHash('sha256').update(value).digest('hex').slice(0, length)

function segment(value: string): string {
  let decoded = value
  try {
    decoded = decodeURIComponent(value)
  } catch {}
  const clean = decoded.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '')
  if (clean === '' || /^\.+$/.test(clean)) return '-'
  if (clean.length <= 80) return clean
  return `${clean.slice(0, 70)}-${hash(clean)}`
}

/** `https://a.com/docs/intro.html?x=1` → `docs/intro__<hash>.md`, relative to `pages/`. */
export function urlToPath(url: string, primaryHost: string | null): string {
  const parsed = new URL(url)
  let path = parsed.pathname
  if (path.endsWith('/')) path += 'index'
  path = path.replace(/\.(html?|php|aspx?|jsp)$/i, '')
  const parts = path.split('/').filter(Boolean).map(segment)
  if (parts.length === 0) parts.push('index')
  if (parsed.search) parts[parts.length - 1] += `__${hash(parsed.search)}`
  if (primaryHost !== null && parsed.host !== primaryHost) parts.unshift(segment(parsed.host))
  return `${parts.join('/')}.md`
}

/** Characters a spreadsheet reads as the start of a formula. */
const FORMULA_START = /^[=+\-@\t\r]/
/** Signed numbers, such as -5, +3.2 or -12%, which are data rather than formulas. */
const SIGNED_NUMBER = /^[+-](\d+([.,]\d+)*|[.,]\d+)%?$/

function csvCell(value: string): string {
  const safe = FORMULA_START.test(value) && !SIGNED_NUMBER.test(value) ? `'${value}` : value
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

function frontMatter(fields: Record<string, string | number>): string {
  const lines = Object.entries(fields)
    .filter(([, value]) => value !== '')
    .map(([key, value]) => `${key}: ${typeof value === 'number' ? value : JSON.stringify(value)}`)
  return `---\n${lines.join('\n')}\n---\n\n`
}

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/pjpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/tiff': 'tiff',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'application/pdf': 'pdf',
  'text/csv': 'csv',
  'application/json': 'json',
}

/** Two spellings of one extension, so the same bytes get one name however they were linked. */
const SAME_EXTENSION: Record<string, string> = { jpeg: 'jpg', tif: 'tiff' }

/** File signatures, for a body whose type and address both say nothing about what it is. */
const SIGNATURES: [ext: string, matches: (body: Buffer) => boolean][] = [
  ['png', (body) => body.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'],
  ['jpg', (body) => body.subarray(0, 3).toString('hex') === 'ffd8ff'],
  ['gif', (body) => /^GIF8[79]a/.test(body.subarray(0, 6).toString('latin1'))],
  [
    'webp',
    (body) =>
      body.subarray(0, 4).toString('latin1') === 'RIFF' &&
      body.subarray(8, 12).toString('latin1') === 'WEBP',
  ],
  ['pdf', (body) => body.subarray(0, 5).toString('latin1') === '%PDF-'],
]

/** The type's extension, else the address's own, else the one the bytes' signature names. */
function extensionFor(url: string, contentType: string, body: Buffer): string {
  const fromType = EXTENSIONS[contentType.split(';')[0]?.trim().toLowerCase() ?? '']
  if (fromType) return fromType
  const fromUrl = /\.([a-z0-9]{1,6})$/i.exec(new URL(url).pathname)?.[1]?.toLowerCase()
  if (fromUrl) return SAME_EXTENSION[fromUrl] ?? fromUrl
  return SIGNATURES.find(([, matches]) => matches(body))?.[0] ?? 'bin'
}

interface MergedTable {
  csv: string
  header: string[]
  rows: string[][]
}

export interface LeafContext {
  page: string
  alt?: string
  title?: string
  caption?: string
  headings?: string[]
  context?: string
  linkText?: string
}

let pdftotext: Promise<string | null> | null = null
function findPdftotext(): Promise<string | null> {
  pdftotext ??= run('/usr/bin/which', ['pdftotext'])
    .then(({ stdout }) => stdout.trim() || null)
    .catch(() => null)
  return pdftotext
}

/**
 * Marks a saved download as come from the internet, as a browser does, so Gatekeeper checks it
 * before it is opened. Only macOS has the flag: elsewhere this does nothing and reports success.
 * Resolves false when xattr fails, which the caller records instead of failing the save.
 */
async function quarantine(path: string): Promise<boolean> {
  if (process.platform !== 'darwin') return true
  const value = `0081;${Math.floor(Date.now() / 1000).toString(16)};trawl;`
  try {
    await run('/usr/bin/xattr', ['-w', 'com.apple.quarantine', value, path])
    return true
  } catch {
    return false
  }
}

/** Everything a run writes, under one directory. Appends are serialised per file. */
export class Output {
  readonly dir: string
  private primaryHost: string | null
  private taken = new Map<string, string>()
  private tables = new Map<string, MergedTable>()
  private tableNames = new Set<string>()
  private fileNames = new Set<string>()
  private writes = new Map<string, Promise<void>>()
  private writeErrors: { file: string; error: string }[] = []

  constructor(dir: string, primaryHost: string | null) {
    this.dir = dir
    this.primaryHost = primaryHost
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true })
  }

  /** The absolute path for `file`, which must stay inside this run's directory. */
  private inside(file: string): string {
    const path = join(this.dir, file)
    const rel = relative(this.dir, path)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Refusing to write outside ${this.dir}: ${file}`)
    }
    return path
  }

  /**
   * Appends stay in order per file. A failed append rejects for its caller and is recorded for
   * `run.json`; the next append to the same file is still tried.
   */
  private append(name: string, value: unknown): Promise<void> {
    const previous = this.writes.get(name) ?? Promise.resolve()
    const next = previous.then(() => appendFile(this.inside(name), `${JSON.stringify(value)}\n`))
    this.writes.set(
      name,
      next.catch((error: unknown) => {
        this.writeErrors.push({
          file: name,
          error: error instanceof Error ? error.message : String(error),
        })
      }),
    )
    return next
  }

  /**
   * A path under `pages/` no other owner has, even on a case-insensitive disk. A crawl's owner
   * is the page's URL; `trawl extract` passes the saved file, so two copies of a page keep both.
   */
  private reservePagePath(url: string, owner: string): string {
    let path = urlToPath(url, this.primaryHost)
    const holder = this.taken.get(path.toLowerCase())
    if (holder !== undefined && holder !== owner) {
      path = path.replace(/\.md$/, `-${hash(owner)}.md`)
    }
    this.taken.set(path.toLowerCase(), owner)
    return `pages/${path}`
  }

  async writePage(record: PageRecord, owner = record.finalUrl): Promise<void> {
    if (record.error === null) {
      const file = this.reservePagePath(record.finalUrl, owner)
      record.file = file
      const head = frontMatter({
        url: record.finalUrl,
        title: record.title,
        description: record.description,
        author: record.author,
        published: record.published,
        lang: record.lang,
        depth: record.depth,
        via: record.via,
        fetched_at: record.fetchedAt,
      })
      const path = this.inside(file)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, `${head}${record.markdown}\n`)
    }
    await this.append('pages.jsonl', record)
  }

  /** Tables that share a header row go to one CSV, with the page and headings beside each row. */
  addTables(page: string, tables: TableRecord[]): { csv: string; rows: number }[] {
    return tables.map((table) => {
      const signature = table.header.map((cell) => cell.toLowerCase()).join('\u0001')
      let merged = this.tables.get(signature)
      if (!merged) {
        let name = segment(table.header.join('-').toLowerCase()).slice(0, 60) || 'table'
        if (this.tableNames.has(name)) name = `${name}-${hash(signature)}`
        this.tableNames.add(name)
        merged = { csv: `tables/${name}.csv`, header: table.header, rows: [] }
        this.tables.set(signature, merged)
      }
      for (const row of table.rows) {
        merged.rows.push([page, table.headings.join(' > '), table.caption, ...row])
      }
      return { csv: merged.csv, rows: table.rows.length }
    })
  }

  /** Pass `downloaded: false` for an image trawl made itself, such as a screenshot. */
  async writeImage(
    response: FetchedResponse,
    context: LeafContext,
    { downloaded = true }: { downloaded?: boolean } = {},
  ): Promise<string> {
    const ext = extensionFor(response.finalUrl, response.contentType, response.body)
    const file = `images/${hash(response.body, 12)}.${ext}`
    const path = this.inside(file)
    const exists = await stat(path).then(
      () => true,
      () => false,
    )
    let quarantined = true
    if (!exists) {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, response.body)
      if (downloaded) quarantined = await quarantine(path)
    }
    await this.append('images.jsonl', {
      src: response.url,
      file,
      contentType: response.contentType,
      bytes: response.body.byteLength,
      ...context,
      ...(quarantined ? {} : { quarantine: false }),
    })
    return file
  }

  async writeFile(
    kind: LeafKind,
    response: FetchedResponse,
    context: LeafContext,
  ): Promise<string> {
    const ext = extensionFor(response.finalUrl, response.contentType, response.body)
    const base = segment(new URL(response.finalUrl).pathname.split('/').pop() || 'download')
    let name = base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`
    if (this.fileNames.has(name.toLowerCase()))
      name = name.replace(/(\.[^.]+)$/, `-${hash(response.url)}$1`)
    this.fileNames.add(name.toLowerCase())
    const file = `files/${name}`
    const path = this.inside(file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, response.body)
    const quarantined = await quarantine(path)

    let text: string | undefined
    let textError: string | undefined
    if (ext === 'pdf') {
      const binary = await findPdftotext()
      if (binary) {
        try {
          const { stdout } = await run(binary, ['-layout', '-enc', 'UTF-8', path, '-'], {
            maxBuffer: 64 * 1024 * 1024,
            timeout: PDFTOTEXT_TIMEOUT_MS,
            killSignal: 'SIGKILL',
          })
          text = stdout
          await writeFile(path.replace(/\.pdf$/i, '.txt'), stdout)
        } catch (error) {
          textError = error instanceof Error ? error.message.split('\n')[0] : String(error)
        }
      }
    }
    await this.append('files.jsonl', {
      url: response.url,
      file,
      kind,
      contentType: response.contentType,
      bytes: response.body.byteLength,
      truncated: response.truncated,
      ...context,
      ...(text !== undefined ? { text } : {}),
      ...(textError !== undefined ? { textError } : {}),
      ...(quarantined ? {} : { quarantine: false }),
    })
    return file
  }

  async finish(run: Record<string, unknown>): Promise<void> {
    await Promise.all(this.writes.values())
    for (const table of this.tables.values()) {
      const lines = [['page', 'heading', 'caption', ...table.header], ...table.rows]
      const path = this.inside(table.csv)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, `${lines.map((line) => line.map(csvCell).join(',')).join('\n')}\n`)
    }
    const report = this.writeErrors.length > 0 ? { ...run, writeErrors: this.writeErrors } : run
    await writeFile(this.inside('run.json'), `${JSON.stringify(report, null, 2)}\n`)
  }
}
