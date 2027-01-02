# trawl

Crawl a site to a set depth and keep its text and data, ready for analysis: Markdown per page,
one JSON line per page, every table as CSV, and the images and documents it links to.

```bash
trawl https://example.com --level 2 --exclude files
```

## Install

Install trawl with npm. Node 24 has to be on the machine already.

```bash
npm install -g @mjefi/trawl
```

Or run one crawl without installing it:

```bash
npx @mjefi/trawl https://example.com
```

## Requirements

You need Node 24, and Google Chrome unless you pass `--http`.

- **Node 24** runs trawl. `npm install` gives you the built program.
- **Google Chrome** renders pages. `--http` fetches pages without Chrome.
- **`pdftotext`** reads the text of a PDF. A crawl still saves the PDF when it is missing, and says so.
- **`tesseract`** reads text in images. It is optional.
- **Apple Vision** reads text in images on macOS only, when you pass `--ocr`.

## Use it responsibly

You are responsible for following a site's terms and its copyright. `--profile` is for your own
accounts. trawl never bypasses a bot check.

## Limitations

The tests run on macOS and Linux. Apple Vision and the quarantine flag on downloads exist on macOS
only. Windows is not supported.

## Quick guide

![Start pages feed a frontier; every request passes robots.txt, per-host politeness, the
private-address guard and the cache; pages are extracted and links in scope go back to the
frontier; a bot check or a long wait stops that host](docs/how-it-works.svg)

