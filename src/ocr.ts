import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { platform } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { defaultCacheDir } from './cache.ts'
import { imageSize } from './image-size.ts'
import type { OutputFile } from './output.ts'

const run = promisify(execFile)

export type OcrEngine = 'vision' | 'tesseract'

export interface OcrLine {
  text: string
  /** 0 to 1. */
  confidence: number
  /** x, y, width, height as fractions of the image, from its top-left corner. */
  box: [number, number, number, number] | null
}

export interface OcrResult {
  width: number | null
  height: number | null
  lines: OcrLine[]
  text: string
}

/** Bump when the helper or the parsing changes, so cached results are not reused across them. */
export const ENGINE_VERSION = 2
const SUPPORTED = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.tif', '.tiff', '.bmp'])
const MIN_WIDTH = 48
const MIN_HEIGHT = 16
const BATCH = 40
const SWIFT_SOURCE = new URL('./ocr/vision-ocr.swift', import.meta.url)

async function which(binary: string): Promise<string | null> {
  return run('/usr/bin/which', [binary])
    .then(({ stdout }) => stdout.trim() || null)
    .catch(() => null)
}

/**
 * The real swiftc. Without the Xcode tools, /usr/bin/swiftc is only a stub that offers to
 * install them, so ask xcode-select whether the tools are there, then xcrun where swiftc is.
 */
async function swiftCompiler(): Promise<string | null> {
  const tools = await run('xcode-select', ['-p']).then(
    () => true,
    () => false,
  )
  if (!tools) return null
  return run('xcrun', ['--find', 'swiftc'])
    .then(({ stdout }) => stdout.trim() || null)
    .catch(() => null)
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

/**
 * The Vision helper, compiled once from `src/ocr/vision-ocr.swift` into the cache and
 * recompiled whenever the source changes. Needs swiftc, which ships with the Xcode tools.
 */
export async function visionHelper(binDir = join(defaultCacheDir(), 'bin')): Promise<string> {
  const source = await readFile(SWIFT_SOURCE)
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 12)
  const target = join(binDir, `vision-ocr-${hash}`)
  if (await exists(target)) return target
  if (!(await swiftCompiler())) {
    throw new Error('swiftc not found; install the Xcode command line tools')
  }
  await mkdir(binDir, { recursive: true })
  const building = `${target}.${process.pid}.tmp`
  // Through xcrun, which hands swiftc the SDK of the selected Xcode. The toolchain's swiftc on
  // its own cannot always find the standard library (as on GitHub's macOS runners).
  await run('xcrun', ['swiftc', '-O', fileURLToPath(SWIFT_SOURCE), '-o', building], {
    timeout: 180_000,
  })
  await rename(building, target)
  return target
}

export const NO_ENGINE =
  'No OCR engine: install the Xcode command line tools (Apple Vision) or tesseract.'

/** Apple Vision on a Mac with the Xcode tools, else tesseract, else nothing. */
export async function findEngine(preferred: 'auto' | OcrEngine): Promise<OcrEngine | null> {
  const vision = platform() === 'darwin' && (await swiftCompiler()) !== null
  const tesseract = (await which('tesseract')) !== null
  if (preferred === 'vision') return vision ? 'vision' : null
  if (preferred === 'tesseract') return tesseract ? 'tesseract' : null
  return vision ? 'vision' : tesseract ? 'tesseract' : null
}

/** Top to bottom, then left to right, treating lines that overlap vertically as one row. */
function readingOrder(lines: OcrLine[]): OcrLine[] {
  return [...lines].sort((a, b) => {
    if (!a.box || !b.box) return 0
    const sameRow = Math.abs(a.box[1] - b.box[1]) < Math.min(a.box[3], b.box[3]) / 2
    return sameRow ? a.box[0] - b.box[0] : a.box[1] - b.box[1]
  })
}

function result(width: number | null, height: number | null, lines: OcrLine[]): OcrResult {
  const ordered = readingOrder(lines.filter((line) => line.text.trim() !== ''))
  return { width, height, lines: ordered, text: ordered.map((line) => line.text).join('\n') }
}

/** A saved result, or null when there is none or the file is damaged, so the image is read again. */
async function readCached(path: string): Promise<OcrResult | null> {
  try {
    const saved = JSON.parse(await readFile(path, 'utf8')) as OcrResult | null
    return Array.isArray(saved?.lines) ? saved : null
  } catch {
    return null
  }
}

type OcrRead = Map<string, OcrResult | { error: string }>

/** One line of the helper's output, or null for a line cut short or not JSON. */
function visionLine(line: string): [string, OcrResult | { error: string }] | null {
  let parsed: { path?: unknown; error?: string; width?: number; height?: number; lines?: OcrLine[] }
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof parsed?.path !== 'string') return null
  return [
    parsed.path,
    parsed.error
      ? { error: parsed.error }
      : result(parsed.width ?? null, parsed.height ?? null, parsed.lines ?? []),
  ]
}

/**
 * One helper run over `paths`. When it crashes or times out, the lines it printed are kept and
 * the images it did not answer for are read again one at a time, so one bad image fails alone.
 */
