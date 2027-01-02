import { isAscii } from 'node:buffer'

/** The character set a Content-Type names. */
export const headerCharset = (contentType: string): string | undefined =>
  /charset=["']?([\w-]+)/i.exec(contentType)?.[1]

/** The character set a `<meta>` in this HTML names. */
export const metaCharset = (html: string): string | undefined =>
  /<meta[^>]+charset=["']?([\w-]+)/i.exec(html)?.[1] ??
  /<meta[^>]+content=["'][^"']*charset=([\w-]+)/i.exec(html)?.[1]

/** Browsers look for a `<meta>` in this many bytes, and further while the head goes on. */
const META_BYTES = 1024

function namesCharset(body: Buffer): boolean {
  const text = body.toString('latin1')
  const end = text.search(/<\/head|<body[\s>]/i)
  const head = end === -1 ? text : text.slice(0, Math.max(end, META_BYTES))
  // Tag by tag, so that a long page of unclosed tags takes no longer than another.
  return (head.match(/<meta[^<>]*>?/gi) ?? []).some((tag) => metaCharset(tag) !== undefined)
}

/**
 * Whether the bytes of a page are UTF-8 and do not say so, by a byte order mark or a `<meta>`.
 * Plain ASCII does not count, because it reads the same in every set a browser may choose. A
 * character cut in two at the very end is no sign of another set.
 */
export function isUnnamedUtf8(body: Buffer): boolean {
  if (isAscii(body)) return false
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(body, { stream: true })
  } catch {
    return false
  }
  return !namesCharset(body)
}

/** What windows-1252 makes of the bytes 0x80 to 0x9F. From 0xA0 on, byte and character agree. */
const WESTERN_80_9F = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ'

const BYTES = new Map<string, number>([
  ...[...WESTERN_80_9F].map((character, i): [string, number] => [character, 0x80 + i]),
  // Chrome writes a no-break space this way in the HTML it gives.
  ['&nbsp;', 0xa0],
])

const LATER = `(?:[${WESTERN_80_9F}\\u00a0-\\u00bf]|&nbsp;)`
/** The characters that windows-1252 makes of one UTF-8 character beyond ASCII. */
const MISREAD = new RegExp(
  `[\\u00c2-\\u00df]${LATER}|[\\u00e0-\\u00ef]${LATER}{2}|[\\u00f0-\\u00f4]${LATER}{3}`,
  'g',
)

/** The characters beyond ASCII that the bytes of a UTF-8 page hold. */
export const charactersOf = (body: Buffer): Set<string> =>
  new Set(body.toString('utf8').match(/[^\0-\x7f]/gu))

/**
 * Puts right the text of a UTF-8 page that was read as windows-1252. It works character by
 * character, because such a page also holds right ones, from `&eacute;` or from its scripts. Two
 * right ones can look like a misread one: `É` and a no-break space are the bytes of `ɠ`. So only
 * the characters that the page's own bytes hold, `held`, are brought back. The cost: text from a
 * separate script file that names no set stays wrong where the page does not hold its characters.
 */
export function rereadAsUtf8(text: string, held: ReadonlySet<string>): string {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const known = new Map<string, string>()
  return text.replace(MISREAD, (misread) => {
    let right = known.get(misread)
    if (right === undefined) {
      const characters = misread.match(/&nbsp;|./gs) ?? []
      const bytes = characters.map((one) => BYTES.get(one) ?? one.charCodeAt(0))
      try {
        right = decoder.decode(Uint8Array.from(bytes))
      } catch {
        right = misread
      }
      if (!held.has(right)) right = misread
      known.set(misread, right)
    }
    return right
  })
}
