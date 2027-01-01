import { afterAll, describe, expect, it } from 'vitest'
import { closeExtraction, extractDocument, parseDocument } from '../src/extract/document.ts'
import {
  keepSectionsNamedByHeading,
  longParagraphs,
  removeHiddenAsides,
} from '../src/extract/main-content.ts'
import { countWords } from '../src/extract/text.ts'

const URL_ = 'https://docs.example/guide'
const page = (body: string) =>
  `<!doctype html><html lang="en"><head><title>Guide</title></head><body>${body}</body></html>`
const prose = (word: string, count = 6) =>
  Array.from(
    { length: count },
    (_, i) =>
      `<p>${word}${i} This paragraph explains the ordinary matter of the article at a normal length, with a good number of plain words in it for the reader.</p>`,
  ).join('')
const article = (middle: string) =>
  page(`<main><article><h1>Guide</h1>${prose('FIRST')}${middle}${prose('SECOND')}</article></main>`)

afterAll(closeExtraction)

describe('pages that leave out optional tags', () => {
  const content = '<h1>Guide</h1><p>First sentence.</p><p>Second sentence.</p>'

  it.each([
    ['no body tag', `<html lang="en"><head><title>Guide</title></head>${content}</html>`],
    ['no closing head tag', `<html lang="en"><head><title>Guide</title>${content}</html>`],
  ])('reads a page with %s as the same page with every tag', async (_, html) => {
    const whole = await extractDocument(page(content), URL_)
    const short = await extractDocument(`<!doctype html>${html}`, URL_)
    expect(whole.text).toContain('Second sentence.')
    expect(short).toEqual(whole)
  })

  it('reads a page that starts with its title', async () => {
    const found = await extractDocument(`<!doctype html><title>Guide</title>${content}`, URL_)
    expect(found.title).toBe('Guide')
    expect(found.text).toContain('Second sentence.')
  })

  it('keeps the order of what stands before, in and after the body tag', async () => {
    const [one, two, three, four] = ['One.', 'Two.', 'Three.', 'Four.'].map((n) => `<p>${n}</p>`)
    const found = await extractDocument(
      `<html><head><title>Guide</title></head>${one}${two}<body>${three}</body>${four}</html>`,
      URL_,
    )
    expect(found.text).toBe('One.\n\nTwo.\n\nThree.\n\nFour.')
  })

  it('keeps text that stands in no element', async () => {
    const found = await extractDocument(
      `<!doctype html><title>Guide</title>Loose words.${content}`,
      URL_,
    )
    expect(found.text).toContain('Loose words.')
  })

  it('reads the data of a page in page order when some stands after the body', async () => {
    const data = (name: string) =>
      `<script type="application/ld+json">{"author":"${name}"}</script>`
    const html = page(content + data('Ann')).replace('</html>', `${data('Ben')}</html>`)
    const found = await extractDocument(html, URL_)
    expect(found.jsonld).toEqual([{ author: 'Ann' }, { author: 'Ben' }])
    expect(found.author).toBe('Ann')
  })

  it('gives an empty page an empty record and a note', async () => {
    const found = await extractDocument('', URL_)
    expect(found).toMatchObject({ text: '', wordCount: 0, notes: ['The page was empty.'] })
  })
})

describe('hidden text beside a short page', () => {
  const cookies = (attribute: string) =>
    `<div ${attribute}><h2>Privacy</h2>${prose('COOKIE', 14)}</div>`

  it.each(['hidden', 'aria-hidden="true"', 'style="display:none"'])(
    'keeps the visible page and leaves out a cookie window with %s',
    async (attribute) => {
      const hours = '<main><h1>Hours</h1><ul><li>Monday nine to five</li>'
      const found = await extractDocument(
        page(
          `${hours}<li>Tuesday nine to six</li><li>Friday closed</li></ul></main>${cookies(attribute)}`,
        ),
        URL_,
      )
      expect(found.text).toContain('Tuesday nine to six')
      expect(found.text).not.toContain('COOKIE')
      expect(found.notes).toEqual([])
    },
  )

  it('still takes the links, tables and images of a closed menu', async () => {
    const menu =
      '<div hidden><a href="/shop">Shop</a><img src="/map.png" alt="Map"><table><tr><th>Day</th><th>Open</th></tr><tr><td>Monday</td><td>Nine</td></tr></table></div>'
    const found = await extractDocument(
      page(`<main><h1>Hours</h1>${prose('OPEN')}</main>${menu}`),
      URL_,
    )
    expect(found.links.map(({ url }) => url)).toEqual(['https://docs.example/shop'])
    expect(found.images).toHaveLength(1)
    expect(found.tables).toHaveLength(1)
  })

  it.each([
    ['a placeholder', `<main>Loading</main><div hidden><article>${prose('REAL')}</article></div>`],
    [
      'an open window',
      `<div aria-hidden="true"><main><h1>Topic</h1>${prose('REAL')}</main></div><div role="dialog"><h1>Cookies</h1><p>We use cookies for many things, and this window says which ones they are.</p></div>`,
    ],
    [
      'closed answers',
      `<main><h1>Questions</h1><p>Every question we get about the shop has its answer here.</p><div style="display:none">${prose('REAL')}</div></main>`,
    ],
    [
      'a title in the page header',
      `<header><h1>A guide to the town for all the people who visit it in summer</h1><p>Written by the people who have lived here for many years.</p></header><div style="display:none">${prose('REAL')}</div>`,
    ],
    [
      'a long title and no main element',
      `<div><h1>A guide to the town for all the people who visit it in summer</h1></div><div style="display:none">${prose('REAL')}</div>`,
    ],
    [
      'the first part of a page that React streams',
      `<main><h1>Town</h1><p>Written by the people who have lived here for many years.</p><template id="B:0"></template></main><div hidden id="S:0">${prose('REAL')}</div>`,
    ],
  ])('still reads the hidden article behind %s', async (_, body) => {
    expect((await extractDocument(page(body), URL_)).text).toContain('REAL5')
  })
})

