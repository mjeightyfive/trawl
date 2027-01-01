import { afterAll, describe, expect, it } from 'vitest'
import { closeExtraction, extractDocument, parseDocument } from '../src/extract/document.ts'
import { extractTables, prepareDocumentTables } from '../src/extract/tables.ts'
import { blockText } from '../src/extract/text.ts'

const documentOf = (body: string, url = 'https://shop.example/') =>
  parseDocument(`<!doctype html><html><body>${body}</body></html>`, url)
const tableOf = (rows: string) => extractTables(documentOf(`<table>${rows}</table>`))[0]
const cellOf = (html: string) =>
  tableOf(`<tr><th>a</th><th>b</th></tr><tr><td>row</td><td>${html}</td></tr>`)?.rows[0]?.[1]
const textOf = (html: string) => blockText(documentOf(html).body)
/** Wikipedia's form: the formula in a hidden span, and a picture of it beside that. */
const formula = (picture: string) =>
  `<span><span style="display: none;"><math><semantics><mrow><mi>E</mi><mo>=</mo><mi>m</mi></mrow><annotation encoding="application/x-tex">E=m</annotation></semantics></math></span>${picture}</span>`

afterAll(closeExtraction)

describe('values in a table cell', () => {
  it.each([
    ['a power', '10<sup>11</sup>', '10^11'],
    ['a negative power', '10<sup>-3</sup>', '10^-3'],
    ['a power beside a bold base', '<b>10</b><sup>11</sup>', '10^11'],
    ['a number base', '101<sub>2</sub>', '101_2'],
    ['a linked footnote', '120<sup><a href="#n3">3</a></sup>', '120[3]'],
    ['a footnote inside its link', '120<a href="#n3"><sup>3</sup></a>', '120[3]'],
    [
      'two linked footnotes',
      '120<sup><a href="#n1">1</a></sup><sup><a href="#n2">2</a></sup>',
      '120[1][2]',
    ],
    ['a mixed fraction', '2<sup>1</sup>/<sub>2</sub>', '2 1/2'],
    ['a unit and a formula', '5 m<sup>2</sup> CO<sub>2</sub>', '5 m2 CO2'],
    ['an ordinal', '1<sup>st</sup>', '1st'],
    ['an old and a new price', '<del>100</del><ins>80</ins>', '100 80'],
    ['an old price before plain text', '<s>100</s>80', '100 80'],
    ['two values with a line between', '12<hr>13', '12 13'],
    ['two preformatted values', '<pre>12</pre><pre>13</pre>', '12 13'],
    ['two choices', '<select><option>12</option><option>13</option></select>', '12 13'],
    ['a hidden sort key', '<span style="display: none">0000123</span>123', '123'],
    [
      'a formula with its source',
      '<math><semantics><msup><mn>10</mn><mn>11</mn></msup><annotation encoding="application/x-tex">10^{11}</annotation></semantics></math>',
      '10^{11}',
    ],
    ['a power before a unit', '4.5 ×10<sup>9</sup>/L', '4.5 ×10^9/L'],
    ['a power before a unit in letters', '10<sup>3</sup>/µL', '10^3/µL'],
    [
      'two footnotes around a slash',
      '120<sup><a href="#n3">3</a></sup>/80<sup><a href="#n4">4</a></sup>',
      '120[3]/80[4]',
    ],
    [
      'a footnote before a lowered number',
      '120<sup><a href="#n3">3</a></sup>/<sub>2</sub>',
      '120[3]/2',
    ],
    [
      'a power before a linked lowered number',
      '10<sup>3</sup>/<sub><a href="#n2">2</a></sub>',
      '10^3/2',
    ],
    ['a power before a lowered word', '10<sup>3</sup>/<sub>2 h</sub>', '10^3/2 h'],
    ['a mixed fraction with its own slash', '2<sup>1</sup>&frasl;<sub>2</sub>', '2 1⁄2'],
    ['a mixed fraction in a span', '2<span class="frac"><sup>1</sup>/<sub>2</sub></span>', '2 1/2'],
    [
      'a mixed fraction of three spans',
      '2<span><sup>1</sup></span><span>/</span><span><sub>2</sub></span>',
      '2 1/2',
    ],
    [
      'a mixed fraction in a link',
      '<a href="/pie">2<sup>1</sup>/<sub>2</sub> cups</a>',
      '2 1/2 cups',
    ],
    ['a power in a link with a word', '<a href="/x">10<sup>11</sup> stars</a>', '10^11 stars'],
    ['a power in a link of its own', '<a href="/x">10<sup>11</sup></a>', '10^11'],
    ['a power in a link after a bold base', '<a href="/x"><b>10</b><sup>11</sup></a>', '10^11'],
    ['a power that starts a link', '10<a href="/x"><sup>11</sup> stars</a>', '10^11 stars'],
    ['a number base before a slash', '10<sub>2</sub>/<sub>3</sub>', '10_2/3'],
    ['a power at the end of its own line', '<div>10<sup>3</sup></div>/<sub>2</sub>', '10^3 /2'],
    ['a named empty part after text', '5 <span aria-label="stars"></span>', '5 stars'],
    ['a named part that ends with an empty one', '<span aria-label="stars">5<i></i></span>', '5'],
    ['a price with raised cents', '$19<sup>99</sup>', '$19^99'],
    ['a linked price with raised cents', '<a href="/x">$19<sup>99</sup></a>', '$19^99'],
    [
      'a footnote in a span in its link',
      '120<a href="#n3"><span><sup>3</sup></span></a>',
      '120[3]',
    ],
    [
      'a footnote in its link in a span',
      '120<span><a href="#n3"><sup>3</sup></a></span>',
      '120[3]',
    ],
    ['a power in bold', '10<b><sup>11</sup></b>', '10^11'],
    ['a power in italics', '10<i><sup>11</sup></i>', '10^11'],
    ['a power in a span', '10<span><sup>11</sup></span>', '10^11'],
    ['a power in a span with a unit', '10<span><sup>11</sup> m</span>', '10^11 m'],
    ['a raised number after a space', '10 <sup>11</sup>', '10 11'],
    ['a struck price after its sign', '$<del>100</del>', '$100'],
    ['a struck number before its sign', '<s>100</s>%', '100%'],
    ['a struck number before a comma', '<del>100</del>, 80', '100, 80'],
    ['a struck letter', 'colo<del>u</del>r', 'colour'],
    ['a number before a struck number', '80<strike>100</strike>', '80 100'],
    ['two struck numbers', '<s>100</s><s>90</s>80', '100 90 80'],
    ['a struck number in bold', '<b><del>100</del></b><i>80</i>', '100 80'],
    ['a number around an empty struck part', '1<del></del>0', '10'],
    ['a formula beside its picture', formula('<img aria-hidden="true" alt="E=m">'), 'E=m'],
    ['a formula beside a picture with a name', formula('<img alt="E=m">'), 'E=m'],
    ['a formula beside a picture without a name', formula('<img alt="">'), 'E=m'],
    ['a formula beside an image role', formula('<img role="img" alt="E=m">'), 'E=m'],
    ['a negative power over a number', '10<sup>-3</sup>/<sub>2</sub>', '10^-3/2'],
    ['a visible span', '<span style="--a-display:none">12</span>', '12'],
    ['a hidden span after another style', '<span style="color:red; display:none">0</span>12', '12'],
  ])('writes %s so that it cannot be read as another number', (_, html, expected) => {
    expect(cellOf(html)).toBe(expected)
  })

  it.each([
    [
      'a power beside a paragraph',
      '<div>10<sup>11</sup> stars<p>More</p></div>',
      '10^11 stars\n\nMore',
    ],
    [
      'a power in a table row',
      '<table><tr><td><p>4</p></td><td>10<sup>9</sup>/L</td></tr></table>',
      '4 10^9/L',
    ],
    [
      'a raised number that starts a cell',
      '<table><tr><td>10</td><td><sup>1</sup> note</td></tr></table>',
      '10 1 note',
    ],
    [
      'a struck price beside a paragraph',
      '<div>$<del>100</del>80<p>More</p></div>',
      '$100 80\n\nMore',
    ],
    [
      'a struck price after a paragraph that is struck too',
      '<div><del><p>10</p>20</del>30<p>q</p></div>',
      '10\n\n20 30\n\nq',
    ],
    [
      'a new price before a struck part with a paragraph',
      '<div>30<s>20<p>10</p></s></div>',
      '30 20\n\n10',
    ],
    [
      'a struck part with a block in a table row',
      '<table><tr><td><del><div>10</div>20</del>30</td></tr></table>',
      '10 20 30',
    ],
    ['a struck letter around a block', '<div><del><p>More</p>colo</del>ur</div>', 'More\n\ncolour'],
    [
      'a formula',
      `<p>So ${formula('<img aria-hidden="true" alt="E=m">')} holds.</p>`,
      'So E=m holds.',
    ],
    [
      'a raised number that starts a paragraph',
      '<div>10<div><sup>1</sup> note<p>More</p></div></div>',
      '10\n\n1 note\n\nMore',
    ],
  ])('writes %s in the page text', (_, html, expected) => {
    expect(textOf(html)).toBe(expected)
  })

  it('reads text inside 3000 nested spans', { timeout: 120_000 }, () => {
    const nested = `<p>${'<span>'.repeat(3000)}10<sup>11</sup> stars${'</span>'.repeat(3000)}</p>`
    expect(textOf(nested)).toBe('10^11 stars')
  })

  it('writes a power the same way in the page text', async () => {
    const page = await extractDocument(
      `<!doctype html><html><head><title>Stars</title></head><body><main><h1>Stars</h1><p>The galaxy has 10<sup>11</sup> stars.</p></main></body></html>`,
      'https://stars.example/',
    )
    expect(page.text).toContain('The galaxy has 10^11 stars.')
  })
})

