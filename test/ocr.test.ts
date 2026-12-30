import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  ENGINE_VERSION,
  findEngine,
  NO_ENGINE,
  type OcrResult,
  parseTesseractTsv,
  runOcr,
  visionHelper,
} from '../src/ocr.ts'
import { available, hasBinary, jsonl, tempDir } from './helpers.ts'
import { type FixtureServer, startFixture } from './server.ts'

const CHART = join(import.meta.dirname, 'fixtures', 'ocr', 'chart.png')
const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')
const runCli = promisify(execFile)

const vision = available('vision', platform() === 'darwin' && hasBinary('swiftc'))
const tesseract = available('tesseract', hasBinary('tesseract'))

// One helper build for the whole file, outside the user's cache, with time for a cold compile.
const HELPER_DIR = join(tmpdir(), 'trawl-test-vision-helper')
beforeAll(async () => {
  if (!vision) return
  const helper = await visionHelper(HELPER_DIR)
  // macOS checks a freshly built binary on its first launch, which can outlast a test's timeout.
  execFileSync(helper, [CHART], { stdio: 'ignore' })
}, 300_000)

/** A crawl directory holding the chart, a 16×16 icon and an SVG. */
async function crawlDir() {
  const dir = await tempDir()
  await mkdir(join(dir, 'images'))
  await copyFile(CHART, join(dir, 'images', 'aaaaaaaaaaaa.png'))
  const icon = Buffer.alloc(40)
  icon.writeUInt32BE(0x89504e47, 0)
  icon.writeUInt32BE(16, 16)
  icon.writeUInt32BE(16, 20)
  await writeFile(join(dir, 'images', 'bbbbbbbbbbbb.png'), icon)
  await writeFile(join(dir, 'images', 'cccccccccccc.svg'), '<svg/>')
  const rows = [
    {
      src: 'https://e.com/chart.png',
      file: 'images/aaaaaaaaaaaa.png',
      page: 'https://e.com/',
      alt: 'Chart',
    },
    { src: 'https://e.com/icon.png', file: 'images/bbbbbbbbbbbb.png', page: 'https://e.com/' },
    { src: 'https://e.com/logo.svg', file: 'images/cccccccccccc.svg', page: 'https://e.com/' },
  ]
  await writeFile(join(dir, 'images.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'))
  return dir
}

describe('parseTesseractTsv', () => {
  it('groups words into lines with boxes relative to the page', () => {
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      '1\t1\t0\t0\t0\t0\t0\t0\t200\t100\t-1\t',
      '4\t1\t1\t1\t1\t0\t10\t20\t100\t10\t-1\t',
      '5\t1\t1\t1\t1\t1\t10\t20\t40\t10\t90\tWeek',
      '5\t1\t1\t1\t1\t2\t60\t20\t10\t10\t80\t1',
      '4\t1\t1\t1\t2\t0\t10\t50\t20\t10\t-1\t',
      '5\t1\t1\t1\t2\t1\t10\t50\t20\t10\t-1\t ',
    ].join('\n')
    const result = parseTesseractTsv(tsv)
    expect(result.width).toBe(200)
    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]).toMatchObject({ text: 'Week 1', box: [0.05, 0.2, 0.5, 0.1] })
    expect(result.lines[0]?.confidence).toBeCloseTo(0.85)
    expect(result.text).toBe('Week 1')
  })
})

describe.each([
  ['vision', vision],
  ['tesseract', tesseract],
] as const)('%s engine', (engine, present) => {
  it.skipIf(!present)('reads the title, values and axis labels of a chart', async () => {
    const dir = await crawlDir()
    const result = await runOcr({
      dir,
      engine,
      log: () => {},
      cacheDir: await tempDir(),
      helperDir: HELPER_DIR,
    })
    expect(result).toMatchObject({ read: 1, skipped: 2, engine })
    const [line] = await jsonl<OcrResult & { file: string; alt: string }>(join(dir, 'ocr.jsonl'))
    expect(line?.file).toBe('images/aaaaaaaaaaaa.png')
    expect(line?.alt).toBe('Chart')
    for (const text of ['Cortisol by week', '20', '14', 'Week 1', 'Week 8']) {
      expect(line?.text).toContain(text)
    }
    const title = line?.lines.find((l) => l.text === 'Cortisol by week')
    expect(title?.box?.[1]).toBeLessThan(0.15)
  })

  it.skipIf(!present)('reads each image once, and reuses cached text elsewhere', async () => {
    const cacheDir = await tempDir()
    const first = await crawlDir()
    await runOcr({ dir: first, engine, log: () => {}, cacheDir, helperDir: HELPER_DIR })
    const again = await runOcr({
      dir: first,
      engine,
      log: () => {},
      cacheDir,
      helperDir: HELPER_DIR,
    })
    expect(again.read).toBe(0)
    const second = await crawlDir()
    await runOcr({ dir: second, engine, log: () => {}, cacheDir, helperDir: HELPER_DIR })
    const [line] = await jsonl<{ cached: boolean }>(join(second, 'ocr.jsonl'))
    expect(line?.cached).toBe(true)
  })
})