describe('an open window over a page', () => {
  const words = 'We use cookies for many things, and this window says which ones they are.'
  const behind = {
    'with a main element': `<div aria-hidden="true"><main><h1>Topic</h1>${prose('REAL')}</main></div>`,
    'without a main element': `<div aria-hidden="true"><h1>Topic</h1>${prose('REAL')}</div>`,
  }
  const windows = {
    'a dialog element with an article': `<dialog open><article><h2>Cookies</h2><p>${words}</p></article></dialog>`,
    'a dialog role with an article': `<div role="dialog"><article><h2>Cookies</h2><p>${words}</p></article></div>`,
    'an alert dialog with an article': `<div role="alertdialog"><article><h2>Cookies</h2><p>${words}</p></article></div>`,
    'a modal block with an article': `<div aria-modal="true"><article><h2>Cookies</h2><p>${words}</p></article></div>`,
    'a dialog role with a title': `<div role="dialog"><h1>Cookies</h1><p>${words}</p></div>`,
  }
  const cases = Object.entries(windows).flatMap(([kind, open]) =>
    Object.entries(behind).flatMap(([main, real]) => [
      [kind, 'before', main, open + real],
      [kind, 'after', main, real + open],
    ]),
  )

  it.each(cases)(
    'that is %s, %s a page %s, leaves the page whole',
    async (_, _place, _main, body) => {
      const found = await extractDocument(page(body), URL_)
      expect(found.text).toContain('REAL0')
      expect(found.text).toContain('REAL5')
    },
  )

  it('or a side column with a short article leaves a main part that a script shows later', async () => {
    const side = `<aside><article><h2>Tip</h2><p>${words}</p></article></aside>`
    const main = `<main style="display:none"><h1>Topic</h1>${prose('REAL')}</main>`
    for (const body of [side + main, main + side]) {
      expect((await extractDocument(page(body), URL_)).text).toContain('REAL5')
    }
  })

  it.each([
    ['an article', `<article><h1>Hours</h1><p>OPEN ${words}</p></article>`],
    ['a title', `<div><h1>Hours</h1><p>OPEN ${words}</p></div>`],
  ])('does not let a closed window in beside a visible page with %s', async (_, visible) => {
    const closed = `<div hidden><h2>Privacy</h2>${prose('COOKIE', 14)}</div>`
    const open = '<div role="dialog"><h1>News</h1><p>Get our letter.</p></div>'
    const found = await extractDocument(page(open + visible + closed), URL_)
    expect(found.text).toContain('OPEN')
    expect(found.text).not.toContain('COOKIE')
  })
})

