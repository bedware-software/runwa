import { promises as dns } from 'dns'
import type { PaletteItem } from '@shared/types'
import type { NetworkProbe } from './probe'
import {
  describeRoute,
  reportText,
  summarize,
  verdictOf,
  type AddressRoute,
  type Report,
  type Target
} from './report'

/**
 * Route Check's run: resolve the name, look up each address's route, and
 * turn the report into palette rows. Kept apart from the module glue so it
 * runs without Electron's clipboard and notification strip.
 */

const RESOLVE_TIMEOUT_MS = 5000

export interface CopyAction {
  kind: 'copy'
  text: string
}

export type Row = Omit<PaletteItem, 'moduleId'>

/**
 * All A and AAAA addresses the system resolver (getaddrinfo, with the hosts
 * file and the OS cache) gives for `host`. Asked once per family: Windows
 * fails an unspecified-family lookup outright (ENOENT) when its cache holds
 * only one of the two, which would hide the family that does resolve.
 */
export async function resolve(host: string): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), RESOLVE_TIMEOUT_MS)
  })
  const families = await Promise.race([
    Promise.allSettled([
      dns.lookup(host, { all: true, family: 4 }),
      dns.lookup(host, { all: true, family: 6 })
    ]),
    timeout
  ]).finally(() => clearTimeout(timer))
  const found = families.flatMap((f) => (f.status === 'fulfilled' ? f.value : []))
  if (found.length === 0) {
    const failed = families.find((f) => f.status === 'rejected')
    throw failed?.status === 'rejected' ? failed.reason : new Error('no addresses')
  }
  // IPv4 first; the resolver's order within a family.
  return [...new Set(found.map((a) => a.address))]
}

export function hintRow(id: string, title: string, subtitle: string, icon = 'info'): Row {
  return {
    id,
    title,
    subtitle,
    iconHint: icon,
    actionKind: 'none',
    action: null
  }
}

function copyRow(row: Omit<Row, 'actionKind' | 'action'>, text: string): Row {
  return { ...row, actionKind: 'copy', action: { kind: 'copy', text } satisfies CopyAction }
}

function routeIcon(r: AddressRoute): string {
  if (!r.iface) return 'circle-x'
  return r.iface.tunnel ? 'shield' : 'globe'
}

export function rowsFor(report: Report): Row[] {
  const rows: Row[] = []
  const { title, subtitle } = summarize(report)
  const summaryIcon = {
    vpn: 'shield-check',
    direct: 'globe',
    mixed: 'triangle-alert',
    'no-route': 'circle-x'
  }[report.verdict]
  rows.push(
    copyRow(
      { id: 'summary', title, subtitle, iconHint: summaryIcon, group: 'Result' },
      reportText(report)
    )
  )

  const addressGroup = report.target.isAddress ? 'Address' : 'Addresses from DNS'
  report.routes.forEach((r, n) => {
    rows.push(
      copyRow(
        {
          id: `address:${n}`,
          title: r.address,
          subtitle: describeRoute(r),
          iconHint: routeIcon(r),
          badge: !r.iface ? 'No route' : r.iface.tunnel ? 'VPN' : 'Direct',
          group: addressGroup
        },
        r.address
      )
    )
  })

  report.dns.forEach((d, n) => {
    // Name the interface only where it isn't the one the servers are set on.
    const ways = d.servers.map((s) => {
      if (!s.iface) return 'no route'
      const via = s.iface.name === d.configuredOn ? '' : ` (${s.iface.name})`
      return s.iface.tunnel ? `through VPN${via}` : `direct${via}`
    })
    const allSame = ways.every((w) => w === ways[0])
    const queries = allSame
      ? ways[0] === 'no route'
        ? 'no route to these servers'
        : `queries go ${ways[0]}`
      : d.servers.map((s, k) => `${s.address} ${ways[k]}`).join(', ')
    rows.push(
      copyRow(
        {
          id: `dns:${n}`,
          title: `DNS ${d.servers.map((s) => s.address).join(', ')}`,
          subtitle: d.configuredOn ? `Set on ${d.configuredOn} · ${queries}` : queries,
          iconHint: 'server',
          group: 'DNS servers'
        },
        d.servers.map((s) => s.address).join('\n')
      )
    )
  })
  return rows
}

export async function check(target: Target, probe: NetworkProbe): Promise<Report> {
  const addresses = target.isAddress ? [target.host] : await resolve(target.host)
  const [routes, vpnUp, dnsEntries] = await Promise.all([
    probe.routes(addresses),
    probe.vpnUp(),
    // DNS is the extra; a failure here must not hide the verdict.
    probe.dns().catch((err) => {
      console.warn('[route-check] reading DNS servers failed:', err)
      return []
    })
  ])
  return { target, routes, verdict: verdictOf(routes), vpnUp, dns: dnsEntries }
}

