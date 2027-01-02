import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { promisify } from 'node:util'
import type { FetchedResponse } from './fetch-http.ts'
import type { LeafKind, PageRecord, TableRecord } from './types.ts'

const run = promisify(execFile)

/** Why a PDF has no text on a machine without the tool. */
export const NO_PDFTOTEXT = 'pdftotext is not installed'

/** A PDF that pdftotext cannot finish in this time gets no text, and a note saying why. */
const PDFTOTEXT_TIMEOUT_MS = 60_000
/** The most that pdftotext may write for one PDF, as text or as errors. */
const PDFTOTEXT_MAX_BYTES = 64 * 1024 * 1024
const MAX_REASON = 200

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

const FOLDERS = ['pages', 'tables', 'images', 'files'] as const
const FILES = ['pages.jsonl', 'images.jsonl', 'files.jsonl', 'ocr.jsonl', 'run.json'] as const

/**
 * A file that a run or `trawl ocr` writes, relative to the output folder. Every write takes one,
 * so a new name must be added above, and a folder that holds it is then refused.
 */
export type OutputFile = (typeof FILES)[number] | `${(typeof FOLDERS)[number]}/${string}`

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
  csv: OutputFile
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
 * Why pdftotext gave no text for the PDF at `path`, in one short line. Node's own message is only
 * the command, so the reason comes from what the tool wrote. It should not show the folders of this
 * machine, so all from the first path up to the last file name is cut.
 */