/** A fake command: an executable shell script called `name` in `dir`. */
async function fakeTool(dir: string, name: string, script: string): Promise<void> {
  await writeFile(join(dir, name), `#!/bin/sh\n${script}\n`)
  await chmod(join(dir, name), 0o755)
}

/**
 * A helper folder holding a stand-in for the Vision helper, under the name `visionHelper` looks
 * for. It answers `stub` for each image and exits 1 on an image whose name starts with `crash`.
 * `before` runs first on every call.
 */
async function stubHelper(before = ''): Promise<string> {
  const dir = await tempDir()
  const source = await readFile(join(import.meta.dirname, '..', 'src', 'ocr', 'vision-ocr.swift'))
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 12)
  await fakeTool(
    dir,
    `vision-ocr-${hash}`,
    `${before}
for path in "$@"; do
  case "$path" in */images/crash*) exit 1 ;; esac
  printf '{"path":"%s","width":200,"height":100,"lines":[{"text":"stub","confidence":1,"box":null}]}\\n' "$path"
done`,
  )
  return dir
}

/** A crawl directory with one copy of the chart per name, listed in images.jsonl in order. */
async function chartDir(names: string[]): Promise<string> {
  const dir = await tempDir()
  await mkdir(join(dir, 'images'))
  const rows = []
  for (const name of names) {
    await copyFile(CHART, join(dir, 'images', `${name}.png`))
    rows.push({
      src: `https://e.com/${name}.png`,
      file: `images/${name}.png`,
      page: 'https://e.com/',
    })
  }
  await writeFile(join(dir, 'images.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`)
  return dir
}

describe.skipIf(!vision)('runOcr with a stand-in Vision helper', () => {
  it('keeps what a crashed batch printed and reads the rest one at a time', async () => {
    const helperDir = await stubHelper('echo "$#" >> "$(dirname "$0")/calls"')
    const dir = await chartDir(['aaaaaaaaaaaa', 'crashcrash00', 'cccccccccccc'])
    const result = await runOcr({
      dir,
      engine: 'vision',
      log: () => {},
      cacheDir: await tempDir(),
      helperDir,
    })
    expect(result).toMatchObject({ read: 2, skipped: 0, engine: 'vision' })
    const rows = await jsonl<{ sha: string; text?: string; error?: string }>(join(dir, 'ocr.jsonl'))
    expect(rows.map((row) => [row.sha, row.text ?? row.error])).toEqual([
      ['aaaaaaaaaaaa', 'stub'],
      ['crashcrash00', 'vision helper exited with 1'],
      ['cccccccccccc', 'stub'],
    ])
    // The whole batch, then the crash alone, then the image after it alone.
    expect(await readFile(join(helperDir, 'calls'), 'utf8')).toBe('3\n1\n1\n')
  })

  it('writes each batch of 40 to ocr.jsonl before reading the next', async () => {
    const dir = await chartDir(Array.from({ length: 41 }, (_, i) => String(i).padStart(12, '0')))
    const helperDir = await stubHelper(
      `cat "${dir}/ocr.jsonl" 2>/dev/null | wc -l | tr -d ' ' >> "$(dirname "$0")/seen"`,
    )
    const result = await runOcr({
      dir,
      engine: 'vision',
      log: () => {},
      cacheDir: await tempDir(),
      helperDir,
    })
    expect(result.read).toBe(41)
    expect(await readFile(join(helperDir, 'seen'), 'utf8')).toBe('0\n40\n')
  })

  it('reads an image again when its earlier attempt failed', async () => {
    const dir = await chartDir(['aaaaaaaaaaaa'])
    const failed = {
      sha: 'aaaaaaaaaaaa',
      file: 'images/aaaaaaaaaaaa.png',
      engine: 'vision',
      version: ENGINE_VERSION,
      error: 'vision helper exited with 1',
    }
    await writeFile(join(dir, 'ocr.jsonl'), `${JSON.stringify(failed)}\n`)
    const result = await runOcr({
      dir,
      engine: 'vision',
      log: () => {},
      cacheDir: await tempDir(),
      helperDir: await stubHelper(),
    })
    expect(result.read).toBe(1)
  })

  it('skips a line cut short in images.jsonl or ocr.jsonl, and appends after it', async () => {
    const dir = await chartDir(['aaaaaaaaaaaa'])
    await appendFile(join(dir, 'images.jsonl'), '{"src":"https://e.com/b.png","fi')
    await writeFile(join(dir, 'ocr.jsonl'), '{"sha":"zzzz')
    const lines: string[] = []
    const result = await runOcr({
      dir,
      engine: 'vision',
      log: (line) => lines.push(line),
      cacheDir: await tempDir(),
      helperDir: await stubHelper(),
    })
    expect(result.read).toBe(1)
    expect(lines).toContain('Skipped 1 unreadable line in images.jsonl.')
    expect(lines).toContain('Skipped 1 unreadable line in ocr.jsonl.')
    const [cut, row] = (await readFile(join(dir, 'ocr.jsonl'), 'utf8')).split('\n')
    expect(cut).toBe('{"sha":"zzzz')
    expect(JSON.parse(row ?? '')).toMatchObject({ sha: 'aaaaaaaaaaaa', text: 'stub' })
  })

  it('reads the same bytes once when two rows name them with different extensions', async () => {
    const dir = await chartDir(['aaaaaaaaaaaa'])
    await copyFile(CHART, join(dir, 'images', 'aaaaaaaaaaaa.jpg'))
    const row = {
      src: 'https://e.com/a.jpeg',
      file: 'images/aaaaaaaaaaaa.jpg',
      page: 'https://e.com/',
    }
    await appendFile(join(dir, 'images.jsonl'), `${JSON.stringify(row)}\n`)
    const result = await runOcr({
      dir,
      engine: 'vision',
      log: () => {},
      cacheDir: await tempDir(),
      helperDir: await stubHelper(),
    })
    expect(result.read).toBe(1)
    const rows = await jsonl<{ file: string }>(join(dir, 'ocr.jsonl'))
    expect(rows.map((r) => r.file)).toEqual(['images/aaaaaaaaaaaa.png'])
  })
})

describe.skipIf(platform() !== 'darwin')('finding the OCR engine', () => {
  const PATH = process.env.PATH
  afterEach(() => {
    process.env.PATH = PATH
  })

  it('does not count the swiftc stub as Vision when the Xcode tools are missing', async () => {
    const bin = await tempDir()
    await fakeTool(bin, 'swiftc', 'exit 0')
    await fakeTool(
      bin,
      'xcode-select',
      'echo "xcode-select: error: no developer tools" >&2\nexit 2',
    )
    await fakeTool(bin, 'xcrun', 'exit 1')
    process.env.PATH = bin
    expect(await findEngine('auto')).toBeNull()
    expect(await findEngine('vision')).toBeNull()
  })

  it('falls back to tesseract when the Vision helper does not build', async () => {
    const bin = await tempDir()
    await fakeTool(bin, 'xcode-select', 'echo /Library/Developer/CommandLineTools')
    // Finds swiftc, then fails to compile with it.
    await fakeTool(bin, 'xcrun', `[ "$1" = swiftc ] && exit 1\necho "${bin}/swiftc"`)
    await fakeTool(bin, 'swiftc', 'exit 1')
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      '1\t1\t0\t0\t0\t0\t0\t0\t200\t100\t-1\t',
      '4\t1\t1\t1\t1\t0\t10\t20\t100\t10\t-1\t',
      '5\t1\t1\t1\t1\t1\t10\t20\t40\t10\t90\tfake',
    ].join('\n')
    await fakeTool(bin, 'tesseract', `printf '%s\\n' '${tsv}'`)
    process.env.PATH = bin
    const dir = await chartDir(['aaaaaaaaaaaa'])
    const lines: string[] = []
    const result = await runOcr({
      dir,
      log: (line) => lines.push(line),
      cacheDir: await tempDir(),
      helperDir: await tempDir(),
    })
    expect(result).toMatchObject({ read: 1, engine: 'tesseract' })
    expect(lines.filter((line) => line.startsWith('Vision helper did not build'))).toHaveLength(1)
    const [row] = await jsonl<{ engine: string; text: string }>(join(dir, 'ocr.jsonl'))
    expect(row).toMatchObject({ engine: 'tesseract-eng', text: 'fake' })
    const explicit = runOcr({
      dir,
      engine: 'vision',
      log: () => {},
      cacheDir: await tempDir(),
      helperDir: await tempDir(),
    })
    await expect(explicit).rejects.toThrow('Command failed')
  })
})

describe('trawl --ocr', () => {
  let site: FixtureServer
  beforeAll(async () => {
    site = await startFixture()
  })
  afterAll(() => site.close())

  /** Runs the CLI on a fixture page with `env` added, resolving to its exit code and stderr. */
  async function crawlWithOcr(env: Record<string, string>) {
    const out = join(await tempDir(), 'out')
    const args = [CLI, `${site.url}/chain/0.html`, '--ocr', '--no-cache', '--delay', '0', '-o', out]
    const ran = await runCli(process.execPath, args, { env: { ...process.env, ...env } }).then(
      ({ stderr }) => ({ code: 0, stderr }),
      (error: { code?: number; stderr?: string }) => ({
        code: error.code,
        stderr: error.stderr ?? '',
      }),
    )
    return { ...ran, out }
  }

  it('exits 2 before crawling when no OCR engine is installed', async () => {
    const before = site.requests.length
    const ran = await crawlWithOcr({ PATH: await tempDir() })
    expect(ran.code).toBe(2)
    expect(ran.stderr).toBe(`${NO_ENGINE}\n`)
    expect(site.requests.length).toBe(before)
    expect(existsSync(ran.out)).toBe(false)
  })

  it('reports an OCR failure in one line and exits 1', async () => {
    const bin = await tempDir()
    await fakeTool(bin, 'tesseract', 'exit 1')
    // A cache folder under a plain file cannot be made, so OCR fails after the crawl.
    const blocker = join(await tempDir(), 'file')
    await writeFile(blocker, '')
    const ran = await crawlWithOcr({ PATH: bin, TRAWL_CACHE_DIR: blocker })
    expect(ran.stderr).toMatch(/^1 pages, .*, 0 failed$/m)
    expect(ran.stderr).toMatch(/^OCR failed: ENOTDIR/m)
    expect(ran.stderr).not.toMatch(/^\s+at /m)
    expect(ran.code).toBe(1)
  })
})

describe('trawl ocr', () => {
  /** Runs `trawl ocr` with a temporary cache and `env` added, resolving to its exit and stderr. */
  async function ocr(args: string[], env: Record<string, string> = {}) {
    const cache = { TRAWL_CACHE_DIR: await tempDir() }
    return runCli(process.execPath, [CLI, 'ocr', ...args], {
      env: { ...process.env, ...cache, ...env },
    }).then(
      ({ stderr }) => ({ code: 0, stderr }),
      (error: { code?: number; stderr?: string }) => ({
        code: error.code,
        stderr: error.stderr ?? '',
      }),
    )
  }

  it.each([
    ['no OCR engine', [], NO_ENGINE],
    [
      'no tesseract for --engine tesseract',
      ['--engine', 'tesseract'],
      'OCR engine "tesseract" is not available here.',
    ],
  ])('exits 2 in one line with %s', async (_case, extra, message) => {
    // An empty PATH hides every engine.
    const ran = await ocr([await chartDir(['aaaaaaaaaaaa']), ...extra], { PATH: await tempDir() })
    expect(ran).toEqual({ code: 2, stderr: `${message}\n` })
  })

  it('exits 2 on a folder that does not exist, and on a file', async () => {
    const env = { PATH: await tempDir() }
    const missing = join(await tempDir(), 'nowhere')
    expect(await ocr([missing], env)).toEqual({ code: 2, stderr: `No such folder: ${missing}\n` })
    const file = join(await tempDir(), 'file')
    await writeFile(file, '')
    expect(await ocr([file], env)).toEqual({ code: 2, stderr: `Not a folder: ${file}\n` })
  })

  it('reports a failure in one line and exits 1', async () => {
    const bin = await tempDir()
    await fakeTool(bin, 'tesseract', 'exit 1')
    // A cache folder under a plain file cannot be made, so OCR fails before reading.
    const blocker = join(await tempDir(), 'file')
    await writeFile(blocker, '')
    const dir = await chartDir(['aaaaaaaaaaaa'])
    const ran = await ocr([dir, '--engine', 'tesseract'], { PATH: bin, TRAWL_CACHE_DIR: blocker })
    expect(ran.stderr).toMatch(/^OCR failed: ENOTDIR/m)
    expect(ran.stderr).not.toMatch(/^\s+at /m)
    expect(ran.code).toBe(1)
  })
})
