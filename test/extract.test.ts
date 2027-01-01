import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { extractDocument, parseDocument } from '../src/extract/document.ts'
import { extractImages, largestFromSrcset } from '../src/extract/images.ts'
import { extractMeta } from '../src/extract/meta.ts'
import { extractTables } from '../src/extract/tables.ts'
import { accessibleName, blockText } from '../src/extract/text.ts'
import { extractFiles, savedFromUrl } from '../src/extract-files.ts'
import type { PageRecord } from '../src/types.ts'
import { jsonl, tempDir } from './helpers.ts'

const SAVED = join(import.meta.dirname, 'fixtures', 'saved', 'evidence.html')
const URL_ = 'https://evidence.example/supplements/ashwagandha'
const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')

describe('extractDocument', () => {
  it('turns the evidence page into Markdown with the icon values inline', async () => {
    const html = await readFile(SAVED, 'utf8')
    const page = await extractDocument(html, URL_)
    expect(page.markdown).toMatchSnapshot()
    expect(page.markdown).toContain('| Cortisol | A | Strong decrease |')
    expect(page.markdown).not.toContain('Home')
  })

  it('reads tables, headings and JSON-LD from the whole page', async () => {
    const html = await readFile(SAVED, 'utf8')
    const page = await extractDocument(html, URL_)
    expect(page.tables).toMatchSnapshot()
    // Defuddle prefers the JSON-LD headline over <title>, which carries site chrome.
    expect(page).toMatchObject({
      title: 'Ashwagandha',
      author: 'A. Researcher',
      published: '2026-07-30',
      lang: 'en',
      canonical: 'https://evidence.example/evidence.html',
    })
  })
})

describe('pathological pages', () => {
  // A cladogram drawn as tables nested eleven deep. Bare Defuddle's Markdown converter takes
  // over 40 s on it (each level costs about 4.5x), the shape that stalled on Wikipedia's "Flowering plant".
  const nested = (depth: number): string =>
    depth === 0
      ? '<b>Leaf</b>'
      : `<table><tr><td>Clade ${depth}</td><td rowspan="2">${nested(depth - 1)}</td></tr><tr><td>${nested(depth - 1)}</td></tr></table>`
  const html = `<!doctype html><html><body><main><h1>Plants</h1><p>${'Flowering plants are the most diverse group of land plants. '.repeat(10)}</p>${nested(11)}<p>After the tree.</p></main></body></html>`

  // No wall-clock bound: with test files running in parallel this page takes about 10 s, alone
  // about 3 s. A stall reaches the extractor's own time limit, which adds a note, so an empty
  // notes list is what proves the nested tables were flattened in time.
  it('extracts a page of deeply nested tables before the time limit', async () => {
    const page = await extractDocument(html, 'https://plants.example/flowering')
    expect(page.notes).toEqual([])
    expect(page.markdown).toContain('After the tree.')
  })

  it('falls back to the whole page text, with a note, when extraction runs out of time', async () => {
    const page = await extractDocument(html, 'https://plants.example/flowering', { timeoutMs: 1 })
    expect(page.notes).toEqual([
      'Main-content extraction failed or ran out of time; the whole page text stands in.',
    ])
    expect(page.text).toContain('After the tree.')
  })
})

