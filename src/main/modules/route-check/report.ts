import { isIP } from 'net'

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
}

/**
 * Pull a host out of a domain, URL or IP. Returns null for input that can't
 * be a full host yet — a single label ("youtu") while it's still being
 * typed — so the module doesn't send half-typed names to DNS.
 */
export function parseTarget(input: string): Target | null {
  let s = input.trim()
  if (!s) return null
  // A bare IPv6 address would trip the URL parser below.
  const bare = s.replace(/^\[|\]$/g, '')
  if (isIP(bare)) return { host: bare.toLowerCase(), isAddress: true }

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`
  let hostname: string
  try {
    hostname = new URL(s).hostname
  } catch {
    return null
  }
  hostname = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (isIP(hostname)) return { host: hostname, isAddress: true }
  // At least two labels, the last one alphabetic (or punycode).
  if (!/^([a-z0-9_]([a-z0-9_-]*[a-z0-9_])?\.)+([a-z]{2,63}|xn--[a-z0-9-]+)$/.test(hostname)) {
    return null
  }
  return { host: hostname, isAddress: false }
}

/** A network interface, reduced to what the report needs. */
export interface Iface {
  /** Short name the user knows it by: `AmneziaVPN`, `Wi-Fi`, `utun4`. */
  name: string
  /** Driver description on Windows (`WireGuard Tunnel`); empty on macOS. */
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

/** "Through VPN · AmneziaVPN · route 8.8.8.0/24" and the like. */
export function describeRoute(r: AddressRoute): string {
  if (!r.iface) {
    return isIP(r.address) === 6
      ? 'No route: this computer has no IPv6 way out, so the address is not used'
      : `No route${r.error ? ` (${r.error})` : ''}`
  }
  const way = r.iface.tunnel ? 'Through VPN' : 'Direct'
  const parts = [way, r.iface.name]
  const isDefault =
    r.prefix === '0.0.0.0/0' || r.prefix === '::/0' || r.prefix === 'default'
  if (isDefault) {
    parts.push(r.nextHop ? `default route via ${r.nextHop}` : 'default route')
  } else if (r.prefix) {
    parts.push(`route ${r.prefix}`)
  }
  return parts.join(' · ')
}

export interface Report {
  target: Target
  routes: AddressRoute[]
  verdict: Verdict
  /** VPN interfaces that are up right now. Empty = no VPN connected. */
  vpnUp: string[]
  dns: DnsEntry[]
}

/** Summary row: title and subtitle. */
export function summarize(report: Report): { title: string; subtitle: string } {
  const { target, routes, verdict, vpnUp } = report
  const vpnNames = interfaceNames(routes, true)
  const directNames = interfaceNames(routes, false)
  const routed = routes.filter((r) => r.iface).length
  const unrouted = routes.filter((r) => !r.iface)
  const noVpn = vpnUp.length === 0 ? 'No VPN is connected. ' : ''
  // Usually the IPv6 addresses of a machine with no IPv6 uplink.
  const unroutedKind = unrouted.every((r) => isIP(r.address) === 6) ? 'IPv6 ' : ''
  const unroutedNote =
    unrouted.length > 0 && routed > 0
      ? ` ${unrouted.length} ${unroutedKind}${unrouted.length === 1 ? 'address has' : 'addresses have'} no route and ${unrouted.length === 1 ? 'is' : 'are'} not used.`
      : ''
  const many = (n: number) => (n === 1 ? 'The address goes' : `All ${n} addresses go`)

  switch (verdict) {
    case 'vpn':
      return {
        title: `${target.host}: through VPN`,
        subtitle: `${many(routed)} through ${vpnNames.join(', ')}.${unroutedNote}`
      }
    case 'direct':
      return {
        title: `${target.host}: direct`,
        subtitle: `${noVpn}${many(routed)} through ${directNames.join(', ')}${vpnUp.length > 0 ? `, past ${vpnUp.join(', ')}` : ''}.${unroutedNote}`
      }
    case 'mixed': {
      const viaVpn = routes.filter((r) => r.iface?.tunnel).length
      return {
        title: `${target.host}: mixed, ${viaVpn} of ${routed} addresses through VPN`,
        subtitle: `The rest go direct through ${directNames.join(', ')}. The browser may pick either, so the site can load partly past the VPN.${unroutedNote}`
      }
    }
    case 'no-route':
      return {
        title: `${target.host}: no route`,
        subtitle: `${noVpn}The system has no route to ${routes.length === 1 ? 'this address' : 'any of its addresses'}.`
      }
  }
}

/** Plain-text copy of the whole report, for pasting elsewhere. */
export function reportText(report: Report): string {
  const { title, subtitle } = summarize(report)
  const lines = [title, subtitle, '']
  for (const r of report.routes) lines.push(`${r.address}  ${describeRoute(r)}`)
  if (report.dns.length > 0) {
    lines.push('', 'DNS servers:')
    for (const d of report.dns) {
      const servers = d.servers.map((s) => `${s.address} (${describeRoute(s)})`)
      lines.push(`${d.configuredOn ?? 'System'}: ${servers.join(', ')}`)
    }
  }
  return lines.join('\n')
}
