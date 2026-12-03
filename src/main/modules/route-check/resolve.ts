import { promises as dns } from 'dns'
import type { AddressRoute, DnsEntry } from './report'

/**
 * Route Check's name lookup, in the order a browser's request takes it:
 *
 *  1. The system resolver (getaddrinfo: the hosts file, the OS cache, the
 *     search suffixes for a short name, and the DNS servers in the system's
 *     order). Both families are asked, and whichever answers first wins:
 *     a corporate DNS that never answers AAAA must not sink the A answer it
 *     already gave.
 *  2. When the system resolver has nothing after a short wait, each DNS
 *     server is asked directly, in the order the system asks them, with the
 *     search suffixes for a short name, until one answers. A name only the
 *     corporate VPN's DNS knows still resolves, and when nothing does, every
 *     server's own reason is on record.
 */

/** How long the system resolver gets alone before the servers are asked directly. */
const SYSTEM_HEAD_START_MS = 1500
/** How long the system resolver gets at all. */
const SYSTEM_TIMEOUT_MS = 5000
/** Once one family has answered, how long the other one may still take. */
const OTHER_FAMILY_GRACE_MS = 500
/** One direct query to one server. */
const SERVER_TIMEOUT_MS = 2000

/** One DNS server's answer when asked directly. */
export interface ServerAnswer {
  /** The server, with the route its queries take. */
  server: AddressRoute
  /** Interface the server is set on. */
  configuredOn: string | null
  /** Full name asked (with the suffix, for a short name), or the first one tried. */
  name: string
  addresses: string[]
  /** Why it gave nothing, when it gave nothing. */
  reason?: string
}

export interface Resolution {
  addresses: string[]
  /** The direct answer used, when the system resolver gave none. */
  answeredBy?: ServerAnswer
  /** Why the system resolver gave nothing, when it didn't. */
  systemError?: string
  /** Every server asked directly, in order. Empty when the system answered. */
  asked: ServerAnswer[]
  /** Search suffixes tried for a short name. */
  suffixes: string[]
}

export class ResolveFailure extends Error {
  constructor(
    readonly systemError: string,
    readonly asked: ServerAnswer[],
    readonly suffixes: string[]
  ) {
    super(`name not found (${systemError})`)
  }
}

/**
 * macOS answers the IPv6 query for a name with no AAAA record with its IPv4
 * addresses mapped into IPv6 (`::ffff:140.82.121.3`): the same hosts, so
 * they fold into the IPv4 ones.
 */
function unmap(address: string): string {
  return address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '')
}

/** IPv4 first, each family in the resolver's order, no repeats. */
function ordered(addresses: readonly string[]): string[] {
  const unique = [...new Set(addresses.map(unmap))]
  return [...unique.filter((a) => !a.includes(':')), ...unique.filter((a) => a.includes(':'))]
}

/** Readable reason for a resolver error code. */
export function reasonOf(err: unknown): string {
  const code = (err as { code?: string })?.code ?? ''
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_NONAME':
      return 'no such name'
    case 'ENODATA':
      return 'name exists but has no address'
    case 'ETIMEOUT':
    case 'ETIMEDOUT':
      return 'no answer in time'
    case 'ECONNREFUSED':
      return 'connection refused'
    case 'EREFUSED':
      return 'query refused'
    case 'ESERVFAIL':
      return 'server failure'
    case 'ENOENT':
      return 'no address found'
    default:
      return err instanceof Error ? err.message : String(err)
  }
}

type SystemResult = { ok: true; addresses: string[] } | { ok: false; error: string }

/**
 * Both families from the system resolver. Settles as soon as one family has
 * answered and the other has had its grace, or both have failed, or time is up.
 */
function systemLookup(host: string): Promise<SystemResult> {
  return new Promise((resolve) => {
    const found: string[] = []
    const errors: unknown[] = []
    let pending = 2
    let graceTimer: NodeJS.Timeout | undefined
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(overall)
      clearTimeout(graceTimer)
      resolve(
        found.length > 0
          ? { ok: true, addresses: ordered(found) }
          : { ok: false, error: errors.length > 0 ? reasonOf(errors[0]) : 'no answer in time' }
      )
    }
    const overall = setTimeout(finish, SYSTEM_TIMEOUT_MS)
    for (const family of [4, 6] as const) {
      dns
        .lookup(host, { all: true, family })
        .then(
          (list) => {
            found.push(...list.map((a) => a.address))
            if (!graceTimer && found.length > 0) graceTimer = setTimeout(finish, OTHER_FAMILY_GRACE_MS)
          },
          (err) => {
            // The A error says more than "no AAAA record".
            if (family === 4) errors.unshift(err)
            else errors.push(err)
          }
        )
        .finally(() => {
          pending -= 1
          if (pending === 0) finish()
        })
    }
  })
}

