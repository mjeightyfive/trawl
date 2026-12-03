import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { startFixture } from '../test/server.ts'

const exec = promisify(execFile)
const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const REQUIRED = [
  'dist/cli.js',
  'dist/ocr.js',
  'dist/fetch-browser.js',
  'dist/ocr/vision-ocr.swift',
  'dist/extract/defuddle-worker.js',
]

async function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  try {
    const { stdout } = await exec(command, args, {
      cwd: options.cwd,
      env: options.env,
      encoding: 'utf8',
    })
    return stdout
  } catch (error) {
    const failed = error as { message?: string; stderr?: string; stdout?: string }
    throw new Error([failed.message, failed.stdout, failed.stderr].filter(Boolean).join('\n'), {
      cause: error,
    })
  }
}

const dir = await mkdtemp(join(tmpdir(), 'trawl-pack-'))
try {
  const packed = await run('pnpm', ['pack', '--pack-destination', dir], { cwd: root })
  const tarballName = packed
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.endsWith('.tgz'))
  if (!tarballName) throw new Error(`pnpm pack did not name a tarball:\n${packed}`)
  const tarball = tarballName.startsWith('/') ? tarballName : join(dir, tarballName)

  const installDir = join(dir, 'app')
  await mkdir(installDir)
  await run('npm', ['install', tarball], { cwd: installDir })

  const pkg = join(installDir, 'node_modules', '@mjefi', 'trawl')
  const missing: string[] = []
  for (const file of REQUIRED) {
    const path = join(pkg, file)
    const present = await access(path).then(
      () => true,
      () => false,
    )
    if (!present) missing.push(file)
  }
  if (missing.length > 0) {
    throw new Error(`installed package is missing ${missing.join(', ')}`)
  }

  const imports = ['dist/ocr.js', 'dist/fetch-browser.js']
    .map((file) => `await import(${JSON.stringify(pathToFileURL(join(pkg, file)).href)})`)
    .join('\n')
  await run(process.execPath, ['--input-type=module', '-e', imports])

  const fixture = await startFixture()
  try {
    const out = join(dir, 'out')
    await run(
      join(installDir, 'node_modules', '.bin', 'trawl'),
      [
        `${fixture.url}/chain/0.html`,
        '--http',
        '--level',
        '0',
        '--allow-private',
        '--no-cache',
        '--delay',
        '0',
        '--out',
        out,
      ],
      { cwd: installDir, env: { ...process.env, TRAWL_CACHE_DIR: join(dir, 'cache') } },
    )
    const lines = (await readFile(join(out, 'pages.jsonl'), 'utf8'))
      .split('\n')
      .filter((line) => line.trim() !== '')
    if (lines.length !== 1) {
      throw new Error(`pages.jsonl has ${lines.length} lines, expected 1`)
    }
    const page = JSON.parse(lines[0] ?? '') as { error: string | null; wordCount: number }
    if (page.error) throw new Error(`page failed: ${page.error}`)
    if (page.wordCount < 1) throw new Error('page has no words, so extraction did not run')
  } finally {
    await fixture.close()
  }
  process.stdout.write('packed install wrote 1 page\n')
} finally {
  await rm(dir, { recursive: true, force: true })
}
