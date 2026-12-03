import { execFileSync } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..')
const CLI = join(ROOT, 'src', 'cli.ts')

/** The README text from `## <heading>` up to the next `## ` heading. */
async function section(heading: string): Promise<string> {
  const readme = await readFile(join(ROOT, 'README.md'), 'utf8')
  const start = readme.indexOf(`\n## ${heading}\n`)
  if (start === -1) throw new Error(`README has no "## ${heading}" section`)
  const end = readme.indexOf('\n## ', start + 1)
  return readme.slice(start, end === -1 ? undefined : end)
}

/** The long options a command's `--help` lists, leaving out --help and --version. */
function longOptions(command: string[]): string[] {
  const help = execFileSync(process.execPath, [CLI, ...command, '--help'], { encoding: 'utf8' })
  const commands = help.indexOf('Commands:')
  const options = help.slice(help.indexOf('Options:'), commands === -1 ? undefined : commands)
  const flags = [...options.matchAll(/^ {2}(?:-\w, )?(--[a-z][a-z-]*)/gm)].map((m) => m[1] ?? '')
  return flags.filter((flag) => flag !== '--help' && flag !== '--version')
}

/** Mentions `flag` as itself, not as the start of a longer flag such as --profile-any-site. */
const mentions = (text: string, flag: string) => new RegExp(`${flag}(?![a-z-])`).test(text)

/**
 * `trawl extract -o` is parsed as the crawl's own -o, so extract ignores it. README does not
 * offer it until that is fixed.
 */
const NOT_DOCUMENTED = new Set(['extract --out'])

describe('README', () => {
  it.each([
    { name: 'trawl', command: [], heading: 'Crawl', known: '--timeout' },
    { name: 'trawl login', command: ['login'], heading: 'Signed-in pages', known: '--profile' },
    {
      name: 'trawl extract',
      command: ['extract'],
      heading: 'Pages you saved yourself',
      known: '--url',
    },
    { name: 'trawl ocr', command: ['ocr'], heading: 'Text in images', known: '--limit' },
  ])('documents every option of $name in "$heading"', async ({ command, heading, known }) => {
    const flags = longOptions(command)
    expect(flags).toContain(known)
    const text = await section(heading)
    const missing = flags.filter(
      (flag) => !NOT_DOCUMENTED.has([...command, flag].join(' ')) && !mentions(text, flag),
    )
    expect(missing).toEqual([])
  })

  it('documents every TRAWL_ environment variable the code reads in "Environment"', async () => {
    const names = new Set<string>()
    for (const entry of await readdir(join(ROOT, 'src'), { recursive: true })) {
      if (!entry.endsWith('.ts')) continue
      const source = await readFile(join(ROOT, 'src', entry), 'utf8')
      for (const match of source.matchAll(/process\.env\.(TRAWL_[A-Z_]+)/g))
        names.add(match[1] ?? '')
    }
    expect([...names]).toContain('TRAWL_CACHE_DIR')
    const text = await section('Environment')
    expect([...names].filter((name) => !text.includes(`\`${name}\``))).toEqual([])
  })

  it('lists every exit code the CLI sets in "Exit codes"', async () => {
    const source = await readFile(CLI, 'utf8')
    const codes = new Set<string>()
    for (const match of source.matchAll(/process\.exit\((\d+)\)/g)) codes.add(match[1] ?? '')
    for (const match of source.matchAll(/process\.exitCode = ([^\n]+)/g)) {
      for (const code of (match[1] ?? '').matchAll(/\b\d+\b/g)) codes.add(code[0])
    }
    expect([...codes]).toContain('130')
    const text = await section('Exit codes')
    expect([...codes].filter((code) => !text.includes(`| \`${code}\` |`))).toEqual([])
  })
})