describe('fallback text and layout tables', () => {
  it('keeps text in divs and leaves navigation and hidden text out of the whole page text', async () => {
    const html =
      '<!doctype html><html><body><nav><ul><li>Home</li></ul></nav><div>Price: £5</div><p>Intro</p><div hidden>Gone</div></body></html>'
    const page = await extractDocument(html, 'https://div.example/', { timeoutMs: 1 })
    expect(page.text).toBe('Price: £5\n\nIntro')
    expect(page.wordCount).toBe(3)
  })

  it('falls back to the whole page, with a note, when the main content is under a fifth of it', async () => {
    const listing = (n: number) =>
      `<li><p>Listing ${n}: a two bedroom flat near the river, with a garden and parking.</p></li>`
    const html = `<!doctype html><html><head><title>Flats</title></head><body><main><article><h1>Flats to rent</h1><p>Every flat below is let by the month, and each one has been checked by our own team this week, so the details you read are current.</p></article></main><aside><ul>${Array.from({ length: 12 }, (_, i) => listing(i + 1)).join('')}</ul></aside></body></html>`
    const page = await extractDocument(html, 'https://flats.example/')
    expect(page.notes).toEqual([
      'Main-content extraction kept under a fifth of the page text; the whole page text stands in.',
    ])
    expect(page.text).toContain('Listing 12: a two bedroom flat')
    expect(page.markdown).toBe(page.text)
  })

  it('keeps the headings, paragraphs and data tables of a page laid out with nested tables', async () => {
    const html =
      '<!doctype html><html><head><title>Hours</title></head><body><table><tr><td><table><tr><td><h2>Opening hours</h2><p>The shop keeps the same hours all year round, apart from bank holidays.</p><table><tr><th>Day</th><th>Hours</th></tr><tr><td>Monday</td><td>9 to 6</td></tr><tr><td>Saturday</td><td>10 to 4</td></tr></table></td></tr></table></td></tr></table></body></html>'
    const page = await extractDocument(html, 'https://grid.example/')
    expect(page.notes).toEqual([])
    expect(page.markdown).toBe(
      '## Opening hours\n\nThe shop keeps the same hours all year round, apart from bank holidays.\n\n| Day | Hours |\n| --- | --- |\n| Monday | 9 to 6 |\n| Saturday | 10 to 4 |',
    )
  })

  it('keeps each table row on one line in blockText even when cells contain block elements', () => {
    const html = `<!doctype html><html><body><table>
      <tr><th><div>Category</div></th><th><div>Outcome</div></th><th><div>Grade</div></th></tr>
      <tr><td><div>Aerobic Exercise<nav>Cell controls</nav></div></td><td><div>Aerobic Metrics</div></td><td><div><span>B</span></div></td></tr>
      <tr><td><form><span>Body</span></form><blockquote><span>Composition</span></blockquote></td><td><fieldset><span>Body</span></fieldset><form><span>Fat</span></form></td><td><fieldset><span>D</span></fieldset></td></tr>
      <tr><td>Outer<table><tr><td>Inner A</td><td>Inner B</td></tr><tr><td>Inner C</td><td>Inner D</td></tr></table></td></tr>
    </table></body></html>`
    const doc = parseDocument(html, 'https://table.example/')
    expect(blockText(doc.body)).toBe(
      'Category Outcome Grade\n\nAerobic Exercise Aerobic Metrics B\n\nBody Composition Body Fat D\n\nOuter\n\nInner A Inner B\n\nInner C Inner D',
    )
  })

  it('keeps vertical accordion sections and #interactions in Markdown without disabling clutter cleanup', async () => {
    const intro =
      'Ashwagandha is an herb used in Ayurveda for reducing stress and anxiety across many clinical trials. '.repeat(
        16,
      )
    const overview =
      'Overview evidence describes standardized root extracts, participant groups, measured outcomes, study limitations, and confidence in the findings. '.repeat(
        32,
      )
    const dosage =
      'Dosage evidence compares daily amounts, divided doses, treatment durations, formulations, and safety observations across controlled clinical studies. '.repeat(
        32,
      )
    const interactions =
      'Interaction evidence describes immunosuppressants, sedatives, thyroid medicines, monitoring needs, uncertainty, and reasons to ask a clinician before use. '.repeat(
        32,
      )
    const html = `
      <!doctype html>
      <html>
        <head><title>Ashwagandha</title></head>
        <body><main><article>
          <h1>Ashwagandha</h1>
          <p>${intro}</p>
          <p class="newsletter-form">
            Newsletter clutter must still be removed by Defuddle's partial-selector cleanup.
          </p>
          <div data-orientation="vertical">
            <p>Vertical toolbar clutter must still be removed by Defuddle's exact selectors.</p>
          </div>
          <div id="overview" data-orientation="vertical">
            <div data-state="open" data-orientation="vertical">
              <h2>Overview</h2>
              <div role="region" data-orientation="vertical">
                <p>${overview}</p>
              </div>
            </div>
          </div>
          <div id="dosage-information" data-orientation="vertical">
            <div data-state="open" data-orientation="vertical">
              <h2>Dosage Information</h2>
              <div role="region" data-orientation="vertical">
                <p>${dosage}</p>
              </div>
            </div>
          </div>
          <div id="interactions" data-orientation="vertical">
            <h2>Interactions</h2>
            <p>${interactions}</p>
          </div>
        </article></main></body>
      </html>`
    const page = await extractDocument(html, 'https://examine.example/supplements/ashwagandha/')
    expect(page.notes).toEqual([])
    expect(page.markdown).toContain('## Overview')
    expect(page.markdown).toContain('## Dosage Information')
    expect(page.markdown).toContain('## Interactions')
    expect(page.markdown).not.toContain('Newsletter clutter')
    expect(page.markdown).not.toContain('Vertical toolbar clutter')
  })

  it('keeps a heading-and-table section whose delimited id matches a clutter word, and still removes clutter', async () => {
    const intro =
      'Ashwagandha is an herb used in Ayurveda for reducing stress and anxiety across many clinical trials. '.repeat(
        16,
      )
    const interactions =
      'Interaction evidence describes immunosuppressants, sedatives, thyroid medicines, monitoring needs, uncertainty, and reasons to ask a clinician before use. '.repeat(
        32,
      )
    const html = `
      <!doctype html>
      <html>
        <head><title>Ashwagandha</title></head>
        <body><main><article>
          <h1>Ashwagandha</h1>
          <p>${intro}</p>
          <div id="sdb-interactions">
            <h2>Interactions</h2>
            <p>${interactions}</p>
            <table>
              <thead><tr><th>Agent</th><th>Effect</th></tr></thead>
              <tbody>
                <tr><td>Immunosuppressants</td><td>Reduced drug effectiveness</td></tr>
                <tr><td>Sedatives</td><td>Added drowsiness</td></tr>
              </tbody>
            </table>
          </div>
          <div id="related-interactions">
            <h3>Related interactions widget</h3>
            <ul><li>Widget link one</li><li>Widget link two</li></ul>
          </div>
          <p class="newsletter-form">Newsletter clutter must still be removed by Defuddle's partial-selector cleanup.</p>
        </article></main></body>
      </html>`
    const page = await extractDocument(html, 'https://examine.example/supplements/ashwagandha/')
    expect(page.markdown).toContain('## Interactions')
    expect(page.markdown).toContain('Immunosuppressants')
    expect(page.markdown).not.toContain('Related interactions widget')
    expect(page.markdown).not.toContain('Newsletter clutter')
    expect(page.notes).toEqual([])
  })

  it('keeps every bibliography entry, including ones the article does not cite', async () => {
    const intro =
      'Ashwagandha is an herb used in Ayurveda for reducing stress and anxiety across many clinical trials. '.repeat(
        16,
      )
    const html = `
      <!doctype html>
      <html>
        <head><title>Ashwagandha</title></head>
        <body><main><article>
          <h1>Ashwagandha</h1>
          <p>${intro}</p>
          <p>A cited result<a id="ref-link-1" href="#ref-1"><sup>[1]</sup></a> and another<a id="ref-link-2" href="#ref-2"><sup>[2]</sup></a>.</p>
          <p class="newsletter-form">Newsletter clutter must still be removed by Defuddle's partial-selector cleanup.</p>
          <h2>References</h2>
          <div id="references">
            <ol>
              <li id="ref-1">Study one describes a clinical outcome in adults over twelve weeks. <a href="https://pubmed.ncbi.nlm.nih.gov/11111111">Paper</a></li>
              <li id="ref-2">Study two describes a clinical outcome in adults over twelve weeks. <a href="https://pubmed.ncbi.nlm.nih.gov/22222222">Paper</a></li>
              <li id="ref-3">Study three describes a clinical outcome in adults over twelve weeks. <a href="https://pubmed.ncbi.nlm.nih.gov/33333333">Paper</a></li>
              <li id="ref-4">Study four describes a clinical outcome in adults over twelve weeks. <a href="https://pubmed.ncbi.nlm.nih.gov/44444444">Paper</a></li>
              <li id="ref-5">Study five describes a clinical outcome in adults over twelve weeks. <a href="https://pubmed.ncbi.nlm.nih.gov/55555555">Paper</a></li>
            </ol>
          </div>
        </article></main></body>
      </html>`
    const page = await extractDocument(html, 'https://examine.example/supplements/ashwagandha/')
    for (const id of ['11111111', '22222222', '33333333', '44444444', '55555555']) {
      expect(page.markdown).toContain(`pubmed.ncbi.nlm.nih.gov/${id}`)
    }
    expect(page.markdown).not.toContain('Newsletter clutter')
    expect(page.notes).toEqual([])
  })
})

