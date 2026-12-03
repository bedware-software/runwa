import { app } from 'electron'
import { execFile } from 'child_process'
import { promises as fs } from 'fs'
import { isIP } from 'net'
import path from 'path'
import { promisify } from 'util'
import {
  isMacTunnel,
  isWindowsTunnel,
  type AddressRoute,
  type DnsEntry,
  type Iface
} from './report'

/**
 * Route Check's platform half. Read-only throughout: it asks the OS which
 * interface a packet would leave through and what the interfaces are, and
 * never touches routes, adapters or VPN settings.
 *
 *  - Windows: the native addon (`GetBestRoute2`, `GetAdaptersAddresses`).
 *  - macOS: `route -n get`, `ifconfig` and `scutil --dns`.
 */

export interface NetworkProbe {
  routes(addresses: readonly string[]): Promise<AddressRoute[]>
  /** Names of the VPN interfaces that are up and have an address. */
  vpnUp(): Promise<string[]>
  /** Configured DNS servers, each with the route its queries take. */
  dns(): Promise<DnsEntry[]>
  /** DNS search suffixes the resolver appends to a short name (`jira`), in order. */
  searchSuffixes(): Promise<string[]>
  /** The system proxy browsers follow, or null when there is none. */
  proxy(): Promise<SystemProxy | null>
}

export interface SystemProxy {
  /** `host:port` of a fixed proxy, when one is on. */
  server?: string
  /** Address of a proxy auto-config script, when one is set. */
  pac?: string
}

const execFileAsync = promisify(execFile)

async function run(cmd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, { timeout: 5000, windowsHide: true })
  return stdout
}

function uniqueSuffixes(list: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of list) {
    const s = raw.trim().replace(/^\.+|\.+$/g, '').toLowerCase()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

// ── Windows: registry ────────────────────────────────────────────────────

/** `reg query` lines: `    <name>    REG_SZ    <value>`. Values of every key, in order. */
async function regValues(key: string, recursive = false): Promise<Array<[string, string]>> {
  const out = await run('reg.exe', ['query', key, ...(recursive ? ['/s'] : [])]).catch(() => '')
  const values: Array<[string, string]> = []
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^ {4}(.+?) {4}REG_\w+ {4}(.*)$/)
    if (m) values.push([m[1], m[2].trim()])
  }
  return values
}

const TCPIP = 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters'
const DNS_POLICY = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\DNSClient'
const INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

/**
 * Windows completes a short name with the global suffix search list (set by
 * policy or in the adapter settings) when there is one, and otherwise with
 * the primary DNS suffix followed by each adapter's own suffix.
 */
async function windowsSearchSuffixes(): Promise<string[]> {
  const [policy, params, interfaces] = await Promise.all([
    regValues(DNS_POLICY),
    regValues(TCPIP),
    regValues(`${TCPIP}\\Interfaces`, true)
  ])
  const value = (values: Array<[string, string]>, name: string): string =>
    values.find(([n]) => n === name)?.[1] ?? ''
  const globalList = value(policy, 'SearchList') || value(params, 'SearchList')
  if (globalList) return uniqueSuffixes(globalList.split(/[,\s]+/))
  const perAdapter = interfaces
    .filter(([n]) => n === 'Domain' || n === 'DhcpDomain')
    .map(([, v]) => v)
  return uniqueSuffixes([value(policy, 'PrimaryDnsSuffix') || value(params, 'Domain'), ...perAdapter])
}

async function windowsProxy(): Promise<SystemProxy | null> {
  const values = await regValues(INTERNET_SETTINGS)
  const value = (name: string): string => values.find(([n]) => n === name)?.[1] ?? ''
  const enabled = /^0x0*1$/i.test(value('ProxyEnable'))
  const proxy: SystemProxy = {}
  if (enabled && value('ProxyServer')) proxy.server = value('ProxyServer')
  if (value('AutoConfigURL')) proxy.pac = value('AutoConfigURL')
  return proxy.server || proxy.pac ? proxy : null
}