describe('column names', () => {
  it.each([
    ['Sort by Price', '<button aria-label="Sort by Price">Price</button>', 'Price'],
    ['Sort ascending', '<button aria-label="Sort ascending">Price</button>', 'Price'],
    ['no words of its own', '<button aria-label="Sort by Price"><svg></svg></button>', 'Price'],
    ['the column name Sort code', '<button>Sort code</button>', 'Sort code'],
    ['a name beside it', 'Price <button>Sort by Price</button>', 'Price'],
    [
      'a unit beside it',
      '<button aria-label="Sort by Price">Price</button> <span>(USD)</span>',
      'Price (USD)',
    ],
    [
      'a unit without brackets beside it',
      '<button aria-label="Sort by Weight">Weight</button> kg',
      'Weight kg',
    ],
    [
      'a unit beside it and no words of its own',
      '<button aria-label="Sort by Price"><svg></svg></button> (USD)',
      'Price (USD)',
    ],
    [
      'a Help button beside it',
      '<button aria-label="Sort by Price">Price</button><button aria-label="Help"></button>',
      'Price',
    ],
    [
      'a footnote beside it',
      '<button aria-label="Sort by Price">Price</button><sup><a href="#n1">1</a></sup>',
      'Price 1',
    ],
    [
      'a footnote beside it and no words of its own',
      '<button aria-label="Sort by Price"></button><sup><a href="#n1">1</a></sup>',
      'Price 1',
    ],
    ['the same name beside it', 'Price <button aria-label="Sort by Price">Price</button>', 'Price'],
    ['another name beside it', 'Qty <button>Sort by quantity</button>', 'Qty'],
    [
      'an arrow and a name beside it',
      'Price <button aria-label="Sort by Price">▲</button>',
      'Price',
    ],
    [
      'a direction and a name beside it',
      'Price <button aria-label="Sort by Price">desc</button>',
      'Price',
    ],
    ['an arrow', '<button aria-label="Sort by Price">▲</button>', 'Price'],
    [
      'no words of its own and a Help button beside it',
      '<button aria-label="Sort by Price"></button><button aria-label="Help"></button>',
      'Price',
    ],
    [
      'a place in the order and a name beside it',
      'Price <button aria-label="Sort by Price">1</button>',
      'Price',
    ],
    ['a year', '<button aria-label="Sort">2023</button>', '2023'],
    ['the words Sort ascending alone', '<button>Sort ascending</button>', 'column 1'],
    ['the words Sort descending alone', '<button>Sort descending</button>', 'column 1'],
  ])('keeps the name when the header holds a sort button with %s', (_, header, expected) => {
    expect(
      tableOf(`<tr><th>${header}</th><th>b</th></tr><tr><td>1</td><td>2</td></tr>`)?.header,
    ).toEqual([expected, 'b'])
  })

  it.each([
    [
      'two buttons, one with words',
      '<button aria-label="Sort by Price ascending">▲</button><button aria-label="Sort by Price">Price</button>',
      'Price',
    ],
    [
      'two buttons with two names',
      '<button>Sort by Price</button> <button>Sort by Weight</button>',
      'Weight',
    ],
    [
      'a second button in a hidden part',
      '<button aria-label="Sort by Price">▲</button><span hidden><button>Sort by Price desc</button></span>',
      'Price',
    ],
  ])('keeps one name for a header with %s', (_, header, expected) => {
    const table = tableOf(`<tr><th>${header}</th><th>b</th></tr><tr><td>1</td><td>2</td></tr>`)
    expect(table?.header).toEqual([expected, 'b'])
  })

  it('reads a large cell with 3000 sort buttons without a wait', () => {
    const buttons = Array.from(
      { length: 3000 },
      (_, n) => `<p>Row ${n} <button aria-label="Sort by Name ${n}">Name ${n}</button></p>`,
    )
    const doc = documentOf(`<table><tr><td>${buttons.join('')}</td><td>b</td></tr></table>`)
    const since = performance.now()
    prepareDocumentTables(doc)
    expect(performance.now() - since).toBeLessThan(2000)
    expect(doc.querySelectorAll('button')).toHaveLength(0)
    expect(doc.querySelector('td')?.textContent).toMatch(/Row 2999\s+Name 2999/)
  })

  const names = '<tr><th>Item</th><th>Price</th></tr>'
  const group = '<tr><th colspan="2" scope="rowgroup">Fruit</th></tr>'
  const apple = '<tr><td>Apple</td><td>1</td></tr>'

  it.each([
    ['after a thead', `<thead>${names}</thead><tbody>${group}${apple}</tbody>`],
    ['without a thead', `${names}${group}${apple}`],
  ])('keeps a group title %s in the rows', (_, rows) => {
    const table = tableOf(rows)
    expect(table?.header).toEqual(['Item', 'Price'])
    expect(table?.rows).toEqual([
      ['Fruit', 'Fruit'],
      ['Apple', '1'],
    ])
  })

  it.each([
    ['a title', '<tr><th colspan="2">Sales 2023</th></tr>', 'Sales 2023'],
    ['an empty row', '<tr></tr>', ''],
    ['two empty cells', '<tr><th></th><th></th></tr>', ''],
    ['nothing', '', ''],
  ])('reads the names below a thead that holds %s', (_, head, caption) => {
    const table = tableOf(`<thead>${head}</thead><tbody>${names}${group}${apple}</tbody>`)
    expect(table?.caption).toBe(caption)
    expect(table?.header).toEqual(['Item', 'Price'])
    expect(table?.rows).toEqual([
      ['Fruit', 'Fruit'],
      ['Apple', '1'],
    ])
  })

  it('stacks the names below a thead on those inside it', () => {
    const table = tableOf(
      '<thead><tr><th>Item</th><th colspan="2">2023</th></tr></thead><tbody><tr><th></th><th>Q1</th><th>Q2</th></tr><tr><td>Apple</td><td>1</td><td>2</td></tr></tbody>',
    )
    expect(table?.header).toEqual(['Item', '2023 Q1', '2023 Q2'])
    expect(table?.rows).toEqual([['Apple', '1', '2']])
  })

  it('stacks a third row that spans the columns beside a tall name', () => {
    const table = tableOf(
      '<tr><th rowspan="3">Item</th><th colspan="2">2023</th></tr><tr><th>Q1</th><th>Q2</th></tr><tr><th colspan="2">in USD</th></tr><tr><td>Apple</td><td>1</td><td>2</td></tr>',
    )
    expect(table?.header).toEqual(['Item', '2023 Q1 in USD', '2023 Q2 in USD'])
  })

  it('still stacks a second header row with one cell beside a spanned one', () => {
    const table = tableOf(
      '<tr><th rowspan="2">Item</th><th>2023</th></tr><tr><th>Q1</th></tr><tr><td>Apple</td><td>1</td></tr>',
    )
    expect(table?.header).toEqual(['Item', '2023 Q1'])
  })
})