**Pick the crawl.** Every flag is in [Crawl](#crawl).

| To keep | Run |
|---|---|
| one page | `trawl https://example.com/page` |
| a section, two links deep | `trawl https://example.com/docs/ --level 2 --scope path` |
| a site's text, nothing downloaded | `trawl https://example.com --level 3 --exclude files,data,images,media` |
| text and data files (CSV, xlsx), no documents or images | `… --exclude files,images,media` |
| pages over plain HTTP, without rendering | add `--http` |
| pages behind your sign-in | `trawl login <url> --profile work` once, then add `--profile work` |
| pages you saved from a browser | `trawl extract ~/Downloads/saved-pages` |
| the text in charts and images | add `--ocr` |
| a fresh copy instead of the cache | add `--refresh` |
| a large site, within bounds | add `--max-pages 200 --max-files 500 --max-bytes 500MB` |

`--exclude` replaces the default, so name `media` too when you still want videos left out.

**Read what came back.** Run these in the output folder; they need `jq`.

```bash
jq '{counts, capped, leafCapped, interrupted}' run.json
jq -r '.skipped[] | "\(.reason)\t\(.url)"' run.json
jq -r '.blockedHosts[] | "\(.host): \(.reason)"' run.json
jq -r 'select(.error == null) | [.wordCount, .url, .title] | @tsv' pages.jsonl
jq -r 'select(.error) | "\(.url)\t\(.error)"' pages.jsonl
jq -r '"\(.file)\t\(.alt // "")\t\(.page)"' images.jsonl
```

- `run.json` first: what was counted, left out, and why.
- `tables/*.csv`: tables merged by header row; the first columns are `page`, `heading` and
  `caption`, so each row says where it came from.
- `files/`: a PDF's text sits beside it as `<name>.txt`, and in `files.jsonl` as `text`.

**When a run comes up short.**

| You see | It means | Then |
|---|---|---|
| exit `1`, no pages | a start page failed or was refused | `jq .skipped,.failures run.json` |
| `host stopped: …` | a bot check, or a `Retry-After` or `Crawl-delay` over 2 minutes | trawl stops there by design; try another day |
| `disallowed by robots.txt` | the site asks crawlers to stay out | `--ignore-robots` is for sites you own or may crawl |
| `the site marked the link nofollow` | the site asks crawlers not to follow that link | start a crawl at that page if you want it |
| `private address (…)` | a public page pointed at your machine or network | `--allow-private` if you meant it |
| `capped` or `leafCapped` set | a limit was reached | raise `--max-pages`, `--max-files` or `--max-bytes` |
| thin or empty text with `--http` | the page builds itself in JavaScript | drop `--http` (Chrome is the default) |
| exit `2` | a usage error, caught before any request | the message names it |

Ctrl-C once lets requests in flight finish and writes `run.json` (exit `130`); twice quits now.
Closing the terminal or a time limit such as `timeout` stops a run like one Ctrl-C.
`trawl extract` stops in the same way, after the file it is reading.

## Crawl

```bash
trawl https://example.com
trawl https://example.com/docs/ --level 2 --scope path
trawl https://example.com --level 1 --exclude files,images --skip '/tag/*'
```

| Flag | Meaning | Default |
|---|---|---|
| `-l, --level <n>` | links to follow from the start page; 0 is that page only | `0` |
| `-x, --exclude <kinds>` | skip `files` (pdf, Office, archives), `data` (csv, json, xlsx…), `images`, `media` | `media` |
| `--skip <glob>` | leave out matching URLs; `*` matches anything, repeatable | — |
| `--scope <host\|domain\|path>` | which links count as the same site | `host` |
| `--max-pages <n>` | stop adding pages after this many; of links that differ only in their query, 25 per path are followed | `500` |
| `--max-files <n>` | save at most this many images and files, chart screenshots included | `2000` |
| `--max-bytes <size>` | save at most this much in images and files, e.g. `500MB` | `2GB` |
| `--browser` | render every page in Chrome | on |
| `--http` | fetch pages over HTTP; only empty app shells render in Chrome | off |
| `--profile <name>` | render with a saved, signed-in profile | — |
| `--profile-any-site` | let `--profile` render pages and download files outside the sites it signed in to | off |
| `--delay <ms>`, `--concurrency <n>` | per host; `Crawl-delay` can raise the delay | `1000`, `2` |
| `--refresh` | revalidate cached pages instead of reusing them | off |
| `--no-cache` | neither read nor write the disk cache | cache on |
| `--ignore-robots` | for sites you own or may crawl regardless | off |
| `--allow-private` | reach loopback, LAN and link-local addresses from any site | off |
| `--ocr` | read the text in images and chart screenshots afterwards, on this machine | off |
| `--user-agent <ua>` | the `User-Agent` to send, in Chrome and over HTTP | `trawl/<version> (+https://github.com/mjeightyfive/trawl)` with `--http`; Chrome's own plus that token, except with `--profile` |
| `--timeout <ms>` | per-request timeout, at least `1000` | `30000` |
| `-o, --out <dir>` | output directory; one that already holds a run, or a file or folder that a run writes, is refused | `./trawl-out/<host>-<time>` |

`--exclude files` keeps CSVs and spreadsheets, because those are analysis input. A glob that
starts with a scheme matches the whole URL; any other matches the path and query as the page wrote
them. Letters such as `é` can be typed as they are.
`--max-bytes` takes a number of bytes or a size such as `500MB`, `1.5G` or `2GB`, in binary
units, so `1GB` is 1024 MB.

## Output

```
trawl-out/<host>-<time>/
  pages/<path>.md      Markdown with front matter: url, title, description, author,
                       published, lang, depth, via, fetched_at
  pages.jsonl          one record per page: text, markdown, links, images, tables, JSON-LD, meta
  tables/<header>.csv  tables merged by header row, with page, heading and caption columns
  images/<hash>.<ext>  images stored once by content
  images.jsonl         one line per image: its source, file, alt, caption and context
  files/<name>         documents and data files; a PDF's text also goes beside it as <name>.txt
  files.jsonl          one line per file: its source, file, kind and a PDF's text
  ocr.jsonl            each image's text lines with confidence and position, after --ocr
  run.json             options, counts, skipped URLs and why, hosts that stopped the crawl
```

Values a page draws as icons usually carry an accessible name (`aria-label`, `title`, SVG
`<title>`), and trawl reads those as text. An effect drawn as an arrow with the label
"Strong decrease" lands in the CSV as `Strong decrease`.

A CSV cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'`,
so a spreadsheet shows it as text instead of running it as a formula. A signed number such as
`-5`, `+3.2` or `-12%` is left as it is.

The fields of each file:

- **`pages.jsonl`**: `url`, `finalUrl`, `depth`, `parent`, `status`, `via` (`http`, `browser`
  or `file`), `cached`, `fetchedAt`, `file` (the page's Markdown, or `null`), `title`,
  `description`, `lang`, `author`, `published`, `modified`, `canonical`, `wordCount`, `text`,
  `markdown`, `links` (`url` and `text`, and `nofollow` where the site marked the link so),
  `images` (`src` and `alt`; join to `images.jsonl` on `src`), `tables` (the `csv` each table went
  to and its `rows`), `jsonld`, `meta`, `notes`,
  `paywalled` (the `section` and `label` of every row a paywall locked; its values are never
  extracted) and `error`. A page that failed still has a row, with its `error` and nothing extracted.
- **`images.jsonl`**: `src`, `file`, `contentType`, `bytes`, `truncated` (the image was larger
  than 50 MB and is cut short), `page`, and what the page says about the image where it says it:
  `alt`, `title`, `caption`, `headings`, `context`, `linkText`.
- **`files.jsonl`**: `url`, `file`, `kind` (`files`, `data` or `media`), `contentType`,
  `bytes`, `truncated` (the file was larger than 50 MB and is cut short), the same context
  fields as an image, and for a PDF either `text` (from `pdftotext`, when it is installed) or
  `textError` (why there is none: `pdftotext` is not installed, the PDF needs a password, or it
  took over a minute, say).
- **`quarantine: false`** on an `images.jsonl` or `files.jsonl` row: on macOS every download
  gets the `com.apple.quarantine` flag, as a browser's downloads do, so Gatekeeper checks the
  file before it opens. `false` means setting the flag failed; the file is still saved.
- **`ocr.jsonl`**: `sha`, `file`, `src`, `page`, `alt`, `engine` (`vision` or
  `tesseract-<lang>`), `version`, `cached` (when the result was reused), `width`, `height`,
  `lines` (each with `text`, `confidence` from 0 to 1, and `box`: x, y, width and height as
  fractions of the image from its top-left corner) and `text`; or `error` when the image could
  not be read.
- **`run.json`**: `tool`, `version`, `startedAt`, `finishedAt`, `durationMs`, `options` (the
  run's `seeds`, `level`, `exclude`, `skip` with a profile's built-in rule in words, `scope`, `maxPages`,
  `maxFiles`, `maxBytes`, `browser`, `profile`, `profileAnySite`, `delayMs`,
  `concurrency`, `refresh`, `ignoreRobots`, `allowPrivate`, `timeoutMs`, `maxPageBytes`,
  `maxFileBytes`, `cache` (whether the disk cache was used; its folder is not recorded),
  `cacheMaxBytes`, `screenshots` (on with `--ocr`), `backoffMs`, `maxRetryAfterMs`, `attempts`
  and `userAgent` — the User-Agent that was sent: with
  `--http`, `trawl/<version> (+https://github.com/mjeightyfive/trawl)` or the `--user-agent`
  value; in Chrome, Chrome's own string with ` trawl/<version> (+https://github.com/mjeightyfive/trawl)`
  on the end, or Chrome's own alone with `--profile`),
  `counts` (`pages`, `failed`, `images`,
  `files`, `tableRows`, `skipped`), `capped` (`--max-pages` left pages out), `leafCapped`
  (`"--max-files"` or `"--max-bytes"` when that limit stopped saving, else `null`),
  `interrupted` (the run was stopped with Ctrl-C or by the system), `blockedHosts` (each `host`, `reason` and
  `url`), `skipped` (each `url` and `reason`), `failures` (each `url` and `error`), and
  `writeErrors` (each `file` and `error`), which appears only when writing an output file
  failed.

## How it behaves

- **Polite.** With `--http`, requests send `trawl/<version>
  (+https://github.com/mjeightyfive/trawl)`, where `<version>` is this package's version. In Chrome,
  that same token is added to the end of Chrome's own User-Agent, so a site log shows the browser
  and trawl. A run with `--profile` leaves Chrome's own User-Agent unchanged. `--user-agent`
  replaces either string. It honours robots.txt, `Crawl-delay` and `Retry-After` and keeps two
  requests per host in flight a second apart. When a page redirects, or a script moves it on, trawl
  checks the next address in the same way before it asks for it. A host that asks for a wait longer
  than two minutes, in `Retry-After` or `Crawl-delay`, is stopped for the run and listed in
  `run.json`.
- **Caches what it fetched whole.** Complete `200` HTTP responses are cached in
  `~/Library/Caches/trawl` (see [Environment](#environment) for other systems), so a second run
  asks the site only whether robots.txt has changed. Pages rendered in Chrome are fetched again
  on each run. A file downloaded with a profile's sign-in is never cached. When a download breaks
  off, trawl tries again and then lists it under `skipped`. It can see that only when the site
  says how long the file is, uncompressed. `--refresh` revalidates cached pages, and
  `--no-cache` neither reads nor writes the cache. The cache is kept under 5 GB, oldest
  responses first; set `TRAWL_CACHE_MAX_BYTES` (such as `10GB`) to change that.
- **Stops at a challenge.** A host that answers with a bot check (Cloudflare, Vercel,
  Imperva, DataDome and others) is stopped for the run and listed in `run.json`. trawl does not
  retry it or switch to the browser to get past it.
- **Stays off your network.** A crawl reaches public addresses, plus the kinds its start
  pages are on: a public site cannot send trawl to `localhost`, your router or a cloud
  metadata address, while a crawl of your own local or LAN site still works. A refused URL is
  listed in `run.json` with the reason `private address (loopback)`, `(private)` or
  `(link-local)`. `--allow-private` turns the check off. In Chrome, trawl also turns off the
  setting "Preload pages", in a saved profile too, because pages loaded ahead of time pass by the
  check. Some requests still get through, such as those of a shared worker, a WebSocket that a
  worker opens, and a redirect inside a frame from another site.
- **Renders in Chrome.** Every page renders in Chrome, unless `--http` is passed. With
  `--http`, a page is fetched over HTTP and only an empty app shell goes to Chrome, and its
  host is remembered so later `--http` runs go straight there. A page cannot start a download
  there. trawl closes a tab that a page opens, and refuses its requests as soon as it sees the
  tab. A page that is not read within two and a half minutes of loading is recorded as failed,
  and a Chrome that crashes is started again for the pages that are left.

## Free to run

trawl never calls a paid service. Everything runs on this machine: HTTP, your installed
Chrome, Apple Vision or tesseract. The one way paid access enters is yours: a signed-in profile
for a site you already subscribe to.

## With an AI agent

trawl saves an AI coding agent's tokens when the agent needs many pages from one site, or exact
text, tables and figures. The agent runs trawl once, then searches the output folder with `grep`
and `jq` and reads only the lines that match. For one question about one page, the agent's own
web fetch tool costs less. Tokens are the units a model's usage is counted in.

### What does an agent's own fetch tool do?

It reads one page and gives the agent a short answer, not the page. Claude Code's
[WebFetch](https://code.claude.com/docs/en/tools-reference) is one example. It reads the first
100,000 characters of the page, and a separate model call reads them against the agent's
question and returns only its answer. It keeps a page for 15 minutes. Its web search tool
returns titles and URLs, and the agent then fetches the pages it picks.

### When does trawl cost fewer tokens?

trawl costs fewer tokens when the agent searches its files instead of reading them in full. In
a crawl of the [Claude Code docs](https://code.claude.com/docs/en/overview) with
`--level 1 --scope path --exclude files,data,images,media`, trawl 0.1.0 saved 52 pages in
116 seconds:

| Output | Characters |
|---|---|
| Markdown for all 52 pages | 3,854,727 |
| The longest page apart from the changelog, `hooks.md` | 293,226 |
| `grep -rl PreToolUse pages`: the 12 pages that name the `PreToolUse` hook event | 334 |
| `jq -r '[.wordCount, .url] \| @tsv' pages.jsonl`: every page and its length | 2,625 |
| `grep -rn PreToolUse pages`: every matching line | 43,048 |

In trawl's Markdown, eight of the 52 pages are longer than 100,000 characters, so a fetch tool that stops there
sees part of each. A search that names files costs a few hundred characters, and a list of every
page a few thousand. An unfocused search over the whole crawl can still cost tens of thousands, and an
agent that reads every file in full spends more than a fetch would.

| Job | Better tool |
|---|---|
| Finding which pages exist | the agent's web search |
| One question about one page | the agent's web fetch |
| A docs section, a site, or many pages from one site | trawl |
| Tables, figures, data files and PDFs | trawl: tables become CSV, a PDF's text sits beside it |
| Pages behind your own sign-in | trawl with `--profile` |
| Text in charts and images | trawl with `--ocr` |
| Material you come back to in later sessions | trawl: the output folder stays on disk |

A good order is to find the site with the agent's search, crawl the part you need with trawl,
and answer questions with `grep` and `jq` over the output.

### When is trawl the best choice?

trawl is the best choice when one crawl replaces several fetches, or when a fetch would see
only part of the answer. That covers a question that spans several pages of one site, a page
longer than the 100,000 characters a fetch reads, an answer inside a table, chart, PDF or data
file, pages behind your sign-in, and material you will need again. For one question about one
short page, the agent's own fetch tool costs less.

An agent reaches for its own fetch tool unless the request names trawl. So name it in the
request, with the part of the site to crawl and how to read the output:

```text
Crawl https://example.com/docs/ with trawl --level 1 --scope path --exclude files,data,images,media,
with --out in your scratch folder. Answer from the output with grep -rl, then a focused grep,
and jq over pages.jsonl and run.json. Do not read every file in full.
```

### How does trawl compare with similar tools?

trawl does a crawl, the extraction and a record of the run in one local command. The tools
nearest to it each cover part of that or run as a service:

| Tool | What it is |
|---|---|
| [Firecrawl](https://github.com/firecrawl/firecrawl) | A hosted service that turns pages and whole sites into Markdown, with a free tier and paid plans. Its server is open source under AGPL-3.0, so you can host it yourself. |
| [Jina Reader](https://github.com/jina-ai/reader) | A hosted service: put `r.jina.ai/` in front of a URL to get that page as Markdown. Use is rate-limited, with more for an API key. |
| [Crawl4AI](https://github.com/unclecode/crawl4ai) | An open-source Python library under Apache-2.0, with a `crwl` command. It renders pages in a browser through Playwright and writes Markdown. |
| [trafilatura](https://github.com/adbar/trafilatura) | A Python library that extracts a page's main text. It finds pages through sitemaps and feeds. |
| [HTTrack](https://www.httrack.com/) | A site copier: it saves a site's HTML, images and other files to a folder. |
| [Scrapy](https://scrapy.org/) | A Python framework for crawlers, where you write a spider for each site. |

Choose trawl when you want these together:

- **Several outputs at once**: Markdown per page, one JSON line per page, tables merged into CSV
  with the source page on each row, PDF text, and images.
- **A record you can check**: `run.json` lists what was fetched, skipped or blocked, and why.
- **Polite defaults**: robots.txt, per-host delays, a stop at bot checks, and a guard that keeps
  a public crawl off your own network.
- **Your machine only**: nothing goes through a paid service.
- **Harder pages**: signed-in profiles bound to their site, text read from charts, and content
  in collapsed sections opened before the text is taken.

trawl does not search, and it does not answer questions. It writes files for you or an agent to
work through.

## Signed-in pages

```bash
trawl login https://example.com/account --profile work
trawl https://example.com/account/reports --profile work --level 1
```

`login` opens Chrome on a profile kept in `~/Library/Application Support/trawl/profiles` (see
[Environment](#environment) for other systems). Sign in, close the window, and the session stays
in that profile. `--profile <name>` names the profile; `login` uses `default` when it is left
out.

A profile is for the sites you signed in to with it. `login` records each site's origin in the
profile's `trawl.json` once its page has opened, and a crawl with `--profile` stops with exit 2,
naming the profile's sites,
when a start page is on any other origin. A linked page on another origin, which `--scope domain`
can reach, is left out and listed in `run.json`'s `skipped`. The same holds for a link that
redirects to another origin. A start page that ends on one is loaded there without your sign-in. An
image or file on another origin is downloaded in a second Chrome without your sign-in, so one that
needs it is missed. Run `login` again with the same `--profile` to add a site, or pass
`--profile-any-site` to use the profile anyway. A profile made before trawl recorded sites has none
yet, so sign in with it once more.

With a profile, trawl does not open links that could sign you out, delete something or unsubscribe
you, on top of your `--skip`. Those have log out, log off, sign out, sign off, delete or unsubscribe
in their path or query, in any spelling, such as `/logout`, `/Log_Off` and `/sign%20out`. A redirect
there is not followed either, also when the word comes after a `#`. A page such as
`/how-to-delete-a-file` is left out too, but a search such as `/search?q=delete` is not. Each one is
listed in `run.json`'s `skipped`. Other words do not count: trawl opens `/remove/5`. Pages rendered
in Chrome cannot install service workers.

## Pages you saved yourself

```bash
trawl extract ~/Downloads/saved-pages
trawl extract page.html --url https://example.com/report
```

Runs the same extraction on HTML saved from a browser ("Save Page As"), SingleFile or monolith,
and reads the original address from the file. `--url <url>` gives the address when a single
file does not record it, and then a file without an `.html` extension is read too. The output
goes to `-o, --out <dir>`, else `./trawl-out/extract-<time>`: pages, `pages.jsonl` and tables
as a crawl writes them, and a `run.json` that lists each file with its address, the counts and
the files that failed. One file that cannot be read does not stop the rest. When the run was
stopped, `interrupted` is `true` and `skipped` lists the files it left out.

## Text in images

```bash
trawl https://example.com/report --ocr
trawl ocr trawl-out/example.com-20261030-101500
```

Reads the text in downloaded images on this machine, free and offline: titles, axis labels,
printed values, captions. Each line comes with a confidence and its position in the image, so
a label can be matched to the bar or point beside it. It reads text, not a chart's axes or
series.

- **Apple Vision** is used on a Mac. Its helper compiles once from `src/ocr/vision-ocr.swift`
  with the Xcode command line tools, into `~/Library/Caches/trawl/bin`.
- **tesseract** is the fallback, or `--engine tesseract`; `--lang eng+fin` picks its languages
  (`eng` by default). It reads in sparse-text mode, which finds short labels scattered across
  an image, such as a chart's values. `--engine vision` uses Vision alone, and the default,
  `auto`, falls back to tesseract when Vision cannot run.
- `--limit <n>` reads at most that many images in one run; a later run reads the rest.
- Results are cached by image, so nothing is read twice. Text a thumbnail draws a few pixels
  high is beyond any OCR; trawl takes the largest file of the first set that the page offers for a
  screen 1280 pixels wide or wider. OCR cannot read AVIF, so a PNG, JPEG or WebP file for the same
  screens wins over it when it is nearly as wide, or when the page states no width for either.

## Environment

| Variable | What it sets | On macOS | Elsewhere |
|---|---|---|---|
| `TRAWL_CACHE_DIR` | the response cache, the remembered app-shell hosts, OCR results and the Vision helper | `~/Library/Caches/trawl` | `$XDG_CACHE_HOME/trawl`, else `~/.cache/trawl` |
| `TRAWL_CACHE_MAX_BYTES` | how large the response cache may grow, as a size such as `10GB` | `5GB` | `5GB` |
| `TRAWL_PROFILES_DIR` | where `login` keeps signed-in profiles | `~/Library/Application Support/trawl/profiles` | `$XDG_DATA_HOME/trawl/profiles`, else `~/.local/share/trawl/profiles` |
| `TRAWL_CHROME` | a browser binary to render with instead of your installed Chrome | installed Chrome | installed Chrome |

## Exit codes

| Code | When |
|---|---|
| `0` | the run finished, even if pages other than the start pages failed; `run.json` lists them |
| `1` | a start page failed or was skipped (by robots.txt or a challenge, say); `--ocr` failed after the crawl; `trawl extract` could not read one of its files; `run.json` could not be written; `trawl ocr` failed; `trawl login` could not open Chrome or the page |
| `2` | a usage error, found before any request: an unknown option or a bad value, a start page or `login` URL that is not http(s), an unreadable `TRAWL_CACHE_MAX_BYTES`, a bad `--profile` name or a start page outside the profile's sites, an output folder that already holds a run or anything a run writes, or that cannot be made, a crawl option before a command's name, `--url` that is not http(s) or is given for several files, `--ocr` or `trawl ocr` with no OCR engine installed (or not the one `--engine` names), a `trawl ocr` folder that does not exist, or a `trawl extract` path that does not exist or holds no HTML files |
| `130` | stopped with Ctrl-C, a closed terminal (SIGHUP) or a time limit (SIGTERM): requests in flight, or the file that `trawl extract` reads, finish and `run.json` is written; a second Ctrl-C quits at once |

A start page that failed, or a file that `trawl extract` could not read, makes the run exit 1 even
when it was then stopped with Ctrl-C.

## Development

Clone the repository to change trawl. Node 24 runs the TypeScript in `src/` directly, so a
checkout has nothing to build before you can run it.

```bash
git clone https://github.com/mjeightyfive/trawl.git && cd trawl
pnpm install
pnpm install:bin
```

`install:bin` writes `~/bin/trawl`, a two-line wrapper around `node src/cli.ts`. If `~/bin` is
not on your `PATH` yet, add it, for example with `export PATH="$HOME/bin:$PATH"` in `~/.zshrc`.

```bash
pnpm verify
pnpm test:watch
```

Tests run offline against a fixture site in `test/fixtures/site`. Some need tools: Chrome for
the browser tier, `pdftotext` (`brew install poppler`) for PDF text, and Apple Vision (the Xcode
command line tools) or `tesseract` for OCR. A test whose tool is missing is skipped; set
`TRAWL_REQUIRE=chrome,vision,tesseract,pdftotext` to make a missing tool fail instead, as CI
does. `pnpm verify:ci` is the same gate without rewriting files.

## Licence

trawl is released under the MIT licence. Copyright (c) 2026 Marcin.
