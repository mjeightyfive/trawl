import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { crawl } from '../src/crawl.ts'
import { HostQueue } from '../src/hosts.ts'
import { profileDir, recordSite } from '../src/profiles.ts'
import type { PageRecord } from '../src/types.ts'
import { parseKinds } from '../src/url.ts'
import { available, hasChrome, jsonl, options, tempDir } from './helpers.ts'
import { html, serve } from './serve.ts'

const chrome = available('chrome', hasChrome())
/** Chrome, and HTTP as the measure of what is right. */
const modes = chrome ? [true, false] : [false]

type Site = Awaited<ReturnType<typeof serve>>
const sites: Site[] = []
const site = async (handle: Parameters<typeof serve>[0]) => {
  const started = await serve(handle)
  sites.push(started)
  return started
}
afterEach(async () => {
  vi.restoreAllMocks()
  delete process.env.TRAWL_PROFILES_DIR
  await Promise.all(sites.splice(0).map((started) => started.close()))
})

const run = async (seed: string, extra: Partial<Parameters<typeof options>[0]> = {}) => {
  const opts = await options({
    seeds: [seed],
    level: 1,
    concurrency: 1,
    renderer: undefined,
    ...extra,
  })
  const result = await crawl(opts)
  const rows = await jsonl<PageRecord>(join(opts.outDir, 'pages.jsonl'))
  const files = await jsonl<{ url: string }>(join(opts.outDir, 'files.jsonl'))
  return {
    result,
    rows,
    written: rows.filter((row) => !row.error).map((row) => new URL(row.finalUrl).pathname),
    failed: rows.filter((row) => row.error).map((row) => new URL(row.url).pathname),
    notes: rows.map((row) => row.notes).filter((notes) => notes.length > 0),
    files: files.map((file) => new URL(file.url).pathname).sort(),
    skipped: result.skipped.map(({ url, reason }) => [new URL(url).pathname, reason]),
  }
}