describe('spans', () => {
  it('carries rowspan="0" to the end of the table part', () => {
    const table = tableOf(
      '<tbody><tr><th>Region</th><th>Value</th></tr><tr><td rowspan="0">North</td><td>1</td></tr><tr><td>2</td></tr></tbody><tfoot><tr><td>Total</td><td>3</td></tr></tfoot>',
    )
    expect(table?.rows).toEqual([
      ['North', '1'],
      ['North', '2'],
      ['Total', '3'],
    ])
  })

  it('carries a rowspan past a hundred rows', () => {
    const towns = Array.from({ length: 119 }, (_, i) => `<tr><td>town ${i + 1}</td></tr>`).join('')
    const table = tableOf(
      `<tr><th>Region</th><th>Town</th></tr><tr><td rowspan="120">North</td><td>town 0</td></tr>${towns}`,
    )
    expect(table?.rows.at(-1)).toEqual(['North', 'town 119'])
  })

  it('ends a header rowspan with the header', () => {
    const table = tableOf(
      '<thead><tr><th rowspan="2">Region</th><th>Value</th></tr></thead><tbody><tr><td>North</td><td>1</td></tr></tbody>',
    )
    expect(table?.header).toEqual(['Region', 'Value'])
    expect(table?.rows).toEqual([['North', '1']])
  })

  it('gives a table no more columns than its cells start', () => {
    const table = tableOf(
      '<tr><th>Item</th><th>Price</th></tr><tr><td colspan="100%">Fruit</td></tr><tr><td>Apple</td><td>1</td></tr>',
    )
    expect(table?.header).toEqual(['Item', 'Price'])
    expect(table?.rows[0]).toEqual(['Fruit', 'Fruit'])
  })
})

