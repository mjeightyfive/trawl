import { createHash } from 'node:crypto'
import type { PageTask } from './frontier.ts'

/** Pictures of a page that are compared with those of another, at most. */
const MAX_COMPARED = 3

/** A page that was written, or one that may repeat it. */
export interface PageLook {
  task: PageTask
  finalUrl: string
  /** The addresses of its pictures. */
  pictures: string[]
}

export const hashOf = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

/** The pictures' addresses, without the page's own folder where they are in it. */
const besidePage = ({ finalUrl, pictures }: PageLook) => {
  const folder = new URL('.', finalUrl).href
  return pictures.map((src) => (src.startsWith(folder) ? src.slice(folder.length) : src)).join(' ')
}

/**
 * Whether two pages with the same text show the same pictures: by their bytes, or by their addresses
 * when `pictureHash` cannot give one. `noteSame` gets each new address with the one it repeats. This
 * waits for requests and for a page already marked as written, which compares nothing more, so no
 * two pages wait for each other.
 */
export async function samePictures(
  old: PageLook,
  page: PageLook,
  pictureHash: (src: string) => Promise<string | null>,
  noteSame: (src: string, as: string) => void,
): Promise<boolean> {
  if (old.pictures.length !== page.pictures.length) return false
  // The pictures of the older page are queued when its task ends.
  await old.task.run?.catch(() => {})
  const pairs = page.pictures.map((src, i) => [old.pictures[i] ?? src, src] as const)
  const compared = pairs.filter(([was, is]) => was !== is).slice(0, MAX_COMPARED)
  const equal: typeof compared = []
  for (const [was, is] of compared) {
    // The older one first: without it, the new one need not be asked for.
    const before = await pictureHash(was).catch(() => null)
    const now = before && (await pictureHash(is).catch(() => null))
    if (!now) {
      if (besidePage(old) !== besidePage(page)) return false
      break
    }
    if (now !== before) return false
    equal.push([was, is])
  }
  for (const [was, is] of equal) noteSame(is, was)
  return true
}