// ── Windows ──────────────────────────────────────────────────────────────

interface NativeRouteLookup {
  address: string
  interfaceIndex?: number
  nextHop?: string
  prefix?: string
  error?: string
}

interface NativeNetInterface {
  index: number
  ipv6Index: number
  name: string
  description: string
  ifType: number
  tunnelType: number
  up: boolean
  addresses: string[]
  dnsServers: string[]
  ipv4Metric: number
  ipv6Metric: number
}

interface NativeAddon {
  lookupRoutes?(addresses: string[]): NativeRouteLookup[]
  listNetInterfaces?(): NativeNetInterface[]
}

/** Same resolution as the other loaders; `require` caches the binary. */
function loadAddon(): NativeAddon {
  const nativePath = app.isPackaged
    ? path.join(process.resourcesPath, 'native')
    : path.join(app.getAppPath(), 'native')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(nativePath) as NativeAddon
}

/** Windows parks `fec0:0:0:ffff::1..3` on interfaces that have no DNS of their own. */
function isPlaceholderDns(server: string): boolean {
  return /^fec0:0:0:ffff::[123]$/i.test(server)
}

function isLinkLocal(address: string): boolean {
  return /^169\.254\./.test(address) || /^fe80:/i.test(address)
}

/** An adapter that can actually carry traffic: up, with a usable address. */
function isLive(i: NativeNetInterface): boolean {
  return i.up && i.addresses.some((a) => !isLinkLocal(a))
}

/** Short names for the adapters of common VPN clients, matched on the driver description. */
const KNOWN_VPN_ADAPTERS: ReadonlyArray<[RegExp, string]> = [
  [/check ?point/i, 'Check Point VPN'],
  [/anyconnect|cisco/i, 'Cisco AnyConnect'],
  [/forti/i, 'FortiClient VPN'],
  [/globalprotect|pangp/i, 'GlobalProtect'],
  [/tap-windows|openvpn/i, 'OpenVPN'],
  [/wireguard|wintun/i, 'WireGuard'],
  [/tailscale/i, 'Tailscale'],
  [/zerotier/i, 'ZeroTier']
]

/**
 * Windows names adapters `Ethernet 3`, `Local Area Connection* 2` unless the
 * driver or the user picks a name. For those, a short client name (`Check
 * Point VPN`) or else the driver description says more. Names someone chose
 * (`AmneziaVPN`, `Wi-Fi`) stay as they are.
 */
function displayName(i: NativeNetInterface): string {
  const generic = /^(ethernet|local area connection\*?)( \d+)?$/i.test(i.name)
  if (!generic || !i.description) return i.name
  const known = KNOWN_VPN_ADAPTERS.find(([pattern]) => pattern.test(i.description))
  return known ? known[1] : i.description
}

function toIface(i: NativeNetInterface): Iface {
  return { name: displayName(i), description: i.description, tunnel: isWindowsTunnel(i) }
}