describe('a page nested a thousand levels deep', () => {
  const nested = (open: string, close: string, inner: string) =>
    open.repeat(1000) + inner + close.repeat(1000)

  // Reading every level again took over ten seconds, on the main thread, where no limit applies.
  // Now it takes milliseconds, so this limit holds on a busy machine too.
  it.each([
    ['articles with few words', nested('<article>', '</article>', '<p>Few words.</p>')],
    ['articles with an id', nested('<article id="part-one">', '</article>', prose('REAL'))],
    [
      'blocks with a paragraph',
      `<main>${nested('<div style="display:flex"><p>Few.</p>', '</div>', prose('REAL'))}</main>`,
    ],
    ['headings', `<main>${nested('<h2><div>', '</div></h2>', 'Few words.')}</main>`],
  ])('is read in little time when it nests %s', { timeout: 300_000 }, (_, body) => {
    const doc = parseDocument(page(body), URL_)
    const started = performance.now()
    keepSectionsNamedByHeading(doc)
    removeHiddenAsides(doc)
    longParagraphs(doc)
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})

describe('sections and paragraphs that look like clutter', () => {
  it('keeps a chapter whose id is made from its own heading', async () => {
    const chapter = `<section id="error-messages"><h2>Error messages</h2>${prose('CHAPTER', 2)}</section>`
    const found = await extractDocument(article(chapter), URL_)
    expect(found.markdown).toContain('## Error messages')
    expect(found.text).toContain('CHAPTER1')
    expect(found.notes).toEqual([])
  })

  it.each([
    ['newsletter-form', 'Get our letter', 'Leave your address and we write each week.'],
    ['comments-section', '3 replies', 'Great read, thanks a lot.'],
    ['cookie-banner', 'Cookies', 'We use cookies on this site.'],
    ['share-buttons', 'Share', 'Send this to a friend.'],
  ])('leaves out the clutter block %s', async (id, heading, text) => {
    const block = `<div id="${id}"><h3>${heading}</h3><p>CLUTTER ${text}</p></div>`
    expect((await extractDocument(article(block), URL_)).text).not.toContain('CLUTTER')
  })

  it.each([
    ['a form', '<p>CLUTTER Tell us.</p><form><button>Send</button></form>'],
    ['a field', '<p>CLUTTER Tell us.</p><input name="reply">'],
    ['a text box', '<p>CLUTTER Tell us.</p><textarea></textarea>'],
    ['no paragraph', '<ul><li>CLUTTER Tell us.</li></ul>'],
  ])('leaves out a comment block named by its heading, with %s', async (_, inside) => {
    const block = `<div id="leave-a-comment"><h3>Leave a comment</h3>${inside}</div>`
    expect((await extractDocument(article(block), URL_)).text).not.toContain('CLUTTER')
  })

  it.each([
    'nav',
    'aside',
    'footer',
    'form',
    'dialog',
    'noscript',
    'div role="dialog"',
    'div class="comments"',
    'div hidden',
    'div aria-hidden="true"',
    'div style="display:none"',
  ])('says nothing about the long paragraphs of a <%s>', async (tag) => {
    const block = `<${tag}>${prose('LEFT', 2)}</${tag.split(' ')[0]}>`
    const found = await extractDocument(article(block), URL_)
    expect(found.text).not.toContain('LEFT')
    expect(found.notes).toEqual([])
  })

  it('says nothing about reader comments that are articles of their own', async () => {
    const replies = `<div id="comments"><article>${prose('READER', 2)}</article></div>`
    const found = await extractDocument(article('').replace('</body>', `${replies}</body>`), URL_)
    expect(found.text).not.toContain('READER')
    expect(found.notes).toEqual([])
  })

  it('names no paragraph as left out when it stands on the page a second time', async () => {
    const twice = prose('TWICE', 1)
    const found = await extractDocument(
      page(
        `<main><article><h1>Guide</h1><section class="error-messages">${twice}</section>${prose('FIRST')}${twice}</article></main>`,
      ),
      URL_,
    )
    expect(found.text).toContain('TWICE0')
    expect(found.text).toContain('FIRST5')
    expect(found.notes).toEqual([])
  })

  it('names the long paragraphs of the main content that were left out', async () => {
    const section = `<section class="error-messages"><h2>Codes</h2>${prose('LOST', 2)}</section>`
    const found = await extractDocument(article(section), URL_)
    expect(found.text).not.toContain('LOST')
    expect(found.notes).toEqual([
      'Main-content extraction left out 2 long paragraphs of the main content, the first starting "LOST0 This paragraph explains the ordinary matter of the art".',
    ])
  })

  it('says nothing about reader comments it leaves out', async () => {
    const comments = `<div id="comments"><h2>Comments</h2>${prose('READER', 4)}</div>`
    const found = await extractDocument(
      article('').replace('</article>', `${comments}</article>`),
      URL_,
    )
    expect(found.text).not.toContain('READER')
    expect(found.notes).toEqual([])
  })

  it.each([
    '<p>© 2024 Ann Lee</p>',
    '<div><img src="/a.jpg"><div>© 2024 Ann Lee</div></div>',
    '<p>Comments</p>',
  ])('keeps the rest of an article after %s', async (line) => {
    const found = await extractDocument(article(line), URL_)
    expect(found.text).toContain('FIRST5')
    expect(found.text).toContain('SECOND5')
    expect(found.notes).toEqual([])
  })
})

describe('scripts written without spaces', () => {
  it.each([
    ['ja', 'これは普通の記事の段落であり、読者が必要とする情報を十分な長さで説明しています。'],
    ['zh', '这是一个普通的文章段落，用来说明读者需要了解的内容，长度正常。'],
    ['th', 'นี่คือย่อหน้าธรรมดาของบทความที่อธิบายสิ่งที่ผู้อ่านจำเป็นต้องรู้'],
  ])('keeps an article in %s apart from a long sidebar', async (_, sentence) => {
    const chapters = `<h2>${sentence.slice(0, 6)}</h2><p>${sentence.repeat(3)}</p>`.repeat(8)
    const links = Array.from({ length: 80 }, (_, i) => `<li><a href="/${i}">SIDE ${i}</a></li>`)
    const found = await extractDocument(
      page(
        `<main><article><h1>Topic</h1>${chapters}</article></main><div class="sidebar"><ul>${links.join('')}</ul></div>`,
      ),
      URL_,
    )
    expect(found.markdown).toMatch(/^## /m)
    expect(found.text).not.toContain('SIDE')
    expect(found.notes).toEqual([])
  })

  it('counts words between spaces, and splits only text that has none', () => {
    expect(countWords("Don't re-read £5.20, please")).toBe(4)
    expect(countWords('私は学生です')).toBeGreaterThan(2)
  })
})
