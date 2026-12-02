import { promises as dns } from 'dns'
import type { PaletteItem } from '@shared/types'
import type { NetworkProbe } from './probe'
import {
  dnsWay,
  reportText,
  routeMark,
  routeReason,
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
  // IPv4 first; the resolver's order within a family. macOS answers the IPv6
  // query for a name with no AAAA record with its IPv4 addresses mapped into
  // IPv6 (`::ffff:140.82.121.3`): the same hosts, so they fold into the IPv4 ones.
  return [...new Set(found.map((a) => a.address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '')))]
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

const MAX_ADDRESSES_IN_TITLE = 3

/**
 * The rows, in the order a request travels: the verdict, then step 1 (the
 * name is looked up through the DNS servers, in the order the system asks
 * them), then step 2 (packets to each address take a route). Every row
 * carries a VPN / Direct mark so the two lists read against each other.
 * For an IP there is no lookup: its route comes first and the DNS servers
 * follow as reference.
 */
export function rowsFor(report: Report): Row[] {
  const { target } = report
  const { title, subtitle } = summarize(report)
  const summaryIcon = {
    vpn: 'shield-check',
    direct: 'globe',
    mixed: 'triangle-alert',
    'no-route': 'circle-x'
  }[report.verdict]
  const summaryRow = copyRow(
    { id: 'summary', title, subtitle, iconHint: summaryIcon, group: 'Result' },
    reportText(report)
  )

  const dnsGroup = target.isAddress ? 'DNS servers · not used for an IP' : 'Step 1 · DNS: name → addresses'
  const dnsRows: Row[] = []
  if (!target.isAddress) {
    const shown = report.routes.slice(0, MAX_ADDRESSES_IN_TITLE).map((r) => r.address)
    const more = report.routes.length - shown.length
    dnsRows.push(
      copyRow(
        {
          id: 'lookup',
          title: `${target.host} → ${shown.join(', ')}${more > 0 ? ` +${more} more` : ''}`,
          subtitle: "The system resolver's answer. It asks the servers below in this order and takes the first reply.",
          iconHint: 'info',
          group: dnsGroup
        },
        report.routes.map((r) => r.address).join('\n')
      )
    )
  }
  report.dns.forEach((d, n) => {
    const way = dnsWay(d)
    const servers = d.servers.map((s) => s.address).join(', ')
    const order = n === 0 ? 'Asked first' : "Asked only if the ones above don't answer"
    dnsRows.push(
      copyRow(
        {
          id: `dns:${n}`,
          title: `${n + 1} · ${d.configuredOn ? `${d.configuredOn}: ` : ''}${servers}`,
          subtitle: `${order} · ${way.text}`,
          iconHint: 'server',
          badge: way.mark,
          group: dnsGroup
        },
        d.servers.map((s) => s.address).join('\n')
      )
    )
  })

  const routeGroup = target.isAddress ? 'Route' : 'Step 2 · Route to each address'
  const routeRows = report.routes.map((r, n) =>
    copyRow(
      {
        id: `address:${n}`,
        title: r.iface ? `${r.address} → ${r.iface.name}` : r.address,
        subtitle: routeReason(r),
        iconHint: routeIcon(r),
        badge: routeMark(r),
        group: routeGroup
      },
      r.address
    )
  )

  return target.isAddress
    ? [summaryRow, ...routeRows, ...dnsRows]
    : [summaryRow, ...dnsRows, ...routeRows]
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