export function createWindowsProbe(): NetworkProbe {
  const addon = (): Required<NativeAddon> => {
    const mod = loadAddon()
    if (typeof mod.lookupRoutes !== 'function' || typeof mod.listNetInterfaces !== 'function') {
      throw new Error('the native addon predates Route Check; rebuild it')
    }
    return mod as Required<NativeAddon>
  }

  const routesWith = (
    mod: Required<NativeAddon>,
    interfaces: NativeNetInterface[],
    addresses: readonly string[]
  ): AddressRoute[] => {
    const byIndex = new Map<number, NativeNetInterface>()
    for (const i of interfaces) {
      // Real adapters first: a filter-driver pseudo-interface never owns a route.
      if (!byIndex.has(i.index)) byIndex.set(i.index, i)
      if (i.ipv6Index && !byIndex.has(i.ipv6Index)) byIndex.set(i.ipv6Index, i)
    }
    return mod.lookupRoutes([...addresses]).map((r) => {
      const i = r.interfaceIndex !== undefined ? byIndex.get(r.interfaceIndex) : undefined
      if (!i) {
        return { address: r.address, error: r.error ?? 'unknown interface' }
      }
      return { address: r.address, iface: toIface(i), nextHop: r.nextHop, prefix: r.prefix }
    })
  }

  const liveInterfaces = (mod: Required<NativeAddon>): NativeNetInterface[] =>
    mod.listNetInterfaces().filter((i) => i.addresses.length > 0)

  return {
    async routes(addresses) {
      const mod = addon()
      return routesWith(mod, liveInterfaces(mod), addresses)
    },

    async vpnUp() {
      const mod = addon()
      return liveInterfaces(mod)
        .filter((i) => isLive(i) && isWindowsTunnel(i))
        .map(displayName)
    },

    async dns() {
      const mod = addon()
      const interfaces = liveInterfaces(mod)
      // Windows asks the servers of the interface with the lowest metric
      // first and turns to the others when they don't answer, so list them
      // in that order. VPN clients often pin their adapter's metric low
      // (Check Point sets 0) to have their DNS asked first.
      const withDns = interfaces
        .filter((i) => isLive(i) && !/loopback/i.test(i.description))
        .map((i) => ({ i, servers: i.dnsServers.filter((s) => !isPlaceholderDns(s)) }))
        .filter((x) => x.servers.length > 0)
        .sort((a, b) => a.i.ipv4Metric - b.i.ipv4Metric)
      return withDns.map(({ i, servers }) => ({
        configuredOn: displayName(i),
        servers: routesWith(mod, interfaces, servers)
      }))
    },

    searchSuffixes: windowsSearchSuffixes,
    proxy: windowsProxy
  }
}

// ── macOS ────────────────────────────────────────────────────────────────

/** `route -n get` prints `   interface: en0`, `     gateway: 192.168.1.1`, … */
function field(text: string, name: string): string | undefined {
  const m = text.match(new RegExp(`^\\s*${name}:\\s*(\\S+)`, 'm'))
  return m?.[1]
}

/** Set bits of a netmask: `255.255.255.0` → 24, `8000::` → 1; undefined if unreadable. */
function maskBits(mask: string, v6: boolean): number | undefined {
  let words: number[]
  if (v6) {
    const [head, tail] = mask.split('::')
    const hex = (s: string | undefined): string[] => (s ? s.split(':') : [])
    const h = hex(head)
    const t = hex(tail)
    const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
    if (groups.length !== 8) return undefined
    words = groups.map((g) => parseInt(g, 16))
  } else {
    // `route` may drop trailing zero bytes (`255.255`).
    const bytes = mask.split('.')
    if (bytes.length > 4) return undefined
    words = [...bytes, '0', '0', '0', '0'].slice(0, 4).map(Number)
  }
  if (words.some((w) => !Number.isInteger(w) || w < 0)) return undefined
  return words.reduce((n, w) => n + w.toString(2).replace(/0/g, '').length, 0)
}

/**
 * `route -n get` names the match by destination and mask: `128.0.0.0` +
 * `128.0.0.0`, `::` + `8000::`, and `default` + `128.0.0.0` for 0.0.0.0/1.
 * Written as CIDR, the way the Windows probe gives it.
 */
function macPrefix(
  destination: string | undefined,
  mask: string | undefined,
  v6: boolean
): string | undefined {
  if (!destination) return undefined
  if (mask === 'default' || (destination === 'default' && !mask)) return 'default'
  if (!mask) return destination // a host route
  const bits = maskBits(mask, v6)
  if (bits === undefined) return `${destination} mask ${mask}`
  const base = destination === 'default' ? (v6 ? '::' : '0.0.0.0') : destination
  return `${base}/${bits}`
}

/** `scutil` reads its commands from stdin. */
async function scutil(commands: string): Promise<string> {
  const pending = execFileAsync('/usr/sbin/scutil', [], { timeout: 5000 })
  pending.child.stdin?.end(commands)
  return (await pending).stdout
}

/** Tunnel interface → the VPN that owns it: `utun4` → `AmneziaVPN`. */
type TunnelNames = ReadonlyMap<string, string>