describe('trawl extract', () => {
  it('writes the same outputs as a crawl from a saved page', async () => {
    const outDir = await tempDir()
    const result = await extractFiles({ files: [SAVED], outDir, url: null, log: () => {} })
    expect(result).toEqual({ pages: 1, failed: 0, tableRows: 5 })
    const [page] = await jsonl<PageRecord>(join(outDir, 'pages.jsonl'))
    expect(page?.url).toBe(URL_)
    expect(page?.via).toBe('file')
    expect(page?.file).toBe('pages/supplements/ashwagandha.md')
    const csv = await readFile(join(outDir, 'tables', 'health-outcome-grade-effect.csv'), 'utf8')
    expect(csv).toMatchSnapshot()
    const markdown = await readFile(join(outDir, 'pages', 'supplements', 'ashwagandha.md'), 'utf8')
    expect(markdown.replace(/fetched_at: ".*"/, 'fetched_at: "…"')).toMatchSnapshot()
  })

  it('keeps a link marked nofollow with its mark, in the place and with the text it had without', async () => {
    const path = join(await tempDir(), 'links.html')
    const marked = (href: string) => `<a rel="ugc NoFollow" href="${href}">marked</a>`
    const body = `${marked('/both')} ${marked('/only')} <a href="/plain">plain</a> <a href="/both">both</a> ${marked('/plain')}`
    await writeFile(path, `<main><h1>Links</h1><p>${body}</p></main>`)
    const outDir = await tempDir()
    await extractFiles({ files: [path], outDir, url: 'https://e.com/', log: () => {} })
    const [page] = await jsonl<PageRecord>(join(outDir, 'pages.jsonl'))
    expect(page?.links).toEqual([
      { url: 'https://e.com/only', text: 'marked', nofollow: true },
      { url: 'https://e.com/plain', text: 'plain' },
      { url: 'https://e.com/both', text: 'both' },
    ])
    // It follows no link at all, so it leaves none out.
    const run = JSON.parse(await readFile(join(outDir, 'run.json'), 'utf8'))
    expect(run.skipped).toEqual([])
  })

  it('decodes a saved page by its meta charset, as a crawl does', async () => {
    const dir = await tempDir()
    const path = join(dir, 'kraeuter.html')
    const html =
      '<!doctype html><html><head><meta charset="windows-1252"><title>Kräuter</title></head><body><main><h1>Kräuter</h1><p>Getrocknete Kräuter für den Tee, ohne Zusätze.</p></main></body></html>'
    // latin1 writes ä and ü as the single bytes 0xE4 and 0xFC, as windows-1252 does.
    await writeFile(path, Buffer.from(html, 'latin1'))
    const outDir = await tempDir()
    await extractFiles({ files: [path], outDir, url: null, log: () => {} })
    const [page] = await jsonl<PageRecord>(join(outDir, 'pages.jsonl'))
    expect(page?.text).toContain('Getrocknete Kräuter für den Tee, ohne Zusätze.')
    expect(page?.markdown).not.toContain('�')
  })

  it('keeps two saved copies of one page as two Markdown files', async () => {
    const dir = await tempDir()
    const copy = (n: number) =>
      `<!-- saved from url=(0027)https://copies.example/page -->\n<!doctype html><html><head><title>Copy</title></head><body><main><h1>Copy ${n}</h1><p>Saved copy number ${n} of the page.</p></main></body></html>`
    const first = join(dir, 'page.html')
    const second = join(dir, 'page (1).html')
    await writeFile(first, copy(1))
    await writeFile(second, copy(2))
    const outDir = await tempDir()
    await extractFiles({ files: [first, second], outDir, url: null, log: () => {} })
    const records = await jsonl<PageRecord>(join(outDir, 'pages.jsonl'))
    expect(records.map((record) => record.url)).toEqual([
      'https://copies.example/page',
      'https://copies.example/page',
    ])
    const [one, two] = records.map((record) => record.file ?? '')
    expect(one).toBe('pages/page.md')
    expect(two).toMatch(/^pages\/page-[0-9a-f]{8}\.md$/)
    expect(await readFile(join(outDir, one as string), 'utf8')).toContain('Saved copy number 1')
    expect(await readFile(join(outDir, two as string), 'utf8')).toContain('Saved copy number 2')
  })

  it('writes the other pages, their tables and run.json when one file cannot be read', async () => {
    const dir = await tempDir()
    // A folder whose name ends in .html: reading it fails with EISDIR on every platform.
    const broken = join(dir, 'broken.html')
    await mkdir(broken)
    const outDir = await tempDir()
    const lines: string[] = []
    const result = await extractFiles({
      files: [broken, SAVED],
      outDir,
      url: null,
      log: (line) => lines.push(line),
    })
    expect(result).toEqual({ pages: 1, failed: 1, tableRows: 5 })
    const records = await jsonl<PageRecord>(join(outDir, 'pages.jsonl'))
    expect(records.map((record) => [record.url, record.file, record.status])).toEqual([
      [pathToFileURL(broken).href, null, 0],
      [URL_, 'pages/supplements/ashwagandha.md', 200],
    ])
    expect(records[0]?.error).toMatch(/EISDIR/)
    expect(records[1]?.error).toBeNull()
    expect(lines.some((line) => line.startsWith(`fail ${broken}: `))).toBe(true)
    const csv = await readFile(join(outDir, 'tables', 'health-outcome-grade-effect.csv'), 'utf8')
    expect(csv).toContain(`${URL_},Ashwagandha > Stress,,Cortisol,A,Strong decrease`)
    const run = JSON.parse(await readFile(join(outDir, 'run.json'), 'utf8'))
    expect(run.counts).toEqual({ pages: 1, failed: 1, tableRows: 5 })
    expect(run.failures).toEqual([{ path: broken, error: expect.stringMatching(/EISDIR/) }])
  })

  it('exits 1 from the command line when one file cannot be read, after writing the rest', async () => {
    const dir = await tempDir()
    await mkdir(join(dir, 'broken.html'))
    await copyFile(SAVED, join(dir, 'evidence.html'))
    // Run in a temporary folder, so the default output, trawl-out/extract-<time>, lands there.
    const cwd = await tempDir()
    const run = spawnSync(process.execPath, [CLI, 'extract', dir], { cwd, encoding: 'utf8' })
    expect(run.stderr).toContain(`fail ${join(dir, 'broken.html')}: EISDIR`)
    expect(run.status).toBe(1)
    const outputs = await readdir(join(cwd, 'trawl-out'))
    expect(outputs).toHaveLength(1)
    const outDir = join(cwd, 'trawl-out', outputs[0] as string)
    const records = await jsonl<PageRecord>(join(outDir, 'pages.jsonl'))
    expect(records.filter((record) => record.error === null).map((record) => record.file)).toEqual([
      'pages/supplements/ashwagandha.md',
    ])
    const summary = JSON.parse(await readFile(join(outDir, 'run.json'), 'utf8'))
    expect(summary.counts).toEqual({ pages: 1, failed: 1, tableRows: 5 })
  })
})

