import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

// A two-line wrapper, so `trawl` runs this checkout's source with no build step, the way
// exy's binary sits beside it in ~/bin.
const cli = resolve(import.meta.dirname, '..', 'src', 'cli.ts')
const bin = join(homedir(), 'bin')
const target = join(bin, 'trawl')
await mkdir(bin, { recursive: true })
await writeFile(target, `#!/bin/sh\nexec node "${cli}" "$@"\n`)
await chmod(target, 0o755)
process.stdout.write(`Wrote ${target}\n`)
