import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { charactersOf, isUnnamedUtf8, rereadAsUtf8 } from '../src/charset.ts'
import { crawl } from '../src/crawl.ts'
import type { PageRecord } from '../src/types.ts'
import { available, hasChrome, jsonl, options } from './helpers.ts'
import { serve } from './serve.ts'

const chrome = available('chrome', hasChrome())

const PAGE = `<!doctype html><html><head><title>3 × 4 à é</title></head><body>
<main><h1>Größe</h1><p id="size">Zwölf × 漢字 😀 voilà</p><p id="copy"></p><p>caf&eacute; café</p>
<table><tr><th>Maß</th><th>Wert</th></tr><tr><td>Höhe</td><td>3 × 4</td></tr></table>
<a href="/end?q=é">Übersicht</a> <img src="/a.png" alt="Ein Gerät à la carte">
<canvas width="300" height="200" aria-label="Säulen"></canvas></main>
<script>
document.getElementById('copy').textContent = 'Copied: ' + document.getElementById('size').textContent
</script></body></html>`

const western = (text: string) => Buffer.from(text, 'latin1')
const asWestern = (text: string) => new TextDecoder('windows-1252').decode(Buffer.from(text))
/** Puts right `text` in a page whose own bytes hold the characters of `page`. */
const reread = (text: string, page: string) => rereadAsUtf8(text, charactersOf(Buffer.from(page)))

/** Right text in which two or three characters side by side look like one misread character. */
const LOOKALIKES = ['CAFÉ\u00a0!', '«\u00a0café\u00a0»', '„Spaß“ groß\u00a0x', 'CAFÉ» « café »']

describe.skipIf(!chrome)('the character set of a page in Chrome', () => {
  it('is UTF-8 when the page names none and is UTF-8, and Chrome’s own choice otherwise', async () => {
    const send = (res: ServerResponse, body: string | Buffer, type = 'text/html', status = 200) => {
      res.writeHead(status, { 'content-type': type }).end(body)
      return true as const
    }
    const moved = `URL.createObjectURL(new Blob(['<title>\\u00c3\\u00a9</title>'], { type: 'text/html' }))`
    const pages: Record<string, (res: ServerResponse) => true> = {
      '/none': (res) => send(res, PAGE),
      '/zipped': (res) => {
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })
        res.end(gzipSync(PAGE))
        return true
      },
      '/to-none': (res) => {
        res.writeHead(302, { location: '/target' }).end()
        return true
      },
      '/target': (res) => send(res, '<title>à</title>'),
      '/slow-part': (res) => send(res, '<title>à</title><p>x<img src="/never.png">'),
      '/header': (res) => send(res, '<title>é</title>', 'text/html; charset=windows-1252'),
      '/meta': (res) => send(res, '<meta charset="windows-1252"><title>é</title>'),
      '/mark': (res) => send(res, '\ufeff<title>é Ã©</title>'),
      '/western': (res) => send(res, western('<title>VOCÊ» Ã© Café</title>')),
      '/plain': (res) => send(res, '<title>&Atilde;&copy;</title>'),
      '/blob': (res) => send(res, `<title>é</title><script>location = ${moved}</script>`),
      '/moves': (res) => send(res, '<title>é</title><script>location = "/next"</script>'),
      '/next': (res) => send(res, western('<title>Ã© Café</title>')),
      '/entities': (res) =>
        send(
          res,
          `<title>It’s</title><p>CAF&Eacute;&nbsp;!</p><p>&laquo;&nbsp;caf&eacute;&nbsp;&raquo;</p>
<p>&bdquo;Spa&szlig;&ldquo; gro&szlig;&nbsp;x</p><p id="fetched"></p><script>
fetch('/words.json').then((answer) => answer.json()).then((words) => {
  document.getElementById('fetched').textContent = words
})</script>`,
        ),
      '/words.json': (res) => send(res, JSON.stringify(LOOKALIKES[3]), 'application/json'),
      '/missing': (res) => send(res, PAGE, 'text/html', 404),
      '/data.csv': (res) => send(res, 'Maß,Ã©\n1,2\n', 'text/csv'),
      '/no-end': (res) => {
        res.writeHead(200, { 'content-type': 'text/html' }).write(PAGE)
        return true
      },
    }
    const linked = Object.keys(pages).filter(
      (path) => !['/target', '/next', '/words.json'].includes(path),
    )
    const links = linked.map((path) => `<a href="${path}">${path}</a>`)
    const own = await serve((path, res) => {
      if (path === '/') return send(res, `<main>${links.join(' ')}</main>`)
      if (path === '/never.png') return true
      return pages[path]?.(res)
    })
    try {
      const opts = await options({
        seeds: [`${own.url}/`],
        level: 1,
        browser: true,
        renderer: undefined,
        screenshots: true,
        timeoutMs: 4_000,
        attempts: 1,
      })
      await crawl(opts)
      const rows = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
      const at = (path: string) =>
        rows.find((row) => [row.url, row.finalUrl].includes(own.url + path))

      for (const path of ['/none', '/zipped']) {
        const row = at(path)
        expect(row?.title).toBe('3 × 4 à é')
        expect(row?.text).toContain('Copied: Zwölf × 漢字 😀 voilà')
        expect(row?.text).toContain('café café')
        expect(row?.tables).toEqual([{ csv: 'tables/maß-wert.csv', rows: 1 }])
        expect(row?.links.map((link) => link.text)).toEqual(['Übersicht'])
        expect(row?.links[0]?.url).toBe(`${own.url}/end?q=%C3%A9`)
        expect(row?.images.map((image) => image.alt)).toContain('Ein Gerät à la carte')
      }
      const images = await jsonl<{ alt: string }>(join(opts.outDir, 'images.jsonl'))
      expect(images.map((image) => image.alt)).toContain('Säulen')

      const kept = ['/header', '/meta', '/mark', '/western', '/plain']
      expect(Object.fromEntries(kept.map((path) => [path, at(path)?.title]))).toEqual({
        '/header': 'Ã©',
        '/meta': 'Ã©',
        '/mark': 'é Ã©',
        '/western': 'VOCÊ» Ã© Café',
        '/plain': 'Ã©',
      })
      expect(at('/entities')?.title).toBe('It’s')
      const words = at('/entities')?.text.replaceAll('\u00a0', ' ')
      // The text of a page has no space before an exclamation mark.
      const shown = ['CAFÉ!', '« café »', '„Spaß“ groß x', 'CAFÉ» « café »']
      for (const right of shown) expect(words).toContain(right)
      expect(at('/target')?.title).toBe('à')
      expect(at('/next')?.title).toBe('Ã© Café')
      expect(at('/slow-part')?.title).toBe('à')
      // This page took the place of the one the server sent, so those bytes say nothing of it.
      expect(at('/blob')?.title).toBe('ÃƒÂ©')
      expect(at('/missing')).toMatchObject({ status: 404 })
      expect(at('/no-end')?.error).toBeTruthy()
      for (const path of Object.keys(pages)) expect([path, own.hits(path)]).toEqual([path, 1])
    } finally {
      await own.close()
    }
  }, 60_000)
})