describe('extractTables', () => {
  const tablesOf = (html: string) =>
    extractTables(
      parseDocument(`<!doctype html><html><body>${html}</body></html>`, 'https://x.example/'),
    )

  it('leaves navigation tables out', () => {
    const row = '<tr><td>a</td><td>b</td></tr>'
    expect(tablesOf(`<div role="navigation"><table>${row}${row}</table></div>`)).toEqual([])
    expect(tablesOf(`<nav><table>${row}${row}</table></nav>`)).toEqual([])
  })

  it('takes a first row spanning the whole table as its caption', () => {
    const [table] = tablesOf(
      '<table><tr><th colspan="2">Withania somnifera</th></tr><tr><th>Kingdom:</th><td>Plantae</td></tr><tr><th>Order:</th><td>Solanales</td></tr></table>',
    )
    expect(table?.caption).toBe('Withania somnifera')
    expect(table?.rows).toEqual([
      ['Kingdom:', 'Plantae'],
      ['Order:', 'Solanales'],
    ])
  })

  it('places a rowspan in the next row even when that row is short', () => {
    const [table] = tablesOf(
      '<table><tr><th>h1</th><th>h2</th><th>h3</th></tr><tr><td>A</td><td>B</td><td rowspan="2">C</td></tr><tr><td>X</td></tr><tr><td>P</td><td>Q</td><td>R</td></tr></table>',
    )
    expect(table?.header).toEqual(['h1', 'h2', 'h3'])
    expect(table?.rows).toEqual([
      ['A', 'B', 'C'],
      ['X', '', 'C'],
      ['P', 'Q', 'R'],
    ])
  })

  it('keeps the header of a one-column table', () => {
    const [table] = tablesOf(
      '<table><tr><th>Name</th></tr><tr><td>A</td></tr><tr><td>B</td></tr></table>',
    )
    expect(table?.caption).toBe('')
    expect(table?.header).toEqual(['Name'])
    expect(table?.rows).toEqual([['A'], ['B']])
  })

  it('combines stacked header rows column by column', () => {
    const [table] = tablesOf(
      '<table><thead><tr><th rowspan="2">Outcome</th><th colspan="2">2023</th><th colspan="2">2024</th></tr><tr><th>Q1</th><th>Q2</th><th>Q1</th><th>Q2</th></tr></thead><tbody><tr><td>Sleep</td><td>1</td><td>2</td><td>3</td><td>4</td></tr><tr><td>Mood</td><td>5</td><td>6</td><td>7</td><td>8</td></tr></tbody></table>',
    )
    expect(table?.header).toEqual(['Outcome', '2023 Q1', '2023 Q2', '2024 Q1', '2024 Q2'])
    expect(table?.rows).toEqual([
      ['Sleep', '1', '2', '3', '4'],
      ['Mood', '5', '6', '7', '8'],
    ])
  })

  it('carries each category down to its graded outcome rows and strips UI control buttons', () => {
    const html = `
      <h2>Examine Database: Ashwagandha <button type="button">Copy link</button></h2>
      <table>
        <thead>
          <tr>
            <th><span>Health Condition/Goal</span><button type="button">Sort by Health Condition/Goal</button></th>
            <th><span>Health Outcome</span><button type="button">Sort by Health Outcome</button></th>
            <th>Grade</th>
            <th>Effect</th>
            <th>Evidence</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><a href="/conditions/aerobic-exercise-performance/">Aerobic Exercise Performance</a><button type="button" aria-label="Hide entries"></button></td>
            <td>2 outcomes</td>
            <td></td>
            <td></td>
            <td>7 Studies</td>
          </tr>
          <tr>
            <td></td>
            <td><a href="/outcomes/aerobic-exercise-metrics/">Aerobic Exercise Metrics</a></td>
            <td><span class="h-10 w-10 shrink-0 cursor-pointer rounded text-center font-bold uppercase leading-10 text-white drop-shadow-md select-none bg-grade-b-top" tabindex="0" data-state="closed">B</span></td>
            <td><div><svg role="img" aria-label="Notable increase"></svg>Moderate Improvement</div></td>
            <td>7 Studies Participants: 226</td>
          </tr>
          <tr>
            <td><a href="/conditions/body-composition/">Body Composition</a><button type="button" aria-label="Hide entries"></button></td>
            <td>1 outcome</td>
            <td></td>
            <td></td>
            <td>2 Studies</td>
          </tr>
          <tr>
            <td></td>
            <td><a href="/outcomes/body-fat/">Body Fat</a></td>
            <td><span class="h-10 w-10 bg-grade-d-top" tabindex="0" data-state="closed">D</span></td>
            <td><div><svg role="img" aria-label="No effect"></svg>No effect</div></td>
            <td>2 Studies Participants: 74</td>
          </tr>
        </tbody>
      </table>`
    const [table, ordinary] = tablesOf(`${html}
      <table>
        <thead><tr><th>Project</th><th>Milestones</th><th>Status</th><th>Owner</th></tr></thead>
        <tbody>
          <tr><td>Launch</td><td>2 outcomes</td><td></td><td>7 Studies</td></tr>
          <tr><td></td><td>Follow-up</td><td>Open</td><td>Ada</td></tr>
        </tbody>
      </table>`)
    expect(table?.headings).toEqual(['Examine Database: Ashwagandha'])
    expect(table?.header).toEqual([
      'Health Condition/Goal',
      'Health Outcome',
      'Grade',
      'Effect',
      'Evidence',
    ])
    expect(table?.rows).toEqual([
      [
        'Aerobic Exercise Performance',
        'Aerobic Exercise Metrics',
        'B',
        'Notable increase Moderate Improvement',
        '7 Studies Participants: 226',
      ],
      ['Body Composition', 'Body Fat', 'D', 'No effect', '2 Studies Participants: 74'],
    ])
    expect(ordinary?.rows).toEqual([
      ['Launch', '2 outcomes', '', '7 Studies'],
      ['', 'Follow-up', 'Open', 'Ada'],
    ])
  })

  it('omits paywalled rows and banners from tables and reports what could not be extracted in notes', async () => {
    const html = `<!doctype html><html><head><title>Ashwagandha</title></head><body>
      <main>
        <h1>Ashwagandha</h1>
        <p>${'Ashwagandha is an herb used in Ayurveda for reducing stress and anxiety. '.repeat(8)}</p>
        <h2>Examine Database: Ashwagandha <button type="button">Copy link</button></h2>
        <img src="/chart.png" alt="Cortisol chart" width="400" height="300">
        <table>
          <thead>
            <tr><th>Health Condition/Goal</th><th>Health Outcome</th><th>Grade</th><th>Effect</th><th>Evidence</th></tr>
          </thead>
          <tbody>
            <tr><td>Stress</td><td>2 outcomes</td><td></td><td></td><td>11 Studies</td></tr>
            <tr><td></td><td>Cortisol</td><td><span class="bg-grade-a-top">A</span></td><td>Large Decrease</td><td>3 Studies</td></tr>
            <tr><td colspan="4">Unlocked for Examine+ and Examine Clinician Edition members. <a href="/login/">(Sign in)</a></td></tr>
            <tr><td>Anxiety Disorders (Other)</td><td>1 outcome</td><td></td><td></td><td>15 Studies</td></tr>
            <tr><td></td><td>Anxiety Symptoms</td><td><button type="button">View grade details</button></td><td><button type="button" aria-label="View effect details"></button></td><td>15 Studies</td></tr>
            <tr><td>Muscle Size &amp; Strength</td><td>2 outcomes</td><td></td><td></td><td>6 Studies</td></tr>
            <tr><td></td><td>Muscle Mass</td><td><span class="bg-grade-d-top">D</span></td><td>No effect</td><td>2 Studies</td></tr>
            <tr><td></td><td>Strength</td><td><button type="button" aria-label="View grade details"></button></td><td><button type="button" aria-label="View effect details"></button></td><td>4 Studies</td></tr>
          </tbody>
        </table>
        <h2>Side Effects <button type="button">Help</button></h2>
        <table>
          <thead><tr><th>Effect</th><th>Details</th></tr></thead>
          <tbody>
            <tr><td>Drowsiness</td><td>Mild and transient.</td></tr>
            <tr><td colspan="4">Full safety information is available to Examine Clinician Edition members. Try free for 7 days.</td></tr>
          </tbody>
        </table>
        <h2>Interactions <button type="button">Help</button></h2>
        <table>
          <thead><tr><th>Agent</th><th>Effect</th><th>Level of Evidence <button type="button">Help</button></th><th>Level of Severity <button type="button">Help</button></th></tr></thead>
          <tbody>
            <tr><td>Immunosuppressants</td><td>Reduced drug effectiveness <button type="button">Show notes</button></td><td>Possible <button type="button">Help</button></td><td>Severe <button type="button">Help</button></td></tr>
            <tr><td colspan="4">Full safety information is available to Examine Clinician Edition members. Try free for 7 days.</td></tr>
            <tr><th>Hepatotoxic drugs (high risk)</th><th></th><th></th><th></th></tr>
            <tr><th>Drugs that are CYP2B6 substrates</th><td></td><td></td><td></td></tr>
          </tbody>
        </table>
        <h2>Update History</h2>
        <div class="alert"><p>Detailed update notes are provided for Examine+ and Examine Clinician Edition members. Log in or try Examine Clinician Edition free for 7 days.</p></div>
        <h2>Membership</h2>
        <p>Meeting notes are available to union members.</p>
      </main>
    </body></html>`
    const page = await extractDocument(html, 'https://examine.example/supplements/ashwagandha/')
    expect(page.tables).toEqual([
      {
        index: 0,
        caption: '',
        headings: ['Ashwagandha', 'Examine Database: Ashwagandha'],
        header: ['Health Condition/Goal', 'Health Outcome', 'Grade', 'Effect', 'Evidence'],
        rows: [
          ['Stress', 'Cortisol', 'A', 'Large Decrease', '3 Studies'],
          ['Muscle Size & Strength', 'Muscle Mass', 'D', 'No effect', '2 Studies'],
        ],
      },
      {
        index: 1,
        caption: '',
        headings: ['Ashwagandha', 'Side Effects'],
        header: ['Effect', 'Details'],
        rows: [['Drowsiness', 'Mild and transient.']],
      },
      {
        index: 2,
        caption: '',
        headings: ['Ashwagandha', 'Interactions'],
        header: ['Agent', 'Effect', 'Level of Evidence', 'Level of Severity'],
        rows: [['Immunosuppressants', 'Reduced drug effectiveness', 'Possible', 'Severe']],
      },
    ])
    expect(page.markdown).toContain(
      '| Health Condition/Goal | Health Outcome | Grade | Effect | Evidence |',
    )
    expect(page.markdown).toContain('| Stress | Cortisol | A | Large Decrease | 3 Studies |')
    expect(page.markdown).not.toContain('Unlocked for Examine+')
    expect(page.markdown).not.toContain('View grade details')
    expect(page.markdown).not.toContain('Detailed update notes are provided')
    expect(page.markdown).toContain('Meeting notes are available to union members.')
    expect(page.images[0]?.headings).toEqual(['Ashwagandha', 'Examine Database: Ashwagandha'])
    expect(page.notes).toEqual([
      'Paywalled in "Examine Database: Ashwagandha": 2 locked rows not extracted (Anxiety Disorders (Other) > Anxiety Symptoms, Muscle Size & Strength > Strength).',
      'Paywalled in "Side Effects": additional rows locked (Full safety information is available to Examine Clinician Edition members. Try free for 7 days.).',
      'Paywalled in "Interactions": 2 locked rows not extracted (Hepatotoxic drugs (high risk), Drugs that are CYP2B6 substrates).',
      'Paywalled: 1 locked notice not extracted.',
    ])
    expect(page.paywalled).toEqual([
      {
        section: 'Examine Database: Ashwagandha',
        label: 'Anxiety Disorders (Other) > Anxiety Symptoms',
      },
      { section: 'Examine Database: Ashwagandha', label: 'Muscle Size & Strength > Strength' },
      { section: 'Interactions', label: 'Hepatotoxic drugs (high risk)' },
      { section: 'Interactions', label: 'Drugs that are CYP2B6 substrates' },
    ])
  })

  it('lists every locked label when more than five rows are locked, and none of their values', async () => {
    const outcomes = [
      'Sleep Quality',
      'Sleep Duration',
      'Sleep Latency',
      'Sleep Efficiency',
      'Daytime Sleepiness',
      'Night Awakenings',
      'Total Sleep Time',
    ]
    const locked = outcomes
      .map(
        (outcome) => `<tr>
          <td></td>
          <td>${outcome}<span hidden>LOCKED-VALUE</span></td>
          <td><button type="button" aria-label="View grade details"></button></td>
          <td><button type="button" aria-label="View effect details"></button></td>
          <td>1 Study</td>
        </tr>`,
      )
      .join('')
    const html = `<!doctype html><html><head><title>Ashwagandha</title></head><body>
      <main>
        <h1>Ashwagandha</h1>
        <p>${'Ashwagandha is an herb used in Ayurveda for reducing stress and anxiety. '.repeat(8)}</p>
        <h2>Examine Database: Ashwagandha</h2>
        <table>
          <thead>
            <tr><th>Health Condition/Goal</th><th>Health Outcome</th><th>Grade</th><th>Effect</th><th>Evidence</th></tr>
          </thead>
          <tbody>
            <tr><td>Insomnia</td><td>7 outcomes</td><td></td><td></td><td>7 Studies</td></tr>
            ${locked}
          </tbody>
        </table>
      </main>
    </body></html>`
    const page = await extractDocument(html, 'https://examine.example/supplements/ashwagandha/')
    expect(page.notes[0]).toMatch(/, \+ 2 more\)\.$/)
    expect(page.paywalled).toEqual(
      outcomes.map((outcome) => ({
        section: 'Examine Database: Ashwagandha',
        label: `Insomnia > ${outcome}`,
      })),
    )
    const serialized = JSON.stringify(page)
    expect(serialized).not.toContain('LOCKED-VALUE')
    expect(serialized).not.toContain('View grade details')
  })
})

