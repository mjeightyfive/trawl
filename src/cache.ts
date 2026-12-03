import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'

export interface CachedResponse {
  url: string
  finalUrl: string
  status: number
  headers: Record<string, string>
  storedAt: string
  body: Buffer
}

export function defaultCacheDir(): string {
  if (process.env.TRAWL_CACHE_DIR) return process.env.TRAWL_CACHE_DIR
  return platform() === 'darwin'
    ? join(homedir(), 'Library', 'Caches', 'trawl')
    : join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'trawl')
}

/** Responses on disk, keyed by namespace and URL, so a re-run requests nothing it already has. */
export class DiskCache {
  readonly dir: string

  constructor(dir: string) {
    this.dir = dir
  }

  private paths(namespace: string, url: string) {
    const key = createHash('sha256').update(`${namespace}\n${url}`).digest('hex')
    const base = join(this.dir, namespace, key.slice(0, 2), key)
    return {
      dir: join(this.dir, namespace, key.slice(0, 2)),
      meta: `${base}.json`,
      body: `${base}.body`,
    }
  }

  async get(namespace: string, url: string): Promise<CachedResponse | null> {
    const paths = this.paths(namespace, url)
    try {
      const meta = JSON.parse(await readFile(paths.meta, 'utf8')) as Omit<CachedResponse, 'body'>
      return { ...meta, body: await readFile(paths.body) }
    } catch {
      return null
    }
  }

  async put(namespace: string, entry: CachedResponse): Promise<void> {
    const paths = this.paths(namespace, entry.url)
    const { body, ...meta } = entry
    await mkdir(paths.dir, { recursive: true })
    await writeFile(paths.body, body)
    await writeFile(paths.meta, JSON.stringify(meta))
  }

  /**
   * Deletes the oldest responses, by `storedAt`, until the rest take at most `maxBytes`. Only
   * entries this class wrote count: other files in the directory, such as `hosts.json`, OCR
   * results and the Vision helper, are neither counted nor removed.
   */
  async prune(maxBytes: number): Promise<{ removed: number; bytes: number }> {
    const size = async (path: string) => (await stat(path).catch(() => null))?.size ?? 0
    const entries: { meta: string; body: string; bytes: number; storedAt: string }[] = []
    for (const namespace of await readdir(this.dir, { withFileTypes: true }).catch(() => [])) {
      if (!namespace.isDirectory()) continue
      const base = join(this.dir, namespace.name)
      for (const shard of await readdir(base).catch(() => [])) {
        if (!/^[0-9a-f]{2}$/.test(shard)) continue
        for (const name of await readdir(join(base, shard)).catch(() => [])) {
          if (!/^[0-9a-f]{64}\.json$/.test(name)) continue
          const meta = join(base, shard, name)
          const body = meta.replace(/\.json$/, '.body')
          entries.push({ meta, body, bytes: (await size(meta)) + (await size(body)), storedAt: '' })
        }
      }
    }
    let bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0)
    if (bytes <= maxBytes) return { removed: 0, bytes }

    // An entry whose metadata cannot be read sorts first, and goes first.
    for (const entry of entries) {
      try {
        const meta = JSON.parse(await readFile(entry.meta, 'utf8')) as { storedAt?: unknown }
        if (typeof meta.storedAt === 'string') entry.storedAt = meta.storedAt
      } catch {}
    }
    const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
    entries.sort((a, b) => order(a.storedAt, b.storedAt) || order(a.meta, b.meta))
    let removed = 0
    for (const entry of entries) {
      if (bytes <= maxBytes) break
      await rm(entry.meta, { force: true })
      await rm(entry.body, { force: true })
      bytes -= entry.bytes
      removed++
    }
    return { removed, bytes }
  }
}
