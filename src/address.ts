import { ADDRCONFIG } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { Agent, buildConnector } from 'undici'

/** Where an address leads: the internet, this machine, the local network, or this link only. */
export type AddressClass = 'public' | 'private' | 'loopback' | 'link-local'

export interface ResolvedAddress {
  address: string
  family: number
}

/** Every address a host name resolves to. Tests replace it; trawl uses the system resolver. */
export type Resolve = (hostname: string) => Promise<ResolvedAddress[]>

// The same hints Node's own connections pass, so trawl resolves a name as they would.
const systemResolve: Resolve = (hostname) => lookup(hostname, { all: true, hints: ADDRCONFIG })

function blockList(ranges: [string, number][]): BlockList {
  const list = new BlockList()
  for (const [network, prefix] of ranges) {
    list.addSubnet(network, prefix, isIP(network) === 6 ? 'ipv6' : 'ipv4')
  }
  return list
}

// An IPv4-mapped IPv6 address (::ffff:a.b.c.d) matches the IPv4 ranges too.
const CLASSES: [Exclude<AddressClass, 'public'>, BlockList][] = [
  // 0.0.0.0/8 and :: reach this machine when connected to.
  [
    'loopback',
    blockList([
      ['127.0.0.0', 8],
      ['0.0.0.0', 8],
      ['::1', 128],
      ['::', 128],
    ]),
  ],
  // RFC 1918, shared address space (RFC 6598, carrier NAT and tailnets), unique local IPv6.
  [
    'private',
    blockList([
      ['10.0.0.0', 8],
      ['172.16.0.0', 12],
      ['192.168.0.0', 16],
      ['100.64.0.0', 10],
      ['fc00::', 7],
    ]),
  ],
  // Cloud metadata services answer on 169.254.169.254.
  [
    'link-local',
    blockList([
      ['169.254.0.0', 16],
      ['fe80::', 10],
    ]),
  ],
]

/** The class of an IP address. Anything outside the ranges above is public. */
export function addressClass(ip: string): AddressClass {
  // A link-local IPv6 address can carry a zone, as in fe80::1%en0.
  const address = ip.replace(/%.*$/, '')
  const type = isIP(address) === 6 ? 'ipv6' : 'ipv4'
  for (const [name, list] of CLASSES) {
    if (list.check(address, type)) return name
  }
  return 'public'
}

/** A connection trawl did not make, because the run does not reach that class of address. */
export class RefusedAddressError extends Error {
  readonly code = 'ERR_TRAWL_REFUSED_ADDRESS'

  constructor(refused: AddressClass) {
    super(`private address (${refused})`)
  }
}

/** The `skipped` reason for an error from a refused connection, or null for any other error. */
export function refusedReason(error: unknown): string | null {
  if (error instanceof RefusedAddressError) return error.message
  const cause = (error as { cause?: unknown } | null | undefined)?.cause
  return cause instanceof RefusedAddressError ? cause.message : null
}

/** A URL's host as DNS and `isIP` read it: an IPv6 literal without its brackets. */
function hostnameOf(url: string): string {
  return new URL(url).hostname.replace(/^\[(.*)\]$/, '$1')
}

function addressesOf(hostname: string, resolve: Resolve): Promise<ResolvedAddress[]> {
  const family = isIP(hostname)
  return family ? Promise.resolve([{ address: hostname, family }]) : resolve(hostname)
}

/**
 * Keeps a run to public addresses plus the classes its seeds resolve to, so a crawl of a
 * public site cannot reach this machine, the local network or a cloud metadata service, while
 * a crawl of your own local or LAN site still can. The check runs as each connection is made,
 * on the addresses it would use, so a name that resolves elsewhere later (DNS rebinding) gets
 * no further.
 */
export class AddressGuard {
  readonly allowed: ReadonlySet<AddressClass>
  /** Pass as fetch's `dispatcher`: it connects only to allowed addresses. */
  readonly dispatcher: Agent
  private resolve: Resolve

  constructor(classes: Iterable<AddressClass>, resolve: Resolve = systemResolve) {
    this.allowed = new Set<AddressClass>(['public', ...classes])
    this.resolve = resolve
    const connect = buildConnector({ lookup: this.lookup })
    this.dispatcher = new Agent({
      connect: (options: buildConnector.Options, callback: buildConnector.Callback) => {
        // net.connect does not look up an IP literal, so a literal is checked here.
        const family = isIP(options.hostname)
        const refused = family ? this.refused([{ address: options.hostname, family }]) : null
        if (refused) callback(refused, null)
        else connect(options, callback)
      },
    })
  }

  /**
   * The guard for a run of these seeds: public, plus every class their hosts resolve to. A
   * seed that does not resolve adds nothing; its own request reports why.
   */
  static async forSeeds(seeds: string[], resolve: Resolve = systemResolve): Promise<AddressGuard> {
    const found = await Promise.all(
      seeds.map((seed) => addressesOf(hostnameOf(seed), resolve).catch(() => [])),
    )
    return new AddressGuard(
      found.flat().map((entry) => addressClass(entry.address)),
      resolve,
    )
  }

  /**
   * Why a URL's host must not be reached, or null when one of its addresses may be. A host
   * that does not resolve is not refused here: the request itself fails and says why.
   */
  async refusal(url: string): Promise<string | null> {
    const found = await addressesOf(hostnameOf(url), this.resolve).catch(() => [])
    return this.refused(found)?.message ?? null
  }

  /** Closes the connections the dispatcher keeps open. */
  close(): Promise<void> {
    return this.dispatcher.close()
  }

  /** The error when none of these addresses is allowed, else null. */
  private refused(found: ResolvedAddress[]): RefusedAddressError | null {
    const [first] = found
    if (!first || found.some((entry) => this.allowed.has(addressClass(entry.address)))) return null
    return new RefusedAddressError(addressClass(first.address))
  }

  /** What net.connect resolves a host name with: refused addresses are dropped. */
  private lookup: LookupFunction = (hostname, options, callback) => {
    this.resolve(hostname).then(
      (found) => {
        const kept = found.filter((entry) => this.allowed.has(addressClass(entry.address)))
        const [first] = kept
        if (!first) callback(this.refused(found), '', 0)
        else if (options.all) callback(null, kept)
        else callback(null, first.address, first.family)
      },
      (error: NodeJS.ErrnoException) => callback(error, '', 0),
    )
  }
}