describe('savedFromUrl', () => {
  it.each([
    ['<!-- saved from url=(0022)https://a.example/x -->', 'https://a.example/x'],
    ['<!--\n Page saved with SingleFile \n url: https://b.example/y \n-->', 'https://b.example/y'],
    ['<head><link rel="canonical" href="https://c.example/z"></head>', 'https://c.example/z'],
    ['<meta property="og:url" content="https://d.example/w">', 'https://d.example/w'],
    ['<p>nothing</p>', null],
  ])('%s → %s', (html, expected) => {
    expect(savedFromUrl(html)).toBe(expected)
  })
})

describe('accessibleName', () => {
  const name = (html: string) =>
    accessibleName(
      parseDocument(`<!doctype html><html><body>${html}</body></html>`, 'https://x.example/').body
        .firstElementChild as Element,
    )

  it.each([
    ['<svg aria-label="Strong decrease"></svg>', 'Strong decrease'],
    ['<svg><title>Slight increase</title></svg>', 'Slight increase'],
    ['<span role="img" title="Grade A"></span>', 'Grade A'],
    ['<img alt="A chart">', 'A chart'],
    ['<svg></svg>', ''],
  ])('%s → %j', (html, expected) => {
    expect(name(html)).toBe(expected)
  })

  it('does not repeat a graphic accessible name when the parent already has that exact text', async () => {
    const html = `<!doctype html><html><body><main><h1>Outcomes</h1><p>${'Clinical trial summary text for the outcome table. '.repeat(8)}</p><table><thead><tr><th>Outcome</th><th>Effect</th></tr></thead><tbody><tr><td>Body Fat</td><td><div><svg role="img" aria-label="No effect"></svg>No effect</div></td></tr><tr><td>Stress</td><td><div><svg role="img" aria-label="No effect"></svg><span hidden>No effect</span></div></td></tr></tbody></table></main></body></html>`
    const page = await extractDocument(html, 'https://x.example/')
    expect(page.tables[0]?.rows).toEqual([
      ['Body Fat', 'No effect'],
      ['Stress', 'No effect'],
    ])
    expect(page.markdown).toContain('| Body Fat | No effect |')
    expect(page.markdown).toContain('| Stress | No effect |')
  })

  it('strips UI control buttons from headings and cells without touching data buttons', () => {
    const [table] = extractTables(
      parseDocument(
        '<!doctype html><html><body><h2>Safety <button>Copy link</button></h2><table><thead><tr><th>Effect <button>Sort by Effect</button></th><th>Evidence <button>Help</button></th></tr></thead><tbody><tr><td>Drowsiness <button>Show notes</button></td><td><button aria-label="View study details">3 Studies Participants: 254</button></td></tr></tbody></table></body></html>',
        'https://x.example/',
      ),
    )
    expect(table?.headings).toEqual(['Safety'])
    expect(table?.header).toEqual(['Effect', 'Evidence'])
    expect(table?.rows).toEqual([['Drowsiness', '3 Studies Participants: 254']])
  })
})

