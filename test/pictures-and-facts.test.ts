import { chmod, copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { closeExtraction, extractDocument } from '../src/extract/document.ts'
import { extractImages } from '../src/extract/images.ts'
import { extractMeta } from '../src/extract/meta.ts'
import { parseDocument } from '../src/extract/parse.ts'
import { runOcr } from '../src/ocr.ts'
import { available, hasBinary, tempDir } from './helpers.ts'

const URL_ = 'https://news.example/story'
const imagesOf = (body: string) =>
  extractImages(parseDocument(`<!doctype html><body><main>${body}</main></body>`, URL_), URL_)
const namesOf = (body: string) => imagesOf(body).map((image) => image.src.split('/').at(-1))

afterAll(closeExtraction)

describe('which file of a picture is taken', () => {
  it.each([
    [
      'the wide one after a phone one',
      '<source media="(max-width: 600px)" srcset="phone.jpg 480w"><source srcset="wide.jpg 1600w"><img src="wide.jpg">',
      'wide.jpg',
    ],
    [
      'the plain image when the source is for phones',
      '<source media="(max-width: 37.5em)" srcset="phone.jpg"><img src="full.jpg">',
      'full.jpg',
    ],
    [
      'the phone one when there is no other',
      '<source media="(max-width: 600px)" srcset="phone.jpg"><img alt="Chart">',
      'phone.jpg',
    ],
    [
      'the wider one of the image itself',
      '<source srcset="small.webp 400w"><img src="a.png" srcset="large.png 2000w">',
      'large.png',
    ],
    [
      'a format that OCR reads, at the same size',
      '<source type="image/avif" srcset="a.avif 1600w"><source srcset="a.webp 1600w"><img src="a.png">',
      'a.webp',
    ],
    [
      'the wide one in another format, before a small one that OCR reads',
      '<source type="image/avif" srcset="a.avif 1600w"><img src="a.png" srcset="a.png 400w">',
      'a.avif',
    ],
    [
      'the plain image beside an AVIF file when the page states no width',
      '<source type="image/avif" srcset="a.avif, a-big.avif 2x"><img src="a.png">',
      'a.png',
    ],
    [
      'a source without a width before a small one of the image',
      '<source srcset="full.webp"><img src="small.jpg" srcset="small.jpg 300w">',
      'full.webp',
    ],
    [
      'an AVIF source without a width before a small one that OCR reads',
      '<source srcset="full.avif"><img src="small.jpg" srcset="small.jpg 300w">',
      'full.avif',
    ],
    [
      'the phone one when the image is a placeholder',
      '<source media="(max-width: 600px)" srcset="phone.jpg"><img src="/i/blank.gif">',
      'phone.jpg',
    ],
    [
      'an AVIF file when the image is a placeholder',
      '<source srcset="a.avif"><img src="/i/spacer.gif">',
      'a.avif',
    ],
    ['an AVIF file when the image is empty', '<source srcset="a.avif"><img src="#">', 'a.avif'],
    [
      'an AVIF file when the image has no web address',
      '<source srcset="a.avif"><img src="about:blank">',
      'a.avif',
    ],
    [
      'the source for every screen but a phone',
      '<source media="not all and (max-width: 600px)" srcset="wide.jpg"><img src="full.jpg">',
      'wide.jpg',
    ],
    [
      'the source for phones and for wide screens',
      '<source media="(max-width: 600px), (min-width: 900px)" srcset="wide.jpg"><img src="full.jpg">',
      'wide.jpg',
    ],
    [
      'a readable file before one that is AVIF only by its type',
      '<source type="image/avif" srcset="/a?f=1 1600w"><img srcset="/b.webp 1500w">',
      'b.webp',
    ],
    [
      'a readable file before one that is AVIF only by its address',
      '<source srcset="/a.avif 1600w"><img srcset="/b.webp 1500w">',
      'b.webp',
    ],
  ])('takes %s', (_, picture, expected) => {
    expect(namesOf(`<picture>${picture}</picture>`)).toEqual([expected])
  })

  const phone = '<img src="phone.jpg" srcset="phone-750.jpg 750w, phone-1500.jpg 1500w">'

  it.each([
    ['(min-width: 768px)', 'desk.jpg 1400w'],
    ['(min-width: 768px)', 'desk.jpg'],
    ['(min-width: 48em)', 'desk.jpg'],
    ['screen and (MIN-WIDTH:48rem)', 'desk.jpg'],
    ['(min-width: 600px) and (max-width: 1400px)', 'desk.jpg'],
    ['(max-width: 80em)', 'desk.jpg'],
    ['(max-width: calc(90em - 1px))', 'desk.jpg'],
    ['(max-device-width: 1440px)', 'desk.jpg'],
    ['not all and (max-height: 500px)', 'desk.jpg'],
    ['(max-width: 600px), (min-width: 900px)', 'desk.jpg'],
    ['not all and (max-width: 600px)', 'desk.jpg'],
    ['(width >= 768px)', 'desk.jpg'],
    ['(768px <= width)', 'desk.jpg'],
    ['(48em < width <= 1280px)', 'desk.jpg'],
    ['(min-width: 1600px)', 'desk.jpg'],
    ['(max-width: 600px), (min-width: 81rem)', 'desk.jpg'],
    ['(1300px <= width < 1600px)', 'desk.jpg'],
    ['(max-height: 1080px)', 'desk.jpg'],
    ['(max-height: 900px)', 'desk.jpg'],
    ['(max-device-height: 1080px)', 'desk.jpg'],
    ['(max-height: 100vh)', 'desk.jpg'],
    ['(min-width: 900px) and (max-height: 1200px)', 'desk.jpg'],
    ['(max-aspect-ratio: 16/9)', 'desk.jpg'],
    ['(max-aspect-ratio: 21 / 9)', 'desk.jpg'],
    ['(max-aspect-ratio: 1280/900)', 'desk.jpg'],
    ['(aspect-ratio <= 1.5)', 'desk.jpg'],
    ['(max-width: calc(80em + 10em + 1px))', 'desk.jpg'],
  ])('takes the source for %s with %s, before a wider file for phones', (media, srcset) => {
    const desk = `<source media="${media}" srcset="${srcset}">`
    const anyScreen = '<source srcset="phone-3000.jpg 3000w">'
    expect(namesOf(`<picture>${desk}${anyScreen}${phone}</picture>`)).toEqual(['desk.jpg'])
  })

  it.each([
    '(max-width: 600px)',
    '(max-width: 79em)',
    '(min-width: 300px) and (max-width: 900px)',
    'not all and (min-width: 900px)',
    '(width <= 600px)',
    '(width < 1280px)',
    '(600px >= width)',
    '(300px <= width <= 900px)',
    '(max-device-width: 480px)',
    '(max-width: calc(48em - 1px))',
    '(max-width: calc(100% - 1px))',
    '(max-width: calc(40em + 8em - 1px))',
    '(max-aspect-ratio: 1/1)',
    '(max-aspect-ratio: 4/3)',
    '(max-height: 500px)',
    '(max-height: calc(48em - 1px))',
    '(max-device-height: 500px)',
    '(height < 900px)',
    'not (min-width: 768px)',
    'not (width >= 1280px)',
    '(prefers-reduced-motion: reduce)',
    '(prefers-reduced-data:reduce)',
    '(prefers-color-scheme: dark)',
    '(min-width: 900px) and (prefers-color-scheme: dark)',
    'print',
  ])('takes a source for %s only when there is no other', (media) => {
    const other = `<source media="${media}" srcset="other.jpg 4000w">`
    expect(namesOf(`<picture>${other}<img src="full.jpg"></picture>`)).toEqual(['full.jpg'])
    expect(namesOf(`<picture>${other}<img src="data:,"></picture>`)).toEqual(['other.jpg'])
  })

  it('takes the first source of a list that goes from wide screens to narrow ones', () => {
    const steps = [1300, 1140, 740].map(
      (width) => `<source media="(min-width: ${width}px)" srcset="${width}.jpg ${width}w">`,
    )
    expect(namesOf(`<picture>${steps.join('')}<img src="phone.jpg"></picture>`)).toEqual([
      '1300.jpg',
    ])
  })

  it.each([
    '(orientation: landscape)',
    '(min-resolution: 1dppx)',
    '(-webkit-min-device-pixel-ratio: 2)',
    '(min-width: calc(40em + 1px))',
    'not print',
    'not (min-width: 1600px)',
    'not all and (min-height: 1200px)',
    'not (width > 1280px)',
    '(prefers-color-scheme: light)',
    '(min-width: 900px) and (not (hover: none))',
    '(min-width: 900px) and (not (max-width: 600px))',
    '(prefers-reduced-motion: no-preference)',
    '(min-aspect-ratio: 1/1)',
  ])('takes a first source for %s before wider files of others', (media) => {
    const first = `<source media="${media}" srcset="first.jpg 1000w">`
    const later = '<source media="(min-width: 768px)" srcset="later.jpg 1200w">'
    expect(namesOf(`<picture>${first}${later}${phone}</picture>`)).toEqual(['first.jpg'])
  })

  it('takes a source for portrait screens only when there is no other', () => {
    const portrait = '<source media="(orientation: portrait)" srcset="portrait.jpg 2000w">'
    expect(namesOf(`<picture>${portrait}${phone}</picture>`)).toEqual(['phone-1500.jpg'])
    expect(namesOf(`<picture>${portrait}<img alt="Chart"></picture>`)).toEqual(['portrait.jpg'])
  })

  it('never reaches a later source behind a first one without media', () => {
    const first = '<source type="image/webp" srcset="full.webp 2000w">'
    const later = '<source media="(min-width: 768px)" srcset="later.jpg 2400w">'
    expect(namesOf(`<picture>${first}${later}${phone}</picture>`)).toEqual(['full.webp'])
  })

  it.each(['', 'screen', 'all'])('compares a source for "%s" with the image by width', (media) => {
    const source = (width: number) => `<source media="${media}" srcset="source.jpg ${width}w">`
    const image = '<img srcset="image.jpg 1000w">'
    expect(namesOf(`<picture>${source(900)}${image}</picture>`)).toEqual(['image.jpg'])
    expect(namesOf(`<picture>${source(1100)}${image}</picture>`)).toEqual(['source.jpg'])
  })

  it('takes the first of two sources that fit, since the next can be a crop for tablets', () => {
    const desk = '<source media="(min-width: 1024px)" srcset="desk.jpg 1400w">'
    const tablet = '<source media="(min-width: 600px)" srcset="tablet.jpg 1536w">'
    expect(namesOf(`<picture>${desk}${tablet}${phone}</picture>`)).toEqual(['desk.jpg'])
  })

  it('takes a readable format only from the sources with the same media', () => {
    const avif = '<source media="(min-width: 768px)" type="image/avif" srcset="desk.avif">'
    const webp =
      '<source media="screen and (min-width:768px)" type="image/webp" srcset="desk.webp">'
    expect(namesOf(`<picture>${avif}${webp}${phone}</picture>`)).toEqual(['desk.webp'])
    expect(namesOf(`<picture>${avif}${phone}</picture>`)).toEqual(['desk.avif'])
  })

  it.each([
    [
      'srcset',
      '<img srcset="preview.jpg 40w" data-srcset="real.jpg 1x, real-2.jpg 2x">',
      'real-2.jpg',
    ],
    ['src', '<img src="preview.jpg" data-src="real.avif">', 'real.avif'],
    ['src', '<img src="preview.jpg" data-srcset="real.avif 1x">', 'real.avif'],
  ])('takes no preview from %s beside a late file', (_, img, expected) => {
    expect(namesOf(img)).toEqual([expected])
  })

  it.each([
    ['<img srcset="real.jpg 900w" data-srcset="data:image/gif;base64,R0lGOD 1x">'],
    ['<img src="real.jpg" data-src="/i/blank.gif">'],
    ['<img src="real.jpg" data-srcset="#">'],
  ])('takes the plain file when the late one is a placeholder: %s', (img) => {
    expect(namesOf(img)).toEqual(['real.jpg'])
  })
})

describe('which images are content', () => {
  it('reads a width in percent as no size in pixels', () => {
    const [image] = imagesOf('<img src="chart.png" width="50%">')
    expect(image).toMatchObject({ src: 'https://news.example/chart.png' })
    expect(image).not.toHaveProperty('width')
  })

  it('reads a width in em as 16 pixels each', () => {
    expect(imagesOf('<img src="chart.png" width="20em">')).toMatchObject([{ width: 320 }])
  })

  it('reads an address of blanks as none', () => {
    expect(namesOf('<img src=" ">')).toEqual([])
  })

  it('records only a size that is a whole number', () => {
    const [image] = imagesOf(`<img src="chart.png" width="${'9'.repeat(400)}" height="480.5">`)
    expect(image).toMatchObject({ height: 480 })
    expect(image).not.toHaveProperty('width')
  })

  it.each([
    'width="0%" height="0%"',
    'width="1px;"',
    'height="1.0"',
    'width="1em"',
    'width="1.5rem"',
    'width="-1" height="-1"',
  ])('leaves out an image with %s', (size) => {
    expect(namesOf(`<img src="count.php" ${size}>`)).toEqual([])
  })

  it('keeps a photo whose name ends in a tracker word, and leaves trackers out', () => {
    const files = [
      'eye-tracking.png',
      'google-pixel.jpg',
      'pixel.gif',
      'tracking-pixel.png',
      'clear-pixel.gif',
      'transparent-1x1.png',
    ]
    expect(namesOf(files.map((file) => `<img src="/i/${file}">`).join(''))).toEqual([
      'eye-tracking.png',
      'google-pixel.jpg',
    ])
  })

  const fallback = '<noscript><img src="real.jpg"></noscript>'

  it.each([
    ['a data: placeholder', '<img src="data:image/gif;base64,R0lGOD">', ['real.jpg']],
    ['a blank.gif placeholder', '<img src="/i/blank.gif">', ['real.jpg']],
    ['the real image in another size', '<img src="real-800.jpg">', ['real-800.jpg']],
    ['no image, as a tracker has', '<p>Text.</p>', []],
    ['nothing', '', []],
    ['a placeholder in a picture', '<picture><img src="data:,"></picture>', ['real.jpg']],
    ['a block with a placeholder in it', '<div><img src="data:,"></div>', []],
    ['a tracker of one pixel', '<img src="data:," width="1" height="1">', []],
  ])('reads a noscript image after %s', (_, before, expected) => {
    expect(namesOf(`${before}${fallback}`)).toEqual(expected)
  })

  it.each([
    ['the loaded image', '<img src="real-800.jpg">', ['real-800.jpg']],
    ['a block with the loaded image', '<div><img src="real-800.jpg"></div>', ['real-800.jpg']],
    ['the next placeholder', '<img src="data:,">', ['real.jpg']],
    ['a tracker', '<img src="count.php" width="1" height="1">', ['real.jpg']],
    ['a paragraph', '<p>Text.</p>', ['real.jpg']],
    ['a list deeper down', '<ul><li><img src="next.jpg"></li></ul>', ['real.jpg', 'next.jpg']],
  ])('reads a noscript image that stands before %s', (_, after, expected) => {
    expect(namesOf(`<img src="data:,">${fallback}${after}`)).toEqual(expected)
  })

  it('reads only the first noscript image, and none that is never shown', () => {
    const placeholder = '<img src="data:,">'
    const two = '<noscript><img src="real.jpg"><img src="count.php"></noscript>'
    const hidden = '<noscript><img src="count.php" style="display:none"></noscript>'
    expect(namesOf(`${placeholder}${two}`)).toEqual(['real.jpg'])
    expect(namesOf(`${placeholder}${hidden}`)).toEqual([])
  })
})

describe('authors and dates', () => {
  const metaOf = (head: string, notes: string[] = []) =>
    extractMeta(
      parseDocument(`<!doctype html><head>${head}</head><body></body>`, URL_),
      URL_,
      notes,
    )
  const block = (json: string) => `<script type="application/ld+json">${json}</script>`
  const article =
    '{"@type":"Article","headline":"One two","author":{"name":"Ann Lee"},"datePublished":"2024-01-01"}'

  it.each([
    ['a raw line break in a string', article.replace('One two', 'One\ntwo')],
    ['a raw tab in a string', article.replace('One two', 'One\ttwo')],
    ['a CDATA wrapper', `//<![CDATA[\n${article}\n//]]>`],
    ['a CDATA wrapper in block comments', `/*<![CDATA[*/${article}/*]]>*/`],
  ])('reads JSON-LD with %s', (_, json) => {
    const notes: string[] = []
    expect(metaOf(block(json), notes)).toMatchObject({ author: 'Ann Lee', published: '2024-01-01' })
    expect(notes).toEqual([])
  })

  it('notes a JSON-LD block that cannot be read', async () => {
    const page = await extractDocument(
      `<!doctype html><html><head><title>T</title>${block('{"@type":')}</head><body><p>Text.</p></body></html>`,
      URL_,
    )
    expect(page.notes).toEqual([
      '1 JSON-LD block could not be read, so facts such as the author may be missing.',
    ])
  })

  it('counts the blocks that cannot be read, and leaves out empty ones', () => {
    const notes: string[] = []
    metaOf(`${block('{"a":')}${block('{,}')}${block(' ')}`, notes)
    expect(notes).toEqual([
      '2 JSON-LD blocks could not be read, so facts such as the author may be missing.',
    ])
  })

  it('leaves the text of valid JSON-LD as it is', () => {
    const name = 'Ann O\u0092Lee\u007f'
    expect(metaOf(block(`{"author":{"name":"${name}"}}`)).jsonld).toEqual([{ author: { name } }])
    const broken = metaOf(block(`{"headline":"One\ntwo","author":{"name":"${name}"}}`))
    expect(broken.jsonld).toEqual([{ headline: 'One two', author: { name } }])
  })

  it.each([
    [['Ann Lee', 'ann lee'], 'Ann Lee'],
    [['Ann Lee, Bo Ek', 'Ann Lee'], 'Ann Lee, Bo Ek'],
    [['Bo Ek', 'Ann Lee, bo ek'], 'Ann Lee, bo ek'],
    [['Ann Lee', 'By Ann Lee'], 'Ann Lee'],
    [['Ann Lee', 'Joann Leeds'], 'Ann Lee, Joann Leeds'],
    [['Ann Lee', 'Ann Lee-Smith'], 'Ann Lee, Ann Lee-Smith'],
    [['Åsa Öst', 'ÅSA ÖST', '王伟', '王伟明'], 'Åsa Öst, 王伟, 王伟明'],
  ])('names the authors %j once', (names, expected) => {
    const tags = names.map((name) => `<meta name="author" content="${name}">`)
    expect(metaOf(tags.join('')).author).toBe(expected)
  })

  it('names every author, and takes a name before an address', async () => {
    const two = '<meta name="author" content="Ann Lee"><meta name="author" content="Bo Ek">'
    const profile = '<meta property="article:author" content="https://social.example/ann">'
    expect(metaOf(two).author).toBe('Ann Lee, Bo Ek')
    expect(metaOf(`${profile}${block(article)}`).author).toBe('Ann Lee')
    const page = await extractDocument(
      `<!doctype html><html><head><title>T</title>${profile}</head><body><p>Text.</p></body></html>`,
      URL_,
    )
    expect(page.author).toBe('https://social.example/ann')
  })

  it('takes an address in the author tag only when nothing names the author', async () => {
    const address = '<meta name="author" content="https://social.example/ann">'
    expect(metaOf(`${address}${block(article)}`).author).toBe('Ann Lee')
    // Too short a time for the main text, so nothing but the tag is left.
    const page = await extractDocument(
      `<!doctype html><html><head>${address}</head><body><p>Text.</p></body></html>`,
      URL_,
      { timeoutMs: 1 },
    )
    expect(page.author).toBe('https://social.example/ann')
  })

  it.each([
    ['when the page has no other', '', '2021'],
    [
      'after the full date in its text',
      '<time datetime="2021-05-04T00:00:00Z">4 May 2021</time>',
      '2021-05-04T00:00:00Z',
    ],
  ])('takes the date of a paper %s', async (_, time, expected) => {
    const page = await extractDocument(
      `<!doctype html><html><head><title>T</title><meta name="citation_publication_date" content="2021"></head><body><article><h1>T</h1>${time}<p>Text.</p></article></body></html>`,
      URL_,
    )
    expect(page.published).toBe(expected)
  })
})

describe.skipIf(!available('tesseract', hasBinary('tesseract')))('the OCR cache', () => {
  const chart = join(import.meta.dirname, 'fixtures', 'ocr', 'chart.png')

  async function read(cacheDir: string, files = ['aaaaaaaaaaaa.png']) {
    const dir = await tempDir()
    await mkdir(join(dir, 'images'))
    const rows = files.map((file) => ({ src: file, file: `images/${file}`, page: URL_ }))
    for (const file of files) await copyFile(chart, join(dir, 'images', file))
    await writeFile(join(dir, 'images.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n'))
    const lines: string[] = []
    const log = (line: string) => lines.push(line)
    const result = await runOcr({ dir, engine: 'tesseract', cacheDir, log })
    return { ...result, last: lines.at(-1) }
  }

  it.each([
    ['cut short', '{"width":640,"hei'],
    ['full of zero bytes', '\0'.repeat(200)],
    ['holding null', 'null'],
    ['without lines', '{}'],
  ])(
    'reads an image again when its saved result is %s, and replaces the file',
    async (_, bytes) => {
      const cacheDir = await tempDir()
      await read(cacheDir)
      const [name = ''] = await readdir(join(cacheDir, 'ocr'))
      const path = join(cacheDir, 'ocr', name)
      const good = await readFile(path, 'utf8')
      await writeFile(path, bytes)
      expect(await read(cacheDir)).toMatchObject({ read: 1 })
      expect(await readFile(path, 'utf8')).toBe(good)
      expect(await readdir(join(cacheDir, 'ocr'))).toEqual([name])
    },
  )

  it('replaces a damaged result that is locked, and leaves no other file', async () => {
    const cacheDir = await tempDir()
    await read(cacheDir)
    const [name = ''] = await readdir(join(cacheDir, 'ocr'))
    expect(name).toMatch(/\.json$/)
    const path = join(cacheDir, 'ocr', name)
    await writeFile(path, '{"width":640,"hei')
    // Only a new file put in its place can replace it, so no reader meets a half-written one.
    await chmod(path, 0o444)
    expect(await read(cacheDir)).toMatchObject({ read: 1 })
    expect(JSON.parse(await readFile(path, 'utf8'))).toHaveProperty('lines')
    expect(await readdir(join(cacheDir, 'ocr'))).toEqual([name])
  })

  it('names the formats it did not read', async () => {
    const { last } = await read(await tempDir(), ['aaaaaaaaaaaa.png', 'bbbbbbbbbbbb.avif'])
    expect(last).toBe('OCR (tesseract-eng): 1 of 1 images read, 1 skipped (not read: .avif).')
  })
})
