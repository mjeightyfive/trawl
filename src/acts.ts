/** What `run.json` gives as the reason for an address this rule leaves out. */
export const COULD_ACT = 'could sign out, delete or unsubscribe (--profile)'

/** The rule below in words, for `options.skip` in `run.json`: no glob can say it. */
export const PROFILE_SKIP: readonly string[] = [
  '--profile: addresses with log out, log off, sign out, sign off, delete or unsubscribe in any spelling, except as plain words in a search: the value of q, query, search, keyword, keywords or term where the path has the word search, find or results',
]

/** Query names whose value is what somebody searches for. */
const SEARCHES = new Set(['q', 'query', 'search', 'keyword', 'keywords', 'term'])

/** A path that says search, as a word of its own: `/research/` does not. */
const SEARCH_PATH = /(?<![a-z])(?:search|find|results)(?![a-z])/i

/** Words, and no character that an address or a further query would need. `%C3%A9` is an `é`. */
const PLAIN_WORDS = /^(?:[\w '"(),!+-]|%[89a-f][0-9a-f])*$/i

/** Sites code an address inside an address, seldom more than twice. */
const MAX_ROUNDS = 8

/** Each ASCII code as its character, and the spaces and dashes beyond ASCII as a space. */
const decodeOnce = (text: string) =>
  text
    .replace(/%[0-7][0-9a-f]/gi, (code) => String.fromCharCode(Number.parseInt(code.slice(1), 16)))
    .replace(/%c2%a[0d]|%e2%80%[89][0-9a-f]/gi, ' ')

/**
 * What a server may read in `text`: its codes read once, twice and so on until nothing changes.
 * Null when that takes too many rounds to say.
 */
function readings(text: string): string[] | null {
  const found = [decodeOnce(text)]
  for (let last = found[0] ?? ''; found.length <= MAX_ROUNDS; ) {
    const next = decodeOnce(last)
    if (next === last) return found
    found.push(next)
    last = next
  }
  return null
}

const isLetter = (character: string) => /[a-z]/i.test(character)
const isSmall = (character: string) => /[a-z]/.test(character)
const isCapital = (character: string) => /[A-Z]/.test(character)

/**
 * Whether a text holds one of the words. `/blog-outline` and `/build-log-output` hold the letters of
 * two of them, so `log` and `sign` have to start a word and `out` and `off` to end one, as in
 * `/user-log-out` and `userLogOutNow`. At the start of a part of the path, or of a name or a value
 * in the query, they need not end one: `/logoffnow` counts, and so does `/log-output`. Joined,
 * `logout` and `signout` count anywhere, and `logoff` and `signoff` also where they only end a word,
 * as in `/userlogoff` but not in `/catalogoffers`.
 */
function holdsWord(text: string): boolean {
  if (/logout|signout|delete|unsubscribe/i.test(text)) return true
  for (const match of text.matchAll(/(?:log|sign)([\s+\-_.]*)(?:out|off)/gi)) {
    const [word, between] = match
    const end = match.index + word.length
    const before = text.charAt(match.index - 1)
    const after = text.charAt(end)
    // The last letter of a code such as `%C3%AB` is no letter of a word.
    const afterCode = /%[89a-f][0-9a-f]$/i.test(
      text.slice(Math.max(0, match.index - 3), match.index),
    )
    if (/^[/?&=]?$/.test(before) && /^[-_]?$/.test(between ?? '')) return true
    const starts = !isLetter(before) || afterCode || (isSmall(before) && isCapital(word.charAt(0)))
    if (starts && !isSmall(after)) return true
    const ends = !isLetter(after) || (isSmall(word.slice(-1)) && isCapital(after))
    if (between === '' && ends) return true
  }
  return false
}

const holds = (text: string) => readings(text)?.some(holdsWord) ?? true

/**
 * Whether one part of a query is a search for plain words, which acts on nothing. The path has to
 * say so too: in older Drupal sites `q` names the page, and `/?q=logout` signs out.
 */
function isSearch(path: string, part: string): boolean {
  const equals = part.indexOf('=')
  if (equals === -1 || !SEARCHES.has(part.slice(0, equals).toLowerCase())) return false
  if (!SEARCH_PATH.test(path)) return false
  return readings(part.slice(equals + 1))?.every((text) => PLAIN_WORDS.test(text)) ?? false
}

/**
 * Whether opening an address could sign the author out, delete something or end a subscription.
 * A run with a signed-in profile opens no such link. Where an address could be either, it counts:
 * a page left out costs a line in `run.json`, and one opened by mistake cannot be undone. The
 * fragment counts too, because a script may read from it what to do.
 */
export function couldAct(url: string): boolean {
  const { pathname, search, hash } = new URL(url)
  const parts = search.slice(1).split('&')
  const counted = parts.filter((part) => !isSearch(pathname, part))
  return holds(pathname) || counted.some(holds) || holds(hash)
}