/** A and AAAA for `name` from one server, asked directly. */
async function askServer(server: string, name: string): Promise<string[]> {
  const resolver = new dns.Resolver({ timeout: SERVER_TIMEOUT_MS, tries: 1 })
  resolver.setServers([server])
  const [a, aaaa] = await Promise.allSettled([resolver.resolve4(name), resolver.resolve6(name)])
  const addresses = [
    ...(a.status === 'fulfilled' ? a.value : []),
    ...(aaaa.status === 'fulfilled' ? aaaa.value : [])
  ]
  if (addresses.length > 0) return addresses
  // ENODATA on AAAA alone just means IPv4-only; the A error is the reason.
  throw a.status === 'rejected' ? a.reason : aaaa.status === 'rejected' ? aaaa.reason : new Error('no address')
}

/** The full names a resolver tries for `host`: with each suffix for a short name. */
export function candidateNames(host: string, short: boolean, suffixes: readonly string[]): string[] {
  if (!short || suffixes.length === 0) return [host]
  return suffixes.map((s) => `${host}.${s}`)
}

/** One server's answer over the candidate names, first match wins. */
async function serverAnswer(
  server: AddressRoute,
  configuredOn: string | null,
  names: readonly string[]
): Promise<ServerAnswer> {
  let firstReason: string | undefined
  for (const name of names) {
    try {
      const addresses = await askServer(server.address, name)
      return { server, configuredOn, name, addresses: ordered(addresses) }
    } catch (err) {
      const reason = reasonOf(err)
      firstReason ??= reason
      // A server that doesn't answer won't answer the next suffix either.
      if (reason === 'no answer in time' || reason === 'connection refused') break
    }
  }
  return { server, configuredOn, name: names[0], addresses: [], reason: firstReason }
}

/**
 * Ask the servers directly, interface by interface in the system's order,
 * the servers of one interface together. Stops at the first interface that
 * has an answer, so a name doesn't travel further than the system would
 * send it; on failure every server has been asked.
 */
async function askServers(
  entries: readonly DnsEntry[],
  names: readonly string[]
): Promise<ServerAnswer[]> {
  const asked: ServerAnswer[] = []
  for (const entry of entries) {
    const answers = await Promise.all(
      entry.servers.map((s) => serverAnswer(s, entry.configuredOn, names))
    )
    asked.push(...answers)
    if (answers.some((a) => a.addresses.length > 0)) break
  }
  return asked
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Resolve `host` the way the system does, falling back to asking each DNS
 * server directly. Throws ResolveFailure with every reason when nothing
 * knows the name.
 */
export async function resolveName(
  host: string,
  short: boolean,
  dnsEntries: () => Promise<DnsEntry[]>,
  searchSuffixes: () => Promise<string[]>
): Promise<Resolution> {
  const started = Date.now()
  const suffixesPromise = short ? searchSuffixes().catch(() => []) : Promise.resolve([])
  const system = systemLookup(host)

  const early = await Promise.race([system, delay(SYSTEM_HEAD_START_MS).then(() => null)])
  if (early?.ok) {
    return { addresses: early.addresses, asked: [], suffixes: await suffixesPromise }
  }

  // The system resolver failed or is slow: ask the servers directly while
  // it keeps trying, and take whichever answers first.
  const suffixes = await suffixesPromise
  const names = candidateNames(host, short, suffixes)
  const direct = dnsEntries()
    .catch(() => [] as DnsEntry[])
    .then((entries) => askServers(entries, names))

  const viaSystem = system.then((r) => (r.ok ? r : new Promise<never>(() => {})))
  const viaServers = direct.then((asked) =>
    asked.some((a) => a.addresses.length > 0) ? asked : new Promise<never>(() => {})
  )
  const bothFailed = Promise.all([system, direct]).then(([s, asked]) =>
    s.ok || asked.some((a) => a.addresses.length > 0) ? new Promise<never>(() => {}) : { s, asked }
  )

  const winner = await Promise.race([
    viaSystem.then((r) => ({ kind: 'system' as const, r })),
    viaServers.then((asked) => ({ kind: 'servers' as const, asked })),
    bothFailed.then((f) => ({ kind: 'failed' as const, f }))
  ])

  if (winner.kind === 'system') {
    return { addresses: winner.r.addresses, asked: [], suffixes }
  }
  if (winner.kind === 'servers') {
    const answeredBy = winner.asked.find((a) => a.addresses.length > 0)!
    const s = await Promise.race([system, delay(0).then(() => null)])
    return {
      addresses: answeredBy.addresses,
      answeredBy,
      systemError:
        s && !s.ok
          ? s.error
          : `still no answer after ${((Date.now() - started) / 1000).toFixed(1)} s`,
      asked: winner.asked,
      suffixes
    }
  }
  const systemError = winner.f.s.ok ? '' : winner.f.s.error
  throw new ResolveFailure(systemError, winner.f.asked, suffixes)
}
