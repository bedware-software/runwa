import { isIP } from 'net'
import type { SystemProxy } from './probe'
import type { Resolution } from './resolve'

/**
 * Route Check's pure half: what the user typed, which interfaces count as a
 * VPN, and the verdict over a site's addresses. No I/O here, so it can be
 * exercised without Electron or a network.
 */

export interface Target {
  /** Host as typed, normalised: lowercase, punycode, no brackets or dot at the end. */
  host: string
  /** True when the host is an IP address and needs no name resolution. */
  isAddress: boolean
  /**
   * A single-label name (`jira`, `git`) that the resolver completes with the
   * DNS search suffixes, the way a browser on a corporate network does.
   */
  short: boolean
}

const LABEL = '[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?'
const SHORT_NAME = new RegExp(`^${LABEL}$`)
const FULL_NAME = new RegExp(`^(${LABEL}\\.)+([a-z]{2,63}|xn--[a-z0-9-]+)$`)

/**
 * Pull a host out of a domain, URL or IP. A single label (`jira`) is a
 * short intranet name. Returns null for input that is mid-way through a
 * longer name (`youtube.`, `youtube.c`) so those don't go to DNS.
 */
export function parseTarget(input: string): Target | null {
  let s = input.trim()
  if (!s) return null
  // A bare IPv6 address would trip the URL parser below.
  const bare = s.replace(/^\[|\]$/g, '')
  if (isIP(bare)) return { host: bare.toLowerCase(), isAddress: true, short: false }
  // "youtube." is the start of "youtube.com", not the short name "youtube".
  if (/\.$/.test(s)) return null

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`
  let hostname: string
  try {
    hostname = new URL(s).hostname
  } catch {
    return null
  }
  hostname = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (isIP(hostname)) return { host: hostname, isAddress: true, short: false }
  if (SHORT_NAME.test(hostname)) return { host: hostname, isAddress: false, short: true }
  // At least two labels, the last one alphabetic (or punycode).
  if (!FULL_NAME.test(hostname)) return null
  return { host: hostname, isAddress: false, short: false }
}

/** A network interface, reduced to what the report needs. */
export interface Iface {
  /** Short name the user knows it by: `AmneziaVPN`, `Wi-Fi`, `utun4`. */
  name: string
  /**
   * Driver description on Windows (`WireGuard Tunnel`). On macOS the BSD
   * interface (`utun4`) when `name` is the VPN's, else empty.
   */
  description: string
  tunnel: boolean
}

/** Where the system sends packets for one address. */
export interface AddressRoute {
  address: string
  iface?: Iface
  /** Gateway, when the route has one. */
  nextHop?: string
  /** Matched route, e.g. `8.8.8.0/24`, `0.0.0.0/0`, or `default` on macOS. */
  prefix?: string
  /** Set instead of `iface` when the system has no route for the address. */
  error?: string
}

/** DNS servers set on one interface, each with the way its queries take. */
export interface DnsEntry {
  /** Interface the servers are configured on; null when the OS doesn't say. */
  configuredOn: string | null
  servers: AddressRoute[]
}

/**
 * Interface words that say "tunnel": the drivers and clients a VPN on
 * Windows brings (Amnezia and WireGuard use Wintun, OpenVPN TAP or its own
 * driver, corporate clients their own adapters).
 */
const VPN_WORDS =
  /vpn|wireguard|wintun|amnezia|openvpn|tap-windows|\btap\b|\btun\b|outline|v2ray|xray|sing-?box|hiddify|nekoray|clash|tailscale|zerotier|anyconnect|forti|globalprotect|pangp|check ?point|nordlynx|mullvad|proton|cloudflare warp|ipsec/i

/** Virtual adapters that are not a way out to the internet. */
const LOCAL_VIRTUAL =
  /hyper-v|vethernet|virtualbox|vmware|vmnet|wsl|loopback|npcap|bluetooth|kernel debug/i

/** IANA ifType values a tunnel driver registers with. */
const IF_TYPE_PPP = 23
const IF_TYPE_PROP_VIRTUAL = 53
const IF_TYPE_TUNNEL = 131

/**
 * Windows: is this adapter a VPN tunnel? Judged by the interface type the
 * driver registers (Wintun, the driver AmneziaVPN and WireGuard use, is a
 * "proprietary virtual" interface with no Ethernet framing) and by the
 * adapter's names, not by one hard-coded name — a renamed connection or a
 * different client still counts.
 */
export function isWindowsTunnel(a: {
  name: string
  description: string
  ifType: number
  tunnelType: number
}): boolean {
  const text = `${a.name} ${a.description}`
  if (LOCAL_VIRTUAL.test(text)) return false
  if (
    a.ifType === IF_TYPE_PPP ||
    a.ifType === IF_TYPE_PROP_VIRTUAL ||
    a.ifType === IF_TYPE_TUNNEL ||
    a.tunnelType !== 0
  ) {
    return true
  }
  return VPN_WORDS.test(text)
}

/**
 * macOS: VPN clients bring up `utun*` (WireGuard / AmneziaWG, IKEv2, most
 * apps), `ipsec*`, `ppp*` (L2TP) or `tun*` / `tap*`.
 */
export function isMacTunnel(name: string): boolean {
  return /^(utun|ipsec|ppp|tun|tap|wg)\d+$/.test(name)
}

export type Verdict = 'vpn' | 'direct' | 'mixed' | 'no-route'

/** One verdict over a site's addresses; addresses with no route don't vote. */
export function verdictOf(routes: readonly AddressRoute[]): Verdict {
  const routed = routes.filter((r) => r.iface)
  if (routed.length === 0) return 'no-route'
  const viaVpn = routed.filter((r) => r.iface?.tunnel).length
  if (viaVpn === routed.length) return 'vpn'
  if (viaVpn === 0) return 'direct'
  return 'mixed'
}

/** Names of the interfaces the given routes leave through, in first-seen order. */
export function interfaceNames(
  routes: readonly AddressRoute[],
  tunnel: boolean
): string[] {
  const names: string[] = []
  for (const r of routes) {
    if (!r.iface || r.iface.tunnel !== tunnel) continue
    if (!names.includes(r.iface.name)) names.push(r.iface.name)
  }
  return names
}

/**
 * The default route, or one of the two halves a full-tunnel VPN (WireGuard,
 * AmneziaWG, OpenVPN's def1) lays over it: `0.0.0.0/1` + `128.0.0.0/1`,
 * `::/1` + `8000::/1`. Together they catch everything the default route would.
 */
const DEFAULT_PREFIXES = new Set([
  'default',
  '0.0.0.0/0',
  '::/0',
  '0.0.0.0/1',
  '128.0.0.0/1',
  '::/1',
  '8000::/1'
])

function isDefaultRoute(r: AddressRoute): boolean {
  return r.prefix !== undefined && DEFAULT_PREFIXES.has(r.prefix)
}

/**
 * Why the address goes where it goes, in the words of a split-tunnel user:
 * "In AmneziaVPN's route list: 142.250.0.0/15", "Not in any VPN list →
 * default route → router 10.50.50.1".
 */
export function routeReason(r: AddressRoute): string {
  if (!r.iface) {
    return isIP(r.address) === 6
      ? 'No route: this computer has no IPv6 way out, so the address is not used'
      : `No route${r.error ? ` (${r.error})` : ''}`
  }
  const { name, tunnel } = r.iface
  if (isDefaultRoute(r)) {
    if (tunnel) return `Default route: everything not routed elsewhere goes into ${name}`
    return r.nextHop
      ? `Not in any VPN list → default route → router ${r.nextHop}`
      : `Not in any VPN list → default route`
  }
  if (tunnel) return `In ${name}'s route list: ${r.prefix ?? 'a host route'}`
  if (r.nextHop) return `Route ${r.prefix} → router ${r.nextHop}`
  return r.prefix ? `Local network ${r.prefix}` : 'Local route'
}

