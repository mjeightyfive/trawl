import { describe, expect, it } from 'vitest'
import { couldAct } from '../src/acts.ts'
import { timesLonger } from './helpers.ts'

const at = (address: string) => couldAct(`https://a.test${address}`)

/** A repeatable source of choices: the same seed gives the same addresses on every run. */
function choices(seed: number) {
  let state = seed
  const below = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * limit)
  }
  const pick = <T>(list: readonly T[]): T => list[below(list.length)] as T
  return { below, pick }
}

const WORDS = ['log out', 'log off', 'sign out', 'sign off', 'delete', 'unsubscribe']
const BETWEEN = [' ', '+', '-', '_', '.']

/** One of the words with any case, any separators between its halves, and any letter as a code. */
function spelling({ below, pick }: ReturnType<typeof choices>): string {
  const code = (character: string) => {
    let written = `%${character.charCodeAt(0).toString(16)}`
    if (below(2)) written = written.toUpperCase()
    for (let again = below(3); again > 0; again--) written = written.replace('%', '%25')
    return written
  }
  const maybeCoded = (character: string) =>
    character === ' ' || below(4) === 0 ? code(character) : character
  return [...pick(WORDS)]
    .map((character) => {
      if (character !== ' ') return maybeCoded(below(2) ? character.toUpperCase() : character)
      return Array.from({ length: below(4) }, () => maybeCoded(pick(BETWEEN))).join('')
    })
    .join('')
}

/** The patterns that a run with a profile had before this rule, read as they were then. */
const before = (address: string) => {
  const { pathname, search } = new URL(`https://a.test${address}`)
  const text = (pathname + search).replace(/%(?:2[1-9a-f]|[3-6][0-9a-f]|7[0-9a-e])/gi, (code) =>
    String.fromCharCode(Number.parseInt(code.slice(1), 16)),
  )
  return /logout|signout|[/?&=](?:(?:log|sign)(?:off|[-_]out|[-_]off)|delete|unsubscribe)/i.test(
    text,
  )
}

describe('the links a run with a profile does not open', () => {
  it('have one of the words in the path or the query, in any spelling', () => {
    const random = choices(1)
    const opened: string[] = []
    const places = ['/@', '/a/@/b', '/my-@', '/x?@', '/x?a=1&@=2', '/x?do=@', '/x?a=1&to=%2Fa%2F@']
    for (let i = 0; i < 20_000; i++) {
      const address = random.pick(places).replace('@', spelling(random))
      if (!at(address)) opened.push(address)
    }
    expect(opened).toEqual([])
  })

  it('are all that the patterns before this rule left out, but for a search', () => {
    const random = choices(2)
    const pieces = [
      ...['log', 'sign', 'out', 'off', 'Log', 'OUT', 'delete', 'unsubscribe', 'logout', 'a', 'x1'],
      ...['/', '?', '&', '=', '-', '_', '.', '+', '%20', '%2F', '%2D', '%26', '%3d', '%6C', '%25'],
    ]
    const opened: string[] = []
    let left = 0
    for (let i = 0; i < 50_000; i++) {
      const address = `/${Array.from({ length: 1 + random.below(7) }, () => random.pick(pieces)).join('')}`
      if (!before(address)) continue
      left++
      if (!at(address)) opened.push(address)
    }
    expect(opened).toEqual([])
    expect(left).toBeGreaterThan(5_000)
  })

  it.each([
    '/userLogOff',
    '/userlogoff',
    '/userLog-Off',
    '/userLogOffNow',
    '/userlogOffNow',
    '/bulkDelete',
    '/log%C2%A0out',
    '/log%E2%80%91out',
    '/%25%36%43ogout',
    '/x?a=%25delete',
    '/x?a=%2525252525252525252525252520',
    '/app#/logout',
    '/app#!user/log%20out',
    '/my-log-out',
    '/userLogOutNow',
    '/log%20out',
    '/log.out',
    '/a/log+out/b',
    '/how-to-sign-out',
    '/my-LOG-OUTNow',
    '/my-log-off%C3%A9',
    '/adminsignoff',
    '/inSignOff',
    '/insignOff',
    '/%C2%ABlog-out%C2%BB',
    // These the patterns before this rule left out, whatever came after the word.
    '/log-output',
    '/logoffice',
    '/sign_official',
    '/x?a=sign-offers',
    '/x?a=1&log-output',
    '/x?a=%2Flog-output',
    '/blogouts',
  ])('%s is one', (address) => {
    expect(at(address)).toBe(true)
  })

  it.each([
    '/blog-outline',
    '/blog-out',
    '/blog/output',
    '/design-office',
    '/design%20office',
    '/catalog-offers',
    '/catalogoffers',
    '/dialog-out-of-reach',
    '/Catalog.Offers',
    '/log/output',
    '/sign-up?next=/home',
    '/login',
    '/posts?a=log&b=out',
    '/100%25-off',
    '/app#outline',
    '/app#log-output',
    '/build-log-output',
    '/error-log-output',
    '/BuildLogOfficial',
    '/posts?tag=log+output',
    '/captains-log-outtakes',
    '/neon-sign-offers',
    '/road-sign-official',
    '/water-sign-outline',
    '/posts?title=sign+offers',
    '/my-logoffice',
  ])('%s is not one', (address) => {
    expect(at(address)).toBe(false)
  })
})

