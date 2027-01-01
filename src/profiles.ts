import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'

/** Inside a profile: the origins `trawl login` opened with it. */
const SITES_FILE = 'trawl.json'

/** Chrome's number for "No preloading". */
const PRELOAD_NEVER = 2

export function profilesDir(): string {
  if (process.env.TRAWL_PROFILES_DIR) return process.env.TRAWL_PROFILES_DIR
  return platform() === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'trawl', 'profiles')
    : join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'trawl', 'profiles')
}

export function profileDir(name: string): string {
  if (!/^[\w.-]+$/.test(name))
    throw new Error(`Profile names use letters, digits, dot, dash: ${name}`)
  return join(profilesDir(), name)
}

/** The origins `trawl login` signed in to with this profile; none when it recorded none. */
export async function profileSites(name: string): Promise<string[]> {
  const text = await readFile(join(profileDir(name), SITES_FILE), 'utf8').catch(() => null)
  if (text === null) return []
  try {
    const sites: unknown = JSON.parse(text).sites
    return Array.isArray(sites)
      ? sites.filter((site): site is string => typeof site === 'string')
      : []
  } catch {
    return []
  }
}

/** Adds the origin of `url` to the profile's sites. */
export async function recordSite(name: string, url: string): Promise<void> {
  const dir = profileDir(name)
  const origin = new URL(url).origin
  const sites = await profileSites(name)
  if (sites.includes(origin)) return
  await mkdir(dir, { recursive: true })
  const body = `${JSON.stringify({ sites: [...sites, origin] }, null, 2)}\n`
  await writeFile(join(dir, SITES_FILE), body)
}

/**
 * Turns off Chrome's own setting "Preload pages" in this user data directory. Chrome sends what a
 * page asks it to load ahead of time (speculation rules) without telling the tab, so no such
 * address could be checked, and a crawl has no use for it. No command-line switch does this.
 * Chrome opens the user that was used last, so it is off for each one the directory holds.
 */
export async function stopPreloading(userDataDir: string): Promise<void> {
  const names = await readdir(userDataDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const users = names.filter((name) => existsSync(join(userDataDir, name, 'Preferences')))
  for (const user of new Set(['Default', ...users]))
    await stopUserPreloading(join(userDataDir, user))
}

async function stopUserPreloading(dir: string): Promise<void> {
  const path = join(dir, 'Preferences')
  const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '{}'
    throw error
  })
  let saved: { net?: Record<string, unknown> }
  try {
    saved = JSON.parse(text)
    if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) {
      throw new Error('not an object')
    }
  } catch {
    // As Chrome does with a damaged file: put it aside under this name, and start a new one.
    await rename(path, `${path}.bad`)
    saved = {}
  }
  if (saved.net?.network_prediction_options === PRELOAD_NEVER) return
  await mkdir(dir, { recursive: true })
  const net = { ...saved.net, network_prediction_options: PRELOAD_NEVER }
  // Written beside it first: a run that ends here must not leave half of a profile's settings.
  // Its name is this run's own, since another run may start on the profile at the same moment.
  const draft = `${path}.${randomUUID()}.trawl`
  await writeFile(draft, JSON.stringify({ ...saved, net }), { mode: 0o600 })
  await rename(draft, path)
}

/** Why the profile may not render these start pages, or null when each is on one of its sites. */
export async function profileRefusal(name: string, seeds: string[]): Promise<string | null> {
  const sites = await profileSites(name)
  const outside = [...new Set(seeds.map((seed) => new URL(seed).origin))].filter(
    (origin) => !sites.includes(origin),
  )
  if (outside.length === 0) return null
  const known = sites.length > 0 ? sites.join(', ') : 'no sites yet'
  return `Profile "${name}" is signed in to ${known}, not ${outside.join(', ')}. Add a site with trawl login <url> --profile ${name}, or pass --profile-any-site.`
}