/** Row mark: VPN, Direct, No route. */
export function routeMark(r: AddressRoute): string {
  if (!r.iface) return 'No route'
  return r.iface.tunnel ? 'VPN' : 'Direct'
}

export interface Report {
  target: Target
  routes: AddressRoute[]
  verdict: Verdict
  /** VPN interfaces that are up right now. Empty = no VPN connected. */
  vpnUp: string[]
  dns: DnsEntry[]
  /** How the name was resolved; absent for an IP. */
  resolution?: Resolution
  /** The system proxy browsers follow, when one is set. */
  proxy: SystemProxy | null
}

/** Summary row: title and subtitle. */
export function summarize(report: Report): { title: string; subtitle: string } {
  const { target, routes, verdict, vpnUp } = report
  const routedList = routes.filter((r) => r.iface)
  const routed = routedList.length
  const vpnNames = interfaceNames(routes, true).join(', ')
  const directNames = interfaceNames(routes, false).join(', ')
  const unrouted = routes.filter((r) => !r.iface)
  // Usually the IPv6 addresses of a machine with no IPv6 uplink.
  const unroutedKind = unrouted.every((r) => isIP(r.address) === 6) ? 'IPv6 ' : ''
  const unroutedNote =
    unrouted.length > 0 && routed > 0
      ? ` ${unrouted.length} ${unroutedKind}${unrouted.length === 1 ? 'address has' : 'addresses have'} no route and ${unrouted.length === 1 ? 'is' : 'are'} not used.`
      : ''
  const subject = routed === 1 ? 'The address' : `All ${routed} addresses`
  const isAre = routed === 1 ? 'is' : 'are'

  switch (verdict) {
    case 'vpn': {
      const listed = routedList.every((r) => !isDefaultRoute(r))
      return {
        title: `${target.host} → through VPN (${vpnNames})`,
        subtitle: listed
          ? `${subject} ${isAre} in the route list of ${vpnNames}, so traffic goes into the tunnel.${unroutedNote}`
          : `${subject} go${routed === 1 ? 'es' : ''} into ${vpnNames}.${unroutedNote}`
      }
    }
    case 'direct': {
      const hops = [...new Set(routedList.map((r) => r.nextHop))]
      const allDefault = routedList.every(isDefaultRoute)
      const path = `${directNames}${allDefault && hops.length === 1 && hops[0] ? ` → router ${hops[0]}` : ''}`
      if (vpnUp.length === 0) {
        return {
          title: `${target.host} → direct (${directNames})`,
          subtitle: `No VPN is connected, so traffic goes through ${path}.${unroutedNote}`
        }
      }
      const why =
        allDefault && hops.length === 1
          ? `${subject} ${isAre} in no VPN list, so the default route takes ${routed === 1 ? 'it' : 'them'}: ${path}.`
          : `${subject} go${routed === 1 ? 'es' : ''} through ${directNames}.`
      return {
        title: `${target.host} → direct (${directNames})`,
        subtitle: `${why} Connected VPNs, not used here: ${vpnUp.join(', ')}.${unroutedNote}`
      }
    }
    case 'mixed': {
      const viaVpn = routes.filter((r) => r.iface?.tunnel).length
      return {
        title: `${target.host} → mixed: ${viaVpn} of ${routed} addresses through VPN`,
        subtitle: `${viaVpn} into ${vpnNames}, ${routed - viaVpn} direct through ${directNames}. The browser may pick either, so the site can load partly past the VPN.${unroutedNote}`
      }
    }
    case 'no-route':
      return {
        title: `${target.host} → no route`,
        subtitle: `${vpnUp.length === 0 ? 'No VPN is connected. ' : ''}The system has no route to ${routes.length === 1 ? 'this address' : 'any of its addresses'}.`
      }
  }
}