/** Answers with a bot check. */
const wall = (res: ServerResponse): true => {
  res.writeHead(403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' })
  res.end('<title>Just a moment</title>')
  return true
}

const links = (...paths: string[]) => paths.map((path) => `<a href="${path}">${path}</a>`).join(' ')

describe.each(modes)('each step of a page (in Chrome: %s)', (browser) => {
  it('is checked against robots.txt before it is asked for', async () => {
    const own = await site((path, res) => {
      if (path === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('User-agent: *\nDisallow: /members\n')
        return true
      }
      if (path === '/start') return html(res, links('/go', '/moved'))
      if (path === '/go' || path === '/moved') {
        res.writeHead(302, { location: path === '/go' ? '/members/one' : '/landed' }).end()
        return true
      }
      if (path === '/landed' || path === '/members/one') return html(res, `<p>${path}</p>`)
    })
    const { written, skipped } = await run(`${own.url}/start`, { browser })
    expect(written).toEqual(['/start', '/landed'])
    expect(skipped).toEqual([['/go', 'disallowed by robots.txt']])
    expect(own.hits('/members/one')).toBe(0)
  })

  it('counts for the host that answered: a bot check on another site stops that site only', async () => {
    const partner = await site((path, res) => {
      if (path !== '/landing') return
      res.writeHead(403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' })
      res.end('<title>Just a moment</title>')
      return true
    })
    const own = await site((path, res) => {
      if (path === '/start') return html(res, links('/out', '/next'))
      if (path === '/next') return html(res, '<p>Next.</p>')
      if (path !== '/out') return
      res.writeHead(302, { location: `${partner.url}/landing` }).end()
      return true
    })
    const { written, result } = await run(`${own.url}/start`, { browser })
    expect(written).toEqual(['/start', '/next'])
    expect(result.blockedHosts.map(({ host }) => host)).toEqual([new URL(partner.url).host])
  })

  it('is judged where it is when it is an error page, also when its script moves on', async () => {
    const own = await site((path, res) => {
      if (path === '/start') return html(res, links('/wall', '/next'))
      if (path === '/landed') return html(res, '<p>Landed.</p>')
      if (path !== '/wall') return
      res.writeHead(403, { 'content-type': 'text/html' })
      res.end("<title>Just a moment</title><script>location.href='/landed'</script>")
      return true
    })
    const { written, result } = await run(`${own.url}/start`, { browser })
    expect(written).toEqual(['/start'])
    expect(result.blockedHosts).toMatchObject([{ reason: 'Cloudflare challenge' }])
    expect(own.hits('/landed') + own.hits('/next')).toBe(0)
  })

  it('is saved when it holds a file, whatever its address looks like', async () => {
    const own = await site((path, res) => {
      if (path === '/start') return html(res, links('/csv', '/pdf', '/attached', '/clip'))
      const types: Record<string, Record<string, string>> = {
        '/csv': { 'content-type': 'text/csv' },
        '/pdf': { 'content-type': 'application/pdf' },
        '/attached': {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="report.zip"',
        },
        '/clip': { 'content-type': 'video/mp4' },
      }
      const headers = types[path]
      if (!headers) return
      res.writeHead(200, headers).end('a,b\n1,2\n')
      return true
    })
    const { written, failed, files, skipped } = await run(`${own.url}/start`, { browser })
    expect({ written, failed }).toEqual({ written: ['/start'], failed: [] })
    expect(files).toEqual(['/attached', '/csv', '/pdf'])
    expect(skipped).toEqual([['/clip', 'excluded media']])
    expect(own.hits('/csv')).toBe(1)
  })

  it('keeps the status and Retry-After of an answer without a body', async () => {
    const own = await site((path, res) => {
      if (path === '/start') {
        if (own.hits(path) > 1) return html(res, links('/gone'))
        res.writeHead(429, { 'retry-after': '1' }).end()
        return true
      }
      if (path !== '/gone' && path !== '/robots.txt') return
      res.writeHead(404).end()
      return true
    })
    const { written, failed } = await run(`${own.url}/start`, { browser })
    expect({ written, failed }).toEqual({ written: ['/start'], failed: ['/gone'] })
    const [first, second] = own.seen.filter((request) => request.path === '/start')
    expect((second?.at ?? 0) - (first?.at ?? 0)).toBeGreaterThanOrEqual(1_000)
  })

  it('is asked for as the site wrote it, and recorded without tracking marks', async () => {
    const own = await site((path, res) => {
      if (path === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('User-agent: *\nDisallow: /*?utm_medium\n')
        return true
      }
      if (path === '/start') return html(res, links('/page', '/closed', '/get', '/pick.csv'))
      if (path === '/page?utm_source=x') return html(res, '<p>Marked.</p>')
      if (path === '/get?gclid=1' || path === '/pick.csv?gclid=1') {
        res.writeHead(200, { 'content-type': 'text/csv' }).end('a,b\n1,2\n')
        return true
      }
      const marks: Record<string, string> = {
        '/page': 'utm_source=x',
        '/closed': 'utm_medium=x',
        '/get': 'gclid=1',
        '/pick.csv': 'gclid=1',
      }
      if (!marks[path]) return
      res.writeHead(302, { location: `${path}?${marks[path]}` }).end()
      return true
    })
    const { rows, failed, files, skipped } = await run(`${own.url}/start`, { browser })
    expect(rows.map((row) => row.finalUrl)).toEqual([`${own.url}/start`, `${own.url}/page`])
    expect({ failed, files }).toEqual({ failed: [], files: ['/get', '/pick.csv'] })
    expect(skipped).toEqual([['/closed', 'disallowed by robots.txt']])
    expect([own.hits('/page'), own.hits('/page?utm_source=x')]).toEqual([1, 1])
  })

  it('is checked against robots.txt with its tracking marks when it leads to a file', async () => {
    const own = await site((path, res) => {
      if (path === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('User-agent: *\nDisallow: /*?utm_medium\n')
        return true
      }
      if (path === '/start') return html(res, links('/closed.csv'))
      if (path !== '/closed.csv') return
      res.writeHead(302, { location: '/closed.csv?utm_medium=x' }).end()
      return true
    })
    const { files, skipped } = await run(`${own.url}/start`, { browser })
    expect(files).toEqual([])
    expect(skipped).toEqual([['/closed.csv', 'disallowed by robots.txt']])
    expect(own.hits('/closed.csv?utm_medium=x')).toBe(0)
  })

  it('is left out when a page starts a download, and the page is written', async () => {
    const own = await site((path, res) => {
      const later = (to: string) =>
        html(res, `<p>Thanks.</p><script>setTimeout(()=>{location.href='${to}'},50)</script>`)
      if (path === '/start')
        return html(res, links('/script', '/script-hop', '/named', '/meta', '/click', '/server'))
      if (path === '/script') return later('/get')
      if (path === '/script-hop') return later('/server')
      if (path === '/named') return later('/report.csv')
      if (path === '/meta') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<meta http-equiv="refresh" content="0;url=/get"><main><p>Thanks.</p></main>')
        return true
      }
      if (path === '/click')
        return html(
          res,
          '<p>Thanks.</p><a id="a" download href="/report.csv">x</a><script>document.getElementById("a").click()</script>',
        )
      if (path === '/server') {
        res.writeHead(302, { location: '/get' }).end()
        return true
      }
      if (path !== '/get' && path !== '/report.csv') return
      res.writeHead(200, { 'content-type': 'text/csv' }).end('a,b\n1,2\n')
      return true
    })
    const { rows, written, failed, files } = await run(`${own.url}/start`, { browser })
    // Over HTTP the pages do not end in the order of their links.
    expect(written.toSorted()).toEqual([
      '/click',
      '/meta',
      '/named',
      '/script',
      '/script-hop',
      '/start',
    ])
    expect(rows.filter((row) => row.text.includes('Thanks.'))).toHaveLength(5)
    expect(failed).toEqual([])
    // A redirect by the server is another matter: the link itself led to the file.
    expect(files).toEqual(['/server'])
    expect(own.hits('/report.csv')).toBe(0)
  })

  it('is tried again when it holds a file that breaks off', async () => {
    const own = await site((path, res) => {
      if (path === '/start') return html(res, links('/once', '/broken'))
      if (path !== '/once' && path !== '/broken') return
      const whole = path === '/once' && own.hits(path) > 1
      res.writeHead(200, { 'content-type': 'text/csv', 'content-length': 800 })
      res.write('1,2\n'.repeat(whole ? 200 : 100))
      if (whole) res.end()
      else setTimeout(() => res.destroy(), 100)
      return true
    })
    const { files, failed, skipped } = await run(`${own.url}/start`, { browser, attempts: 3 })
    expect(files).toEqual(['/once'])
    expect([own.hits('/once'), own.hits('/broken')]).toEqual([2, 3])
    // Over HTTP trawl does not know that the address held a file, so it is a failed page there.
    if (browser) {
      expect(failed).toEqual([])
      expect(skipped).toEqual([['/broken', expect.stringContaining('400 of 800 bytes')]])
    }
  })

  it('asks for robots.txt again after a 503, and reads one that is sent as a download', async () => {
    const own = await site((path, res) => {
      if (path === '/start') return html(res, '<p>Start.</p>')
      if (path !== '/robots.txt') return
      if (own.hits(path) === 1) res.writeHead(503).end()
      else {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end('User-agent: *\nAllow: /\n')
      }
      return true
    })
    expect((await run(`${own.url}/start`, { browser })).written).toEqual(['/start'])
    expect(own.hits('/robots.txt')).toBe(2)
  })
})

/** Tells the address check that this name is public. It really leads to this machine. */
const resolve = async (name: string) =>
  name === 'public.localhost'
    ? [{ address: '192.0.2.10', family: 4 }]
    : [{ address: '127.0.0.1', family: 4 }]

describe.skipIf(!chrome)('a private address is not asked', () => {
  it('when the start page redirects there', async () => {
    const own = await site((path, res) => {
      if (path === '/private') return html(res, '<p>Router.</p>')
      if (path !== '/start') return
      res.writeHead(302, { location: `http://127.0.0.1:${own.port}/private` }).end()
      return true
    })
    const seed = `http://public.localhost:${own.port}/start`
    const { written, skipped } = await run(seed, { browser: true, resolve })
    expect(written).toEqual([])
    expect(skipped).toEqual([['/start', 'private address (loopback)']])
    expect(own.hits('/private')).toBe(0)
  })

  it('when anything on a page redirects there, or by WebSocket', async () => {
    const own = await site((path, res) => {
      const hop = (kind: string) => `/hop/${kind}`
      if (path.startsWith('/hop/')) {
        res.writeHead(302, { location: `http://127.0.0.1:${own.port}/private${path.slice(4)}` })
        res.end()
        return true
      }
      if (path.startsWith('/private')) {
        // A server that lets other sites read its answer is the worst case.
        res.writeHead(200, { 'access-control-allow-origin': '*' }).end('secret')
        return true
      }
      if (path !== '/start') return
      return html(
        res,
        `<style>@font-face{font-family:f;src:url('${hop('font')}')} p{font-family:f}</style><p>Text.</p>
        <img src="${hop('img')}"><img crossorigin src="${hop('img-cors')}"><link rel="stylesheet" href="${hop('css')}">
        <iframe src="${hop('frame')}"></iframe>
        <form id="f" action="${hop('form')}" target="t"></form><iframe name="t"></iframe>
        <script>
          fetch('${hop('fetch')}').catch(() => {})
          fetch('${hop('fetch-no-cors')}', { mode: 'no-cors' }).catch(() => {})
          fetch('${hop('fetch-post')}', { method: 'POST', body: 'x' }).catch(() => {})
          fetch('${hop('fetch-keepalive')}', { keepalive: true }).catch(() => {})
          const xhr = new XMLHttpRequest()
          xhr.open('GET', '${hop('xhr')}')
          xhr.send()
          new EventSource('${hop('events')}')
          import('${hop('module')}').catch(() => {})
          navigator.sendBeacon('${hop('beacon')}', 'x')
          new Worker(URL.createObjectURL(new Blob(["fetch('http://public.localhost:${own.port}/hop/worker').catch(() => {})"])))
          document.getElementById('f').submit()
          new WebSocket('ws://127.0.0.1:${own.port}/private/socket')
        </script>`,
      )
    })
    const reached: string[] = []
    own.server.on('upgrade', (request, socket) => {
      reached.push(request.url ?? '')
      socket.destroy()
    })
    const seed = `http://public.localhost:${own.port}/start`
    expect((await run(seed, { browser: true, level: 0, resolve })).written).toEqual(['/start'])
    // A form adds a question mark to its address.
    const asked = own.seen.map((request) => request.path.replace(/\?.*/, ''))
    const kinds = ['img', 'img-cors', 'css', 'font', 'frame', 'form', 'beacon', 'worker']
    const scripted = ['fetch', 'fetch-no-cors', 'fetch-post', 'fetch-keepalive', 'xhr', 'events']
    for (const kind of [...kinds, ...scripted, 'module']) expect(asked).toContain(`/hop/${kind}`)
    expect([...reached, ...asked.filter((path) => path.startsWith('/private'))]).toEqual([])
  })

  it.each([null, 'test'])('ahead of time for a page (profile: %s)', async (profile) => {
    const own = await site((path, res) => {
      if (path.startsWith('/hop/')) {
        res.writeHead(302, { location: `http://127.0.0.1:${own.port}/private${path.slice(4)}` })
        res.end()
        return true
      }
      if (path.startsWith('/private')) return html(res, '<p>Router.</p>')
      if (path !== '/start') return
      const urls = (...paths: string[]) => [{ urls: paths, eagerness: 'immediate' }]
      const rules = {
        prefetch: urls(`http://127.0.0.1:${own.port}/private/straight`, '/hop/prefetch'),
        prerender: urls('/hop/prerender'),
      }
      const body = `<p>Text.</p><script type="speculationrules">${JSON.stringify(rules)}</script>`
      return html(res, body)
    })
    const seed = `http://public.localhost:${own.port}/start`
    if (profile) {
      process.env.TRAWL_PROFILES_DIR = await tempDir()
      await recordSite(profile, seed)
    }
    const settings = { browser: true, level: 0, resolve, profile }
    expect((await run(seed, settings)).written).toEqual(['/start'])
    expect(
      own.seen.map((request) => request.path).filter((path) => /hop|private/.test(path)),
    ).toEqual([])
  })
})

describe.skipIf(!chrome)('a page that moves on by itself', () => {
  it('is followed as a redirect is, and one that reloads itself is read', async () => {
    const own = await site((path, res) => {
      if (path === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('User-agent: *\nDisallow: /members\n')
        return true
      }
      const move = (to: string) => html(res, `<p>${path}</p><script>location.href='${to}'</script>`)
      if (path === '/start') return html(res, links('/js', '/js-members', '/reloads'))
      if (path === '/js') return move('/landed')
      if (path === '/js-members') return move('/members/two')
      if (path === '/reloads')
        return html(res, '<p>Live.</p><script>setTimeout(()=>location.reload(),50)</script>')
      if (path === '/landed' || path === '/members/two') return html(res, `<p>${path}</p>`)
    })
    const { written, skipped, failed } = await run(`${own.url}/start`, { browser: true })
    expect({ written, failed }).toEqual({ written: ['/start', '/landed', '/reloads'], failed: [] })
    expect(skipped).toEqual([['/js-members', 'disallowed by robots.txt']])
    expect(own.hits('/members/two')).toBe(0)
    expect(own.hits('/reloads')).toBe(2)
  })

  it('is read itself when the step gives no page', { timeout: 90_000 }, async () => {
    const gone = await serve(() => undefined)
    await gone.close()
    const answers: Record<string, (res: ServerResponse) => unknown> = {
      '/empty': (res) => res.writeHead(204).end(),
      '/missing': (res) => res.writeHead(404, { 'content-type': 'text/html' }).end('<p>None.</p>'),
      '/busy': (res) => res.writeHead(500, { 'content-type': 'text/html' }).end('<p>Busy.</p>'),
      '/missing-file': (res) => res.writeHead(404, { 'content-type': 'text/csv' }).end('a,b\n'),
      '/busy-file': (res) => res.writeHead(503, { 'content-type': 'text/csv' }).end('a,b\n'),
      '/breaks': (res) => res.destroy(),
      '/never': () => {},
      '/circle': (res) => res.writeHead(302, { location: '/circle' }).end(),
      '/hop': (res) => res.writeHead(302, { location: '/missing' }).end(),
    }
    const steps = Object.keys(answers)
    const pages = [...steps.map((step) => `/to${step}`), '/to/nobody', '/first']
    const own = await site((path, res) => {
      const move = (to: string) =>
        html(
          res,
          `<p>Text of ${path}.</p><script>setTimeout(()=>{location.href='${to}'},50)</script>`,
        )
      if (path === '/start') return html(res, links(...pages))
      if (path === '/to/nobody') return move(`${gone.url}/page`)
      if (path === '/first') return move('/second')
      if (path === '/second') return move('/missing?second')
      if (path.startsWith('/to/')) return move(path.slice(3))
      const answer = answers[path]
      if (!answer) return
      answer(res)
      return true
    })
    const { rows, written, failed, skipped } = await run(`${own.url}/start`, {
      browser: true,
      concurrency: 4,
      attempts: 2,
      timeoutMs: 6_000,
    })
    expect({ failed, skipped }).toEqual({ failed: [], skipped: [] })
    // In a chain of moves, the last page that can be read is the one that is written.
    const read = [...pages.slice(0, -1), '/second']
    expect(written.toSorted()).toEqual(['/start', ...read].toSorted())
    const texts = rows.map((row) => /Text of (\S+)\./.exec(row.text)?.[1]).filter(Boolean)
    expect(texts.toSorted()).toEqual(read.toSorted())
    // Each page twice, and its step no more often than an answer of that kind is asked for.
    for (const page of pages.slice(0, -1)) expect([page, own.hits(page)]).toEqual([page, 2])
    // Chrome itself repeats a request whose connection closes, so /breaks has no fixed number.
    const once = ['/empty', '/missing-file', '/never', '/missing?second']
    for (const step of once) expect([step, own.hits(step)]).toEqual([step, 1])
    for (const step of ['/busy', '/busy-file']) expect([step, own.hits(step)]).toEqual([step, 2])
    // Once by its own page, and once by the redirect.
    expect(own.hits('/missing')).toBe(2)
  })

  it('is read itself when the step meets a bot check, which stops only the host of the step', async () => {
    const partner = await site((path, res) => (path === '/wall' ? wall(res) : undefined))
    const own = await site((path, res) => {
      const move = (to: string) => html(res, `<p>Text.</p><script>location.href='${to}'</script>`)
      if (path === '/start') return html(res, links('/out', '/out-again'))
      if (path === '/out') return move(`${partner.url}/wall`)
      if (path === '/out-again') return move(`${partner.url}/other`)
    })
    const { written, failed, skipped, result } = await run(`${own.url}/start`, { browser: true })
    expect(written.toSorted()).toEqual(['/out', '/out-again', '/start'])
    expect({ failed, skipped }).toEqual({ failed: [], skipped: [] })
    expect(partner.seen.map((request) => request.path)).toEqual(['/robots.txt', '/wall'])
    expect(result.blockedHosts.map(({ host }) => host)).toEqual([new URL(partner.url).host])
  })

  it('is read itself when it moves on to a file, and a link to that file marked nofollow is listed', async () => {
    const own = await site((path, res) => {
      const link = '<a rel="nofollow" href="/a.csv">a</a>'
      if (path === '/start') return html(res, `${links('/js')} ${link}`)
      if (path === '/js') return html(res, `<p>Here.</p><script>location.href='/moved'</script>`)
      if (path === '/moved') {
        res.writeHead(302, { location: '/a.csv' }).end()
        return true
      }
      if (path !== '/a.csv') return
      res.writeHead(200, { 'content-type': 'text/csv' }).end('1,2\n')
      return true
    })
    const { written, files, skipped } = await run(`${own.url}/start`, { browser: true })
    expect({ written, files }).toEqual({ written: ['/start', '/js'], files: [] })
    expect(skipped).toEqual([['/a.csv', 'the site marked the link nofollow']])
  })

  it('is not asked for again when its step meets a bot check on the same host', async () => {
    const own = await site((path, res) => {
      if (path === '/start') return html(res, "<p>Text.</p><script>location.href='/wall'</script>")
      if (path === '/wall') return wall(res)
    })
    const { rows } = await run(`${own.url}/start`, { browser: true })
    expect(rows.map((row) => row.error)).toEqual(['challenged: Cloudflare challenge'])
    expect(own.seen.map((request) => request.path)).toEqual(['/robots.txt', '/start', '/wall'])
  })

  it('is left out when the robots.txt of the step answers that it is busy', async () => {
    const partner = await site((path, res) => {
      if (path !== '/robots.txt') return
      res.writeHead(503).end()
      return true
    })
    const own = await site((path, res) => {
      if (path === '/start') return html(res, links('/out'))
      if (path === '/out')
        return html(res, `<p>Out.</p><script>location.href='${partner.url}/page'</script>`)
    })
    const { written, skipped } = await run(`${own.url}/start`, { browser: true, attempts: 2 })
    expect(written).toEqual(['/start'])
    expect(skipped).toEqual([['/out', 'disallowed by robots.txt']])
  })

  it('does not wait for the file that it starts to download', async () => {
    const own = await site((path, res) => {
      if (path === '/start')
        return html(res, "<p>Thanks.</p><script>setTimeout(()=>{location.href='/get'},50)</script>")
      if (path !== '/get') return
      // The rest never comes, so whoever reads the body waits for the time limit and asks again.
      res.writeHead(200, { 'content-type': 'text/csv' }).write('a,b\n1,2\n')
      return true
    })
    const settings = { browser: true, attempts: 2, timeoutMs: 3_000 }
    const { written } = await run(`${own.url}/start`, settings)
    expect(written).toEqual(['/start'])
    expect(own.hits('/get')).toBe(1)
  })

  it('keeps the part after # of each step, and shows the view it names', async () => {
    const own = await site((path, res) => {
      const move = (to: string) => html(res, `<script>location.href='${to}'</script>`)
      if (path === '/start') return html(res, links('/js', '/server', '/both'))
      if (path === '/js') return move('/app1#/docs')
      if (path === '/both') return move('/pass#/docs')
      if (path === '/server' || path === '/pass') {
        // A redirect without a part of its own keeps the one of the address it came from.
        res.writeHead(302, { location: path === '/server' ? '/app2#/docs' : '/app3' }).end()
        return true
      }
      if (path.startsWith('/app'))
        return html(
          res,
          `<p id="view"></p><script>document.getElementById('view').textContent = 'View ' + location.hash + ' of ${path}'</script>`,
        )
    })
    const { rows } = await run(`${own.url}/start`, { browser: true })
    const views = rows.slice(1).map((row) => [row.finalUrl, /View.*/.exec(row.text)?.[0]])
    expect(views).toEqual(
      ['/app1', '/app2', '/app3'].map((path) => [`${own.url}${path}`, `View #/docs of ${path}`]),
    )
  })

  it('is followed too when its server sent it back to the same address first', async () => {
    const own = await site((path, res) => {
      if (path === '/start') return html(res, links('/page'))
      if (path === '/landed') return html(res, '<p>Landed.</p>')
      if (path === '/page?utm_source=x')
        return html(res, "<p>Moving.</p><script>location.href='/landed'</script>")
      if (path !== '/page') return
      res.writeHead(302, { location: '/page?utm_source=x' }).end()
      return true
    })
    const { written } = await run(`${own.url}/start`, { browser: true })
    expect(written).toEqual(['/start', '/landed'])
  })

  it('is read as far as it came when it may not leave while it still loads', async () => {
    const move = (to: string) => `<p>Text.</p><script>location.href='${to}'</script><p>Rest.</p>`
    const send = '<form id="f" method="post" action="/sent"></form><p>Form.</p>'
    const own = await site((path, res) => {
      if (path === '/start') return html(res, links('/form', '/circle'))
      if (path === '/circle') return html(res, move('/circle/two'))
      if (path === '/circle/two') return html(res, move('/circle'))
      if (path === '/form')
        return html(
          res,
          `${send}<script>document.getElementById('f').submit()</script><p>Rest.</p>`,
        )
    })
    const { written, failed, notes } = await run(`${own.url}/start`, { browser: true })
    expect({ written, failed }).toEqual({ written: ['/start', '/form', '/circle'], failed: [] })
    const note = expect.stringContaining('moved on while it was loading')
    expect(notes).toEqual([[note], [note]])
    expect([own.hits('/circle'), own.hits('/circle/two'), own.hits('/sent')]).toEqual([2, 1, 0])
  })
})

it.skipIf(!chrome)(
  'a page sent as an attachment is a file, and --exclude files leaves it out',
  async () => {
    const own = await site((path, res) => {
      if (path !== '/report') return
      res.writeHead(200, { 'content-type': 'text/html', 'content-disposition': 'attachment' })
      res.end('<p>Report.</p>')
      return true
    })
    const kept = await run(`${own.url}/report`, { browser: true })
    expect({ written: kept.written, files: kept.files }).toEqual({
      written: [],
      files: ['/report'],
    })
    const exclude = parseKinds('media,files')
    const left = await run(`${own.url}/report`, { browser: true, exclude })
    expect({ files: left.files, skipped: left.skipped }).toEqual({
      files: [],
      skipped: [['/report', 'excluded files']],
    })
  },
)

describe.skipIf(!chrome)('a signed-in page that redirects to another site', () => {
  /** A site of the profile that signs it in with every answer, and the site `/go` leads to. */
  const signedInSite = async () => {
    const other = await site((path, res) =>
      path === '/landing' ? html(res, '<p>Another site.</p>') : undefined,
    )
    const own = await site((path, res) => {
      // Cookies ignore the port, so Chrome would send this one to both sites.
      res.setHeader('set-cookie', 'session=ok; Path=/')
      if (path === '/start') return html(res, links('/go'))
      if (path !== '/go') return
      res.writeHead(302, { location: `${other.url}/landing` }).end()
      return true
    })
    process.env.TRAWL_PROFILES_DIR = await tempDir()
    await recordSite('test', own.url)
    const signedIn = { browser: true, profile: 'test', userAgent: null }
    return { own, other, signedIn }
  }

  it('is not followed there when it is a link', async () => {
    const { own, other, signedIn } = await signedInSite()
    const linked = await run(`${own.url}/start`, { ...signedIn, scope: 'domain' })
    expect(linked.written).toEqual(['/start'])
    expect(linked.skipped).toEqual([['/go', 'outside the sites of profile "test"']])
    expect(own.seen.at(-1)).toMatchObject({ path: '/go', cookie: 'session=ok' })
    expect(other.seen).toEqual([])
  })

  it('is written without the sign-in when it is a start page', async () => {
    const { own, other, signedIn } = await signedInSite()
    // A cookie on disk, as `trawl login` leaves it. The Chrome for the other site must not have it.
    const context = await chromium.launchPersistentContext(profileDir('test'), {
      channel: 'chrome',
      headless: true,
    })
    const expires = Math.floor(Date.now() / 1000) + 3600
    await context.addCookies([{ name: 'saved', value: 'yes', url: own.url, expires }])
    await context.close()

    const started = await run(`${own.url}/go`, { ...signedIn, level: 0 })
    expect(started.written).toEqual(['/landing'])
    expect(own.seen.at(-1)?.path).toBe('/go')
    expect(own.seen.at(-1)?.cookie).toContain('saved=yes')
    expect(own.seen.at(-1)?.cookie).toContain('session=ok')
    expect(other.hits('/landing')).toBe(1)
    expect(other.seen.map((request) => request.cookie).filter(Boolean)).toEqual([])
  })
})

it.skipIf(!chrome)('reads the text that a script fetches after the page has loaded', async () => {
  const own = await site((path, res) => {
    if (path === '/start') {
      const show = "document.getElementById('out').textContent = text"
      const script = `fetch('/late').then((r) => r.text()).then((text) => { ${show} })`
      return html(res, `<p id="out">Wait.</p><script>${script}</script>`)
    }
    if (path !== '/late') return
    setTimeout(() => res.end('It came late.'), 1_500)
    return true
  })
  const { rows } = await run(`${own.url}/start`, { browser: true })
  expect(rows[0]?.text).toContain('It came late.')
})

it('never asks sooner than Crawl-delay', async () => {
  // The smallest gap that the random spread of the usual delay can give.
  vi.spyOn(Math, 'random').mockReturnValue(0)
  const queue = new HostQueue('example.test', { concurrency: 1, delayMs: 0 })
  queue.raiseDelay(200)
  const started = Date.now()
  await queue.run(async () => {})
  await queue.run(async () => {})
  expect(Date.now() - started).toBeGreaterThanOrEqual(199)
})