describe('a search for one of the words', () => {
  it.each([
    '/search?q=delete',
    '/search?q=How+to+log%20out',
    '/search?page=2&Query=sign-off',
    '/find?search=%22log+out%22',
    '/find?keyword=unsubscribe',
    '/find?keywords=caf%C3%A9+delete',
    '/find?term=delete&term=logout',
    '/search?q=logout',
    '/site/Search/?q=Log%20Off',
    '/find.php?q=sign-out',
    '/results?q=signoff',
    '/index.php?q=search',
  ])('is opened: %s', (address) => {
    expect(at(address)).toBe(false)
  })

  it.each([
    '/search?q=x&action=delete',
    '/delete?q=x',
    '/delete?q=delete',
    '/account?do=logout&q=x',
    '/account?do=logout&q=logout',
    '/go?q=/logout',
    '/go?q=%2Flogout',
    '/go?q=%252Flogout',
    '/go?q=logout.php',
    '/go?q=https:logout',
    '/x?q=a%26action%3Ddelete',
    '/x?q=a%2526action%253Ddelete',
    '/x?q=a;action=delete',
    '/x?q=action=delete',
    '/x?q[]=delete',
    '/x?delete',
    '/x?q&delete=1',
    '/x?sq=delete',
    '/search?q=x#delete',
    // Older Drupal sites sign out here.
    '/?q=logout',
    '/index.php?q=logout',
    '/?q=user/logout',
    '/site/?q=logout',
    '/site/index.php?q=LogOut',
    '/?q=+log%2520out+',
    '/shop?term=sign_off',
    '/research/?q=logout',
    '/findings?q=logout',
    '/?q=user-logout',
    '/?term=delete_user',
    '/?q=delete',
    '/shop?q=logout&from=search',
  ])('is not what this is: %s', (address) => {
    expect(at(address)).toBe(true)
  })
})

it('reads a very long address as fast as many short ones', () => {
  const pieces = [
    'a',
    'log-',
    'log',
    '%25',
    '25',
    '%2520',
    '-',
    'alogoffx',
    'aLOG-',
    'q=a&',
    '%C3%A9',
  ]
  for (const piece of pieces) {
    // The same number of characters in all, so the two take about as long, and 50 times as long when
    // the time grows with the square of the length.
    const read = (length: number, times: number) => {
      const text = piece.repeat(Math.ceil(length / piece.length))
      return () => {
        for (let i = 0; i < times; i++)
          for (const start of ['/log', '/x?q=%', '/x#']) at(start + text)
      }
    }
    expect(timesLonger(read(100_000, 1), read(2_000, 50)), piece).toBeLessThan(10)
  }
})