async function visionBatch(helper: string, paths: string[]): Promise<OcrRead> {
  const ran = await run(helper, paths, { maxBuffer: 64 * 1024 * 1024, timeout: 600_000 }).then(
    ({ stdout }) => ({ stdout, failure: null }),
    (error: Error & { stdout?: string; code?: unknown; signal?: unknown }) => ({
      stdout: error.stdout ?? '',
      failure: error.signal
        ? `vision helper stopped by ${error.signal}`
        : `vision helper exited with ${error.code}`,
    }),
  )
  const out: OcrRead = new Map()
  for (const line of ran.stdout.split('\n')) {
    const entry = visionLine(line)
    if (entry) out.set(entry[0], entry[1])
  }
  if (ran.failure === null) return out
  for (const path of paths) {
    if (out.has(path)) continue
    if (paths.length === 1) out.set(path, { error: ran.failure })
    else for (const [key, value] of await visionBatch(helper, [path])) out.set(key, value)
  }
  return out
}

async function ocrWithVision(helper: string, paths: string[]): Promise<OcrRead> {
  const out: OcrRead = new Map()
  for (let i = 0; i < paths.length; i += BATCH) {
    for (const [path, value] of await visionBatch(helper, paths.slice(i, i + BATCH))) {
      out.set(path, value)
    }
  }
  return out
}

/** Lines from tesseract's TSV output, with boxes made relative to the page. */
export function parseTesseractTsv(tsv: string): OcrResult {
  let width: number | null = null
  let height: number | null = null
  const lines = new Map<string, { words: string[]; confidences: number[]; box: number[] }>()
  for (const row of tsv.split('\n').slice(1)) {
    const cells = row.split('\t')
    if (cells.length < 12) continue
    const [level, , block, paragraph, line, , left, top, w, h, conf, ...rest] = cells
    const key = `${block}.${paragraph}.${line}`
    const box = [left, top, w, h].map(Number)
    if (level === '1') {
      width = box[2] ?? null
      height = box[3] ?? null
    } else if (level === '4') {
      lines.set(key, { words: [], confidences: [], box })
    } else if (level === '5') {
      const text = rest.join('\t').trim()
      const confidence = Number(conf)
      const entry = lines.get(key)
      if (entry && text && confidence >= 0) {
        entry.words.push(text)
        entry.confidences.push(confidence / 100)
      }
    }
  }
  const out: OcrLine[] = []
  for (const { words, confidences, box } of lines.values()) {
    if (words.length === 0) continue
    const [x = 0, y = 0, w = 0, h = 0] = box
    out.push({
      text: words.join(' '),
      confidence: confidences.reduce((sum, c) => sum + c, 0) / confidences.length,
      box: width && height ? [x / width, y / height, w / width, h / height] : null,
    })
  }
  return result(width, height, out)
}

/**
 * Reads each image with sparse-text layout (`--psm 12`): a web image is mostly short labels
 * scattered across a picture, such as a chart's values. The default page layout keeps or drops
 * a short label beside a bar depending on the tesseract release; sparse layout reads it on each.
 * It also detects orientation when tesseract's `osd` data is installed, and warns without it.
 */
async function ocrWithTesseract(paths: string[], lang: string): Promise<OcrRead> {
  const out: OcrRead = new Map()
  for (const path of paths) {
    try {
      const args = [path, 'stdout', '-l', lang, '--psm', '12', 'tsv']
      const { stdout } = await run('tesseract', args, {
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120_000,
      })
      out.set(path, parseTesseractTsv(stdout))
    } catch (error) {
      out.set(path, { error: error instanceof Error ? error.message : String(error) })
    }
  }
  return out
}

interface ImageRow {
  src: string
  file: string
  page: string
  alt?: string
  caption?: string
}

/**
 * The rows of a JSONL file, skipping lines that do not parse: a run cut short can leave half a
 * line. `unterminated` says the file does not end in a newline, so the next append needs one.
 */
async function readJsonl<T>(
  path: string,
): Promise<{ rows: T[]; bad: number; unterminated: boolean }> {
  const text = await readFile(path, 'utf8').catch(() => '')
  const rows: T[] = []
  let bad = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      rows.push(JSON.parse(line) as T)
    } catch {
      bad++
    }
  }
  return { rows, bad, unterminated: text !== '' && !text.endsWith('\n') }
}

export interface OcrOptions {
  dir: string
  engine?: 'auto' | OcrEngine
  /** tesseract language codes, e.g. `eng` or `eng+fin`. Vision detects the language itself. */
  lang?: string
  limit?: number
  log: (line: string) => void
  cacheDir?: string
  /** Where the compiled Vision helper lives; defaults to the cache's bin folder. */
  helperDir?: string
}

/**
 * Read the text in a crawl's images on this machine, free and offline, and append one result
 * per image to `ocr.jsonl`: every line of text with its confidence and position. It reads
 * labels and printed numbers; it does not understand a chart's axes or series.
 */