it('reads a cell that claims 20 million columns', { timeout: 120_000 }, () => {
  const wide = '<tr><td colspan="20000000" rowspan="2">Fruit</td></tr><tr></tr>'
  const table = tableOf(`<tr><th>Item</th><th>Price</th></tr>${wide}`)
  expect(table?.rows).toEqual([
    ['Fruit', 'Fruit'],
    ['Fruit', 'Fruit'],
  ])
})

it('reads a table of 130,000 rows', () => {
  const rows = '<tr><td>1</td><td>2</td></tr>'.repeat(130_000)
  expect(tableOf(`<tr><th>a</th><th>b</th></tr>${rows}`)?.rows).toHaveLength(130_000)
})

describe('what is left out of the tables', () => {
  const offer =
    '<p>I pay for Examine+ and its members get more.</p><table><tr><th>Service</th><th>Access</th></tr><tr><td>Examine+</td><td>members only</td></tr><tr><td>PubMed</td><td>free</td></tr></table>'

  it.each(['https://reexamine.com/tools', 'https://examine.blog.example/tools'])(
    'keeps them at %s, whose address only looks alike',
    (url) => {
      expect(prepareDocumentTables(documentOf(offer, url))).toEqual({ notes: [], paywalled: [] })
    },
  )

  it('keeps a sentence and a row that name Examine+ on another site', () => {
    const doc = documentOf(offer, 'https://blog.example/tools')
    expect(prepareDocumentTables(doc)).toEqual({ notes: [], paywalled: [] })
    expect(extractTables(doc)[0]?.rows).toHaveLength(2)
    expect(doc.querySelector('p')).not.toBeNull()
  })

  it('still removes both on the site they belong to', () => {
    const doc = documentOf(offer, 'https://examine.com/tools')
    expect(prepareDocumentTables(doc).notes).toHaveLength(2)
    expect(extractTables(doc)[0]?.rows).toEqual([['PubMed', 'free']])
  })

  it('keeps a heading row further down that names Examine+', () => {
    const rows = (head: string) =>
      `<thead><tr><th>${head}</th><th>Access</th></tr></thead><tbody><tr><td>PubMed</td><td>free</td></tr></tbody>`
    const doc = documentOf(
      `<table>${rows('Service')}${rows('Examine+ members')}</table>`,
      'https://examine.com/tools',
    )
    expect(extractTables(doc)[0]?.rows).toContainEqual(['Examine+ members', 'Access'])
  })

  it('notes a table with column names that is left out because it holds another table', () => {
    const inner = '<table><tr><td>adult</td><td>300 mg</td></tr></table>'
    const named = `<table><tr><th>Drug</th><th>Dose</th></tr><tr><td>Aspirin</td><td>${inner}</td></tr></table>`
    expect(prepareDocumentTables(documentOf(named)).notes).toEqual([
      'A table with the columns "Drug, Dose" holds another table; it is not in the CSVs.',
    ])
    const layout = `<table><tr><td>menu</td><td>${inner}</td></tr></table>`
    expect(prepareDocumentTables(documentOf(layout)).notes).toEqual([])
  })

  const notesOf = (body: string) => prepareDocumentTables(documentOf(body)).notes
  const holder = (names: string, inner: string) =>
    `<table><tr>${names}</tr><tr><td>Aspirin</td><td>${inner}</td></tr></table>`
  const drugDose = '<th>Drug</th><th>Dose</th>'
  const inner = '<table><tr><td>adult</td><td>300 mg</td></tr></table>'

  it('notes only the outermost of 300 tables in each other', { timeout: 120_000 }, () => {
    const nested = `${'<table><tr><th>a</th><th>b'.repeat(300)}${'</th></tr></table>'.repeat(300)}`
    expect(notesOf(nested)).toEqual([
      'A table with the columns "a, b" holds another table; it is not in the CSVs.',
    ])
  })

  it('notes a table with column names inside a layout table', () => {
    const layout = `<table><tr><td>menu</td><td>${holder(drugDose, inner)}</td></tr></table>`
    expect(notesOf(layout)).toHaveLength(1)
  })

  it('notes the names without the text of the tables inside them', () => {
    expect(notesOf(holder(`<th>Drug</th><th>Dose ${inner}</th>`, ''))).toEqual([
      'A table with the columns "Drug, Dose" holds another table; it is not in the CSVs.',
    ])
  })

  it('cuts long column names in the note', () => {
    const [note = ''] = notesOf(holder(`<th>Drug</th><th>${'long '.repeat(1000)}</th>`, inner))
    expect(note).toMatch(/^A table with the columns "Drug, long long .*…" holds another table;/)
    expect(note.length).toBeLessThan(300)
  })

  it.each([
    ['in a nav', `<nav>${holder(drugDose, inner)}</nav>`],
    ['in a hidden block', `<div aria-hidden="true">${holder(drugDose, inner)}</div>`],
    ['with one heading cell', `<table><tr><th>Menu</th></tr><tr><td>${inner}</td></tr></table>`],
    ['with empty heading cells', holder('<th></th><th></th>', inner)],
  ])('writes no note for a table %s', (_, body) => {
    expect(notesOf(body)).toEqual([])
  })
})