describe('largestFromSrcset', () => {
  it.each([
    ['a.jpg 320w, b.jpg 1280w, c.jpg 640w', 'b.jpg'],
    ['a.jpg 1x, b.jpg 2x', 'b.jpg'],
    ['only.jpg', 'only.jpg'],
    ['a.jpg 480w,b.jpg 1080w', 'b.jpg'],
    ['a.jpg 800w, b.jpg', 'a.jpg'],
    [
      'https://cdn.test/x/w_400,h_300/a.jpg 400w, https://cdn.test/x/w_800,h_600/a.jpg 800w',
      'https://cdn.test/x/w_800,h_600/a.jpg',
    ],
    ['data:image/gif;base64,R0lGODlhAQABAAAAACw= 1600w, real.jpg 800w', 'real.jpg'],
    ['data:image/gif;base64,R0lGODlhAQABAAAAACw=', null],
    ['', null],
  ])('%s → %s', (srcset, expected) => {
    expect(largestFromSrcset(srcset)).toBe(expected)
  })
})

describe('extractImages', () => {
  const images = (body: string) =>
    extractImages(
      parseDocument(`<!doctype html><html><body>${body}</body></html>`, 'https://e.com/'),
      'https://e.com/',
    )

  it('keeps a lead image in an article header and skips the page header, footer and banner', () => {
    const found = images(
      '<header><img src="/logo.png" width="200" height="80"></header>' +
        '<main><article><header><img src="/lead.png" width="800" height="400"></header>' +
        '<p>Body.</p></article></main>' +
        '<footer><img src="/badge.png" width="200" height="80"></footer>' +
        '<div role="banner"><img src="/banner.png" width="800" height="100"></div>',
    )
    expect(found.map((image) => image.src)).toEqual(['https://e.com/lead.png'])
  })

  it('gives each image the text beside it, not the opening of its section', () => {
    const found = images(
      '<article><p>Opening paragraph of the article.</p>' +
        '<p>Before the first chart.</p><div><img src="/one.png" width="400" height="300"></div>' +
        '<p>After the first chart.</p>' +
        '<p>Before the second chart.</p><img src="/two.png" width="400" height="300">' +
        '<p>After the second chart.</p></article>',
    )
    expect(found.map((image) => image.context)).toEqual([
      'Before the first chart. After the first chart.',
      'Before the second chart. After the second chart.',
    ])
  })

  it('reads its own paragraph without its alt text, and a figure without its caption', () => {
    const found = images(
      '<article><p>Sales rose. <img src="/a.png" alt="Sales chart" width="400" height="300">' +
        ' See table 2.</p><p>Intro.</p><figure><img src="/b.png" alt="Map" width="400"' +
        ' height="300"><figcaption>Regions</figcaption></figure><p>Outro.</p></article>',
    )
    expect(found.map((image) => [image.context, image.caption])).toEqual([
      ['Sales rose. See table 2.', ''],
      ['Intro. Outro.', 'Regions'],
    ])
  })

  it('takes the real candidate when a data: placeholder is the widest in a srcset', () => {
    const found = images(
      '<p><img src="/small.jpg" srcset="data:image/gif;base64,R0lGODlhAQABAAAAACw= 1600w,' +
        ' /real.jpg 800w" width="400" height="300"></p>',
    )
    expect(found.map((image) => image.src)).toEqual(['https://e.com/real.jpg'])
  })

  it.each(['data-lazy-src', 'data-original'])(
    'takes the picture in %s over the placeholder in src',
    (name) => {
      const found = images(`<p><img src="/wait.gif" ${name}="/real.png" alt="Chart"></p>`)
      expect(found.map((image) => image.src)).toEqual(['https://e.com/real.png'])
    },
  )

  it('skips an unlabelled icon inside a button and keeps a labelled image inside a button', () => {
    const found = images(
      '<article>' +
        '<button><img src="/icon.png" alt="" srcset="/icon.png?w=32 32w, /icon.png?w=3840 3840w"></button>' +
        '<div role="button"><img src="/action.png" alt="   "></div>' +
        '<button><img src="/chart.png" alt="Cortisol chart" width="400" height="300"></button>' +
        '</article>',
    )
    expect(found.map((image) => image.src)).toEqual(['https://e.com/chart.png'])
  })
})