/**
 * Userspace WireGuard (wireguard-go and Amnezia's amneziawg-go) keeps a
 * control socket per tunnel, `<dir>/utun4.sock`, for as long as the tunnel
 * lives. The directory is world-readable; the socket itself is root's, and
 * only its name is read.
 */
const TUNNEL_SOCKET_DIRS: ReadonlyArray<[string, string]> = [
  ['/var/run/amneziawg', 'AmneziaVPN'],
  ['/var/run/wireguard', 'WireGuard']
]

async function socketTunnelNames(): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  for (const [dir, owner] of TUNNEL_SOCKET_DIRS) {
    const files = await fs.readdir(dir).catch(() => [] as string[])
    for (const file of files) {
      const ifName = file.match(/^(.+)\.sock$/)?.[1]
      if (ifName && isMacTunnel(ifName) && !names.has(ifName)) names.set(ifName, owner)
    }
  }
  return names
}

const SERVICE_ID = /^[0-9A-Za-z-]+$/

/**
 * VPNs the system knows (Network Extension clients, IKEv2, L2TP) publish a
 * network service whose state names its interface. The name is the one in
 * System Settings: `scutil --nc list` for a Network Extension, else the
 * service's UserDefinedName.
 */
async function serviceTunnelNames(): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  const list = await scutil('list State:/Network/Service/[^/]+/IPv4\n')
  const ids = [...list.matchAll(/State:\/Network\/Service\/([^/\s]+)\/IPv4/g)]
    .map((m) => m[1])
    .filter((id) => SERVICE_ID.test(id))
  if (ids.length === 0) return names
  const ncNames = new Map<string, string>()
  const nc = await run('/usr/sbin/scutil', ['--nc', 'list']).catch(() => '')
  for (const m of nc.matchAll(/\s([0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})\s.*?"([^"]+)"/g)) {
    ncNames.set(m[1].toUpperCase(), m[2])
  }
  await Promise.all(
    ids.map(async (id) => {
      const out = await scutil(
        `show State:/Network/Service/${id}/IPv4\nshow Setup:/Network/Service/${id}\n`
      )
      const ifName = out.match(/^\s*InterfaceName\s*:\s*(\S+)/m)?.[1]
      if (!ifName || !isMacTunnel(ifName)) return
      const name =
        ncNames.get(id.toUpperCase()) ?? out.match(/^\s*UserDefinedName\s*:\s*(.+)$/m)?.[1]?.trim()
      if (name) names.set(ifName, name)
    })
  )
  return names
}

/** Both sources; a name from the system's settings wins over a socket's. */
async function readTunnelNames(): Promise<TunnelNames> {
  const [sockets, services] = await Promise.all([
    socketTunnelNames(),
    serviceTunnelNames().catch(() => new Map<string, string>())
  ])
  return new Map([...sockets, ...services])
}

function macIface(ifName: string, names: TunnelNames): Iface {
  const owner = names.get(ifName)
  return { name: owner ?? ifName, description: owner ? ifName : '', tunnel: isMacTunnel(ifName) }
}

async function macRoute(address: string, names: TunnelNames): Promise<AddressRoute> {
  const v6 = isIP(address) === 6
  const family = v6 ? ['-inet6'] : []
  try {
    const out = await run('/sbin/route', ['-n', 'get', ...family, address])
    const name = field(out, 'interface')
    if (!name) return { address, error: 'no route' }
    const destination = field(out, 'destination')
    const mask = field(out, 'mask')
    const gateway = field(out, 'gateway')
    return {
      address,
      iface: macIface(name, names),
      nextHop: gateway && isIP(gateway) ? gateway : undefined,
      prefix: macPrefix(destination, mask, v6)
    }
  } catch (err) {
    // `route` exits non-zero with "not in table" when nothing matches.
    const text = String((err as { stderr?: string }).stderr ?? err)
    return { address, error: /not in table/.test(text) ? 'no route' : text.trim() }
  }
}

/** A check asks routes, vpnUp and dns at once; they share one read of the names. */
const TUNNEL_NAMES_REUSE_MS = 2000