export function pdfFailure(
  error: unknown,
  path: string,
  { timeout, maxBuffer }: { timeout: number; maxBuffer: number },
): string {
  const { code, killed, signal, stderr, syscall } = error as {
    code?: string | number | null
    killed?: boolean
    signal?: string | null
    stderr?: string
    syscall?: string
  }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return `pdftotext gave more than ${maxBuffer / 1024 ** 2} MB of output`
  }
  if (killed) return `pdftotext took longer than ${timeout / 1000} s`
  if (syscall?.startsWith('spawn')) return `pdftotext could not be started (${code})`
  const lines = (stderr ?? '').split('\n').filter((line) => line.trim() !== '')
  // Warnings come first for some files, and say nothing about the failure.
  const said = lines.find((line) => /error/i.test(line)) ?? lines[0]
  // Without `stderr` the tool did its work, and saving the text failed: the message is the system's.
  const silent = `pdftotext failed without a reason (${signal ?? `exit code ${code}`})`
  const reason = said ?? (stderr === undefined ? message(error) : silent)
  return (
    reason
      .replaceAll(path, basename(path))
      .replace(/\s+/g, ' ')
      // Not the slash in `I/O Error`.
      .replace(/(?<!\w)\/.*\//, '')
      .trim()
      .slice(0, MAX_REASON)
      .replace(/[\ud800-\udbff]$/, '')
  )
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

async function endsWithNewline(path: string): Promise<boolean> {
  const body = await readFile(path).catch(() => Buffer.alloc(0))
  return body.length === 0 || body.at(-1) === 0x0a
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The output folder cannot be used: a usage error, found before any request. */
export class OutputFolderError extends Error {}

export interface WriteError {
  file: OutputFile
  error: string
}

/** Names each lost file on the screen. True when `run.json` is one, so the command must exit 1. */
export function logLost(lost: WriteError[], log: (line: string) => void): boolean {
  for (const { file, error } of lost) log(`note ${file}: not written: ${error}`)
  return lost.some(({ file }) => file === 'run.json')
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
  private failedAppends = new Set<string>()
  private writeErrors: WriteError[] = []
  /** PDFs saved without their text because pdftotext is not installed. */
  pdfsWithoutTool = 0

  constructor(dir: string, primaryHost: string | null) {
    this.dir = dir
    this.primaryHost = primaryHost
  }

  /**
   * Makes the folder and claims it for this run by creating `pages.jsonl`, which fails when it
   * exists. So two runs never share a folder, even when they start together. A folder that holds
   * anything else a run writes is refused first, before it is changed.
   */
  async init(): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true })
    } catch (error) {
      throw new OutputFolderError(`Cannot use ${this.dir} as the output folder: ${message(error)}`)
    }
    const found = await this.alreadyThere()
    // `pages.jsonl` is what every run leaves, so the claim below names that folder a run.
    if (found.length > 0 && !found.includes('pages.jsonl')) {
      const names = found.join(', ').replace(/, ([^,]+)$/, ' and $1')
      throw new OutputFolderError(
        `${this.dir} already holds ${names}, which a run writes. Give -o a new folder, or leave -o out.`,
      )
    }
    try {
      await writeFile(this.inside('pages.jsonl'), '', { flag: 'wx' })
    } catch (error) {
      throw new OutputFolderError(
        (error as NodeJS.ErrnoException).code === 'EEXIST'
          ? `${this.dir} already holds a run. Give -o a new folder, or leave -o out.`
          : `Cannot write in ${this.dir}: ${message(error)}`,
      )
    }
  }

  /**
   * What the folder holds under a name that a run writes. Asking for each name, and not reading
   * the folder, also finds `Run.json` on a disk where that is the same file.
   */
  private async alreadyThere(): Promise<string[]> {
    const names = [...FOLDERS, ...FILES]
    const there = await Promise.all(
      names.map((name) =>
        lstat(join(this.dir, name)).then(
          () => true,
          () => false,
        ),
      ),
    )
    return names.filter((_, i) => there[i])
  }

  /** The absolute path for `file`, which must stay inside this run's directory. */
  private inside(file: OutputFile): string {
    const path = join(this.dir, file)
    const rel = relative(this.dir, path)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Refusing to write outside ${this.dir}: ${file}`)
    }
    return path
  }

  /**
   * Appends stay in order per file. A failed append rejects for its caller and is recorded for
   * `run.json`; the next append to the same file is still tried, on a line of its own when the
   * failed one was cut short.
   */
  private append(name: OutputFile, value: unknown): Promise<void> {
    const previous = this.writes.get(name) ?? Promise.resolve()
    const path = this.inside(name)
    const next = previous.then(async () => {
      const cut = this.failedAppends.delete(name) && !(await endsWithNewline(path))
      await appendFile(path, `${cut ? '\n' : ''}${JSON.stringify(value)}\n`)
    })
    this.writes.set(
      name,
      next.catch((error: unknown) => {
        this.failedAppends.add(name)
        this.writeErrors.push({ file: name, error: message(error) })
      }),
    )
    return next
  }

  /**
   * A path under `pages/` no other owner has, even on a case-insensitive disk. A crawl's owner
   * is the page's URL; `trawl extract` passes the saved file, so two copies of a page keep both.
   */
  private reservePagePath(url: string, owner: string): OutputFile {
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
    const file: OutputFile = `images/${hash(response.body, 12)}.${ext}`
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
      truncated: response.truncated,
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
    const file: OutputFile = `files/${name}`
    const path = this.inside(file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, response.body)
    const quarantined = await quarantine(path)

    let text: string | undefined
    let textError: string | undefined
    if (ext === 'pdf') {
      const binary = await findPdftotext()
      if (binary) {
        const limits = { maxBuffer: PDFTOTEXT_MAX_BYTES, timeout: PDFTOTEXT_TIMEOUT_MS }
        try {
          const { stdout } = await run(binary, ['-layout', '-enc', 'UTF-8', path, '-'], {
            ...limits,
            killSignal: 'SIGKILL',
          })
          text = stdout
          await writeFile(path.replace(/\.pdf$/i, '.txt'), stdout)
        } catch (error) {
          textError = pdfFailure(error, path, limits)
        }
      } else {
        textError = NO_PDFTOTEXT
        this.pdfsWithoutTool++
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

  /** Writes the tables and `run.json`. Returns every write of the run that failed. */
  async finish(run: Record<string, unknown>): Promise<WriteError[]> {
    await Promise.all(this.writes.values())
    for (const table of this.tables.values()) {
      const lines = [['page', 'heading', 'caption', ...table.header], ...table.rows]
      const path = this.inside(table.csv)
      try {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, `${lines.map((line) => line.map(csvCell).join(',')).join('\n')}\n`)
      } catch (error) {
        this.writeErrors.push({ file: table.csv, error: message(error) })
      }
    }
    const report = this.writeErrors.length > 0 ? { ...run, writeErrors: this.writeErrors } : run
    try {
      await writeFile(this.inside('run.json'), `${JSON.stringify(report, null, 2)}\n`)
    } catch (error) {
      this.writeErrors.push({ file: 'run.json', error: message(error) })
    }
    return this.writeErrors
  }
}