/** How the queries to one interface's DNS servers travel: "through VPN", "direct", mixed. */
export function dnsWay(d: DnsEntry): { text: string; mark: string } {
  const ways = d.servers.map((s) => {
    if (!s.iface) return 'no route'
    // Name the interface only where it isn't the one the servers are set on.
    const via = s.iface.name === d.configuredOn ? '' : ` (${s.iface.name})`
    return s.iface.tunnel ? `through VPN${via}` : `direct${via}`
  })
  const marks = [...new Set(d.servers.map(routeMark))]
  const mark = marks.length === 1 ? marks[0] : 'Mixed'
  if (ways.every((w) => w === ways[0])) {
    return { text: ways[0] === 'no route' ? 'no route to these servers' : `queries go ${ways[0]}`, mark }
  }
  return { text: d.servers.map((s, k) => `${s.address} ${ways[k]}`).join(', '), mark }
}

/** Plain-text copy of the whole report, for pasting elsewhere. */
export function reportText(report: Report): string {
  const { title, subtitle } = summarize(report)
  const lines = [title, subtitle]
  if (report.proxy) {
    lines.push(`System proxy: ${report.proxy.server ?? report.proxy.pac} (browsers that follow it go through the proxy)`)
  }
  const answeredBy = report.resolution?.answeredBy
  if (answeredBy) {
    lines.push(
      `Name: the system resolver gave nothing (${report.resolution?.systemError}); ${answeredBy.configuredOn ?? 'DNS'} ${answeredBy.server.address} answered ${answeredBy.name}.`
    )
  }
  if (report.dns.length > 0) {
    lines.push('', report.target.isAddress ? 'DNS servers (not used for an IP):' : 'Step 1 · DNS servers, in the order the system asks them:')
    report.dns.forEach((d, k) => {
      const servers = d.servers.map((s) => s.address).join(', ')
      lines.push(`${k + 1}. ${d.configuredOn ? `${d.configuredOn}: ` : ''}${servers} [${dnsWay(d).mark}] ${dnsWay(d).text}`)
    })
  }
  lines.push('', report.target.isAddress ? 'Route:' : 'Step 2 · Route to each address:')
  for (const r of report.routes) {
    lines.push(`${r.address}${r.iface ? ` → ${r.iface.name}` : ''} [${routeMark(r)}] ${routeReason(r)}`)
  }
  return lines.join('\n')
}