export async function runOcr(
  options: OcrOptions,
): Promise<{ read: number; skipped: number; engine: OcrEngine }> {
  const cacheDir = options.cacheDir ?? defaultCacheDir()
  let engine = await findEngine(options.engine ?? 'auto')
  if (!engine) {
    throw new Error(
      options.engine && options.engine !== 'auto'
        ? `OCR engine "${options.engine}" is not available here.`
        : NO_ENGINE,
    )
  }
  let helper = ''
  if (engine === 'vision') {
    try {
      helper = await visionHelper(options.helperDir)
    } catch (error) {
      const auto = (options.engine ?? 'auto') === 'auto'
      if (!auto || (await findEngine('tesseract')) === null) throw error
      const reason = error instanceof Error ? error.message.split('\n')[0] : String(error)
      options.log(`Vision helper did not build (${reason}); using tesseract.`)
      engine = 'tesseract'
    }
  }
  const lang = options.lang ?? 'eng'
  const variant = engine === 'tesseract' ? `tesseract-${lang}` : 'vision'

  const ocrFile = join(options.dir, 'ocr.jsonl' satisfies OutputFile)
  const previous = await readJsonl<{
    sha: string
    engine: string
    version: number
    error?: string
  }>(ocrFile)
  // A failed read is not done: the next run tries that image again.
  const done = new Set(
    previous.rows
      .filter((r) => r.engine === variant && r.version === ENGINE_VERSION && r.error === undefined)
      .map((r) => r.sha),
  )
  const images = await readJsonl<ImageRow>(join(options.dir, 'images.jsonl'))
  for (const [name, bad] of [
    ['ocr.jsonl', previous.bad],
    ['images.jsonl', images.bad],
  ] as const) {
    if (bad > 0)
      options.log(`Skipped ${bad} unreadable ${bad === 1 ? 'line' : 'lines'} in ${name}.`)
  }
  const seen = new Set<string>()
  const work: (ImageRow & { sha: string; path: string })[] = []
  let skipped = 0
  const unsupported = new Set<string>()
  for (const row of images.rows) {
    // Images are named by their content's hash, so one hash is one read whatever the extension.
    const sha = row.file.replace(/^images\//, '').replace(/\.[^.]+$/, '')
    if (seen.has(sha)) continue
    seen.add(sha)
    const path = join(options.dir, row.file)
    const extension = extname(row.file).toLowerCase()
    if (!SUPPORTED.has(extension)) unsupported.add(extension || 'no extension')
    const data = SUPPORTED.has(extension) ? await readFile(path).catch(() => null) : null
    const size = data ? imageSize(data) : null
    if (!data || (size && (size.width < MIN_WIDTH || size.height < MIN_HEIGHT))) {
      skipped++
      continue
    }
    if (!done.has(sha)) work.push({ ...row, sha, path })
  }
  const todo = options.limit ? work.slice(0, options.limit) : work

  const cacheFile = (sha: string) =>
    join(cacheDir, 'ocr', `${sha}-${variant}-v${ENGINE_VERSION}.json`)
  await mkdir(join(cacheDir, 'ocr'), { recursive: true })
  if (previous.unterminated) await appendFile(ocrFile, '\n')
  let read = 0
  // Each batch is written before the next is read, so a run that stops keeps what it finished.
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH)
    const results: OcrRead = new Map()
    const fresh: typeof batch = []
    for (const item of batch) {
      const cached = await readCached(cacheFile(item.sha))
      if (cached) results.set(item.path, cached)
      else fresh.push(item)
    }
    if (fresh.length > 0) {
      const paths = fresh.map((item) => item.path)
      const got =
        engine === 'vision'
          ? await ocrWithVision(helper, paths)
          : await ocrWithTesseract(paths, lang)
      for (const [path, value] of got) results.set(path, value)
    }
    for (const item of batch) {
      const value = results.get(item.path) ?? { error: 'no result' }
      const cached = !fresh.includes(item)
      if (!('error' in value)) {
        read++
        if (!cached) {
          // Renamed into place, so a run that stops never leaves half a file.
          const writing = `${cacheFile(item.sha)}.${process.pid}.tmp`
          await writeFile(writing, JSON.stringify(value))
          await rename(writing, cacheFile(item.sha))
        }
      }
      await appendFile(
        ocrFile,
        `${JSON.stringify({
          sha: item.sha,
          file: item.file,
          src: item.src,
          page: item.page,
          alt: item.alt ?? '',
          engine: variant,
          version: ENGINE_VERSION,
          ...(cached ? { cached: true } : {}),
          ...value,
        })}\n`,
      )
      options.log(
        'error' in value
          ? `ocr ${item.file}: ${value.error}`
          : `ocr ${item.file}: ${value.lines.length} lines`,
      )
    }
  }
  const formats = unsupported.size > 0 ? ` (not read: ${[...unsupported].sort().join(', ')})` : ''
  options.log(
    `OCR (${variant}): ${read} of ${todo.length} images read, ${skipped} skipped${formats}.`,
  )
  return { read, skipped, engine }
}