export function createMacProbe(): NetworkProbe {
  let cached: { at: number; names: Promise<TunnelNames> } | undefined
  const tunnelNames = (): Promise<TunnelNames> => {
    const now = Date.now()
    if (!cached || now - cached.at > TUNNEL_NAMES_REUSE_MS) {
      cached = {
        at: now,
        names: readTunnelNames().catch((err) => {
          console.warn('[route-check] naming the VPN tunnels failed:', err)
          return new Map()
        })
      }
    }
    return cached.names
  }

  return {
    async routes(addresses) {
      const names = await tunnelNames()
      return Promise.all(addresses.map((a) => macRoute(a, names)))
    },

    async vpnUp() {
      // macOS keeps a few system utun interfaces up at all times (iCloud,
      // Continuity) with only link-local IPv6; a VPN's tunnel carries an
      // IPv4 address or a routable IPv6 one.
      const [out, owners] = await Promise.all([run('/sbin/ifconfig', []), tunnelNames()])
      const names: string[] = []
      for (const block of out.split(/\n(?=\S)/)) {
        const name = block.match(/^(\S+?):/)?.[1]
        if (!name || !isMacTunnel(name) || !/flags=\S*<[^>]*\bUP\b/.test(block)) continue
        const hasAddress =
          /^\s+inet\s/m.test(block) || /^\s+inet6\s+(?!fe80:)/im.test(block)
        if (hasAddress) names.push(owners.get(name) ?? name)
      }
      return names
    },

    async dns() {
      // The first block of `scutil --dns` holds the resolvers in use; the
      // ones without a `domain` line answer everything else.
      const [out, names] = await Promise.all([run('/usr/sbin/scutil', ['--dns']), tunnelNames()])
      const firstBlock = out.split(/\nDNS configuration \(/)[0]
      const entries: DnsEntry[] = []
      for (const block of firstBlock.split(/\nresolver #\d+/).slice(1)) {
        if (/^\s*domain\s*:/m.test(block)) continue
        const servers = [...block.matchAll(/nameserver\[\d+\]\s*:\s*(\S+)/g)].map((m) => m[1])
        if (servers.length === 0) continue
        const ifName = block.match(/if_index\s*:\s*\d+\s*\((\S+)\)/)?.[1]
        entries.push({
          configuredOn: ifName ? (names.get(ifName) ?? ifName) : null,
          servers: await Promise.all(servers.map((s) => macRoute(s, names)))
        })
      }
      return entries
    },

    async searchSuffixes() {
      // The default resolver's `search domain[n]` lines, in order.
      const out = await run('/usr/sbin/scutil', ['--dns'])
      const firstResolver = out.split(/\nresolver #\d+/)[1] ?? ''
      return uniqueSuffixes(
        [...firstResolver.matchAll(/search domain\[\d+\]\s*:\s*(\S+)/g)].map((m) => m[1])
      )
    },

    async proxy() {
      const out = await run('/usr/sbin/scutil', ['--proxy'])
      const value = (key: string): string =>
        out.match(new RegExp(`^\\s*${key}\\s*:\\s*(\\S+)`, 'm'))?.[1] ?? ''
      const proxy: SystemProxy = {}
      for (const kind of ['HTTPS', 'HTTP', 'SOCKS']) {
        if (value(`${kind}Enable`) === '1' && value(`${kind}Proxy`)) {
          proxy.server = `${value(`${kind}Proxy`)}:${value(`${kind}Port`)}`
          break
        }
      }
      if (value('ProxyAutoConfigEnable') === '1' && value('ProxyAutoConfigURLString')) {
        proxy.pac = value('ProxyAutoConfigURLString')
      }
      return proxy.server || proxy.pac ? proxy : null
    }
  }
}

/** The probe for this OS, or null where Route Check has none. */
export function createProbe(): NetworkProbe | null {
  if (process.platform === 'win32') return createWindowsProbe()
  if (process.platform === 'darwin') return createMacProbe()
  return null
}