/** Every character that UTF-8 can hold. */
function everyCharacter(): string {
  const all: string[] = []
  for (let code = 0; code <= 0x10ffff; code++) {
    if (code < 0xd800 || code > 0xdfff) all.push(String.fromCodePoint(code))
  }
  return all.join('')
}

it('brings back every character that UTF-8 can hold', () => {
  const text = everyCharacter()
  expect(reread(asWestern(text), text) === text).toBe(true)
  const spaced = (given: string) => given.replaceAll('\u00a0', '&nbsp;')
  // Chrome writes `&nbsp;` for a no-break space wherever it came from, also as half of `à`.
  expect(reread(spaced(asWestern(text)), text) === text).toBe(true)
})

it('brings back any text, whatever stands beside what', () => {
  // A fixed seed, so that a failure comes back.
  let seed = 20_270_101
  const below = (limit: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
    return Math.floor((seed / 2 ** 32) * limit)
  }
  const ranges = [0x80, 0x100, 0x800, 0xd800, 0x110000]
  const character = () => {
    const code = below(ranges[below(ranges.length)] ?? 0x80)
    return code >= 0xd800 && code <= 0xdfff ? '\ufffd' : String.fromCodePoint(code)
  }
  for (let turn = 0; turn < 5_000; turn++) {
    const text = Array.from({ length: below(12) }, character).join('')
    expect(reread(asWestern(text), text)).toBe(text)
  }
})

it('leaves right characters that only look like a misread one the page does not hold', () => {
  for (const text of LOOKALIKES) {
    const given = text.replaceAll('\u00a0', '&nbsp;')
    expect(reread(`${given} ${asWestern('’')}`, '’')).toBe(`${given} ’`)
  }
})

it('leaves characters that are no misread UTF-8', () => {
  const held = charactersOf(Buffer.from(everyCharacter()))
  for (const text of [
    'é',
    'Ã',
    'é Ã',
    'VOCÊ',
    'à la',
    'à&nbsp;la',
    '漢字 😀',
    'À\u0080',
    'í\u00a0€',
  ]) {
    expect(rereadAsUtf8(text, held)).toBe(text)
  }
  expect(rereadAsUtf8('é Ã© é漢Ã—', held)).toBe('é é é漢×')
})

it('takes only a page for unnamed UTF-8 that is valid and names no set', () => {
  const utf8 = (text: string) => isUnnamedUtf8(Buffer.from(text))
  expect(utf8('<p>é</p>')).toBe(true)
  expect(utf8('<p>plain</p>')).toBe(false)
  expect(utf8('\ufeff<p>é</p>')).toBe(false)
  expect(isUnnamedUtf8(western('<p>VOCÊ» Ã© é</p>'))).toBe(false)
  // The last character is cut in two.
  expect(isUnnamedUtf8(Buffer.from('<p>é é').subarray(0, -1))).toBe(true)

  expect(utf8('<META Charset="x">é')).toBe(false)
  expect(utf8('<meta content="text/html; charset=x" http-equiv="Content-Type">é')).toBe(false)
  expect(utf8(`<head><style>${' '.repeat(9_000)}</style><meta charset="x"></head>é`)).toBe(false)
  expect(utf8('<meta name="description" content="On charset= in HTML">é')).toBe(true)
  expect(utf8(`<head></head>${'é'.repeat(1_000)}<script>'<meta charset="x">'</script>`)).toBe(true)
})