describe('<base href>', () => {
  it('is where relative links and images start from', async () => {
    const found = await extractDocument(
      '<!doctype html><html><head><title>T</title><base href="/other/"></head><body><main><h1>T</h1>' +
        '<p>A page that names another folder.</p><a href="next">next</a>' +
        '<img src="chart.png" alt="Chart" width="400" height="300"></main></body></html>',
      'https://e.com/dir/page',
    )
    expect(found.links.map((link) => link.url)).toEqual(['https://e.com/other/next'])
    expect(found.images.map((image) => image.src)).toEqual(['https://e.com/other/chart.png'])
  })
})

describe('extractMeta', () => {
  const page = (jsonld: string) =>
    parseDocument(
      `<!doctype html><html><head><script type="application/ld+json">${jsonld}</script></head><body></body></html>`,
      'https://example.test/a',
    )

  it.each([
    ['{"@type":"Article","author":[{"@type":"Person","name":"Jane"}]}', 'Jane'],
    ['{"@type":"Article","author":["Jane"]}', 'Jane'],
    [
      '{"@type":"Article","author":[{"@type":"Person","name":"Jane"},{"@type":"Person","name":"Bob"}]}',
      'Jane, Bob',
    ],
    ['{"@type":"Article","author":{"@type":"Person","name":"Jane"}}', 'Jane'],
    ['{"@graph":[{"@type":"Article","author":"Jane"}]}', 'Jane'],
  ])('reads the JSON-LD author from %s', (jsonld, expected) => {
    expect(extractMeta(page(jsonld), 'https://example.test/a').author).toBe(expected)
  })
})
