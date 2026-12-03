import type { PaletteItem } from '@shared/types'
import type { NetworkProbe, SystemProxy } from './probe'
import {
  dnsWay,
  reportText,
  routeMark,
  routeReason,
  summarize,
  verdictOf,
  type AddressRoute,
  type DnsEntry,
  type Report,
  type Target
} from './report'
import { ResolveFailure, resolveName, type ServerAnswer } from './resolve'

/**
 * Route Check's run: resolve the name, look up each address's route, and
 * turn the result into palette rows. Kept apart from the module glue so it
 * runs without Electron's clipboard and notification strip.
 */

export interface CopyAction {
  kind: 'copy'
  text: string
}

export type Row = Omit<PaletteItem, 'moduleId'>

/** A name nothing resolves: the system's reason and every server's. */
export interface NotFound {
  target: Target
  systemError: string
  asked: ServerAnswer[]
  suffixes: string[]
  dns: DnsEntry[]
  proxy: SystemProxy | null
}

export type CheckResult = { kind: 'report'; report: Report } | { kind: 'not-found'; notFound: NotFound }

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

function listAddresses(addresses: readonly string[]): string {
  const shown = addresses.slice(0, MAX_ADDRESSES_IN_TITLE)
  const more = addresses.length - shown.length
  return `${shown.join(', ')}${more > 0 ? ` +${more} more` : ''}`
}

/** Browsers that follow the system proxy send sites there, not along the routes shown. */
function proxyRow(proxy: SystemProxy | null): Row[] {
  if (!proxy) return []
  const what = proxy.server
    ? `System proxy is on: ${proxy.server}`
    : `Proxy auto-config is set: ${proxy.pac}`
  return [
    copyRow(
      {
        id: 'proxy',
        title: what,
        subtitle:
          'Browsers that follow the system settings send sites to the proxy, which looks up the name and picks the way itself. The steps below are the path without it.',
        iconHint: 'triangle-alert',
        group: 'Result'
      },
      proxy.server ?? proxy.pac ?? ''
    )
  ]
}

/** "answered 10.1.2.3" / "jira.corp.example: no such name" for a server asked directly. */
function directAnswer(a: ServerAnswer): string {
  return a.addresses.length > 0
    ? `answered ${a.name} → ${listAddresses(a.addresses)}`
    : `${a.name}: ${a.reason ?? 'no answer'}`
}

/** DNS rows, numbered in the system's order, with what each server said when asked directly. */
function dnsRows(dns: readonly DnsEntry[], asked: readonly ServerAnswer[], group: string): Row[] {
  return dns.map((d, n) => {
    const way = dnsWay(d)
    const servers = d.servers.map((s) => s.address).join(', ')
    const order = n === 0 ? 'Asked first' : "Asked only if the ones above don't answer"
    const said = d.servers
      .map((s) => asked.find((a) => a.server.address === s.address && a.configuredOn === d.configuredOn))
      .filter((a): a is ServerAnswer => !!a)
      .map((a) => (d.servers.length > 1 ? `${a.server.address} ${directAnswer(a)}` : directAnswer(a)))
    return copyRow(
      {
        id: `dns:${n}`,
        title: `${n + 1} · ${d.configuredOn ? `${d.configuredOn}: ` : ''}${servers}`,
        subtitle: [order, way.text, ...said].join(' · '),
        iconHint: 'server',
        badge: way.mark,
        group
      },
      d.servers.map((s) => s.address).join('\n')
    )
  })
}

/** Where the addresses came from: the system resolver, or a server asked directly. */
function lookupRow(report: Report, group: string): Row {
  const { target, resolution } = report
  const addresses = report.routes.map((r) => r.address)
  const answeredBy = resolution?.answeredBy
  if (answeredBy) {
    const where = `${answeredBy.configuredOn ? `${answeredBy.configuredOn} DNS ` : 'DNS '}${answeredBy.server.address}`
    return copyRow(
      {
        id: 'lookup',
        title: `${answeredBy.name} → ${listAddresses(addresses)}`,
        subtitle: `The system resolver gave nothing (${resolution?.systemError ?? 'no answer'}), so the servers below were asked directly: ${where} answered.`,
        iconHint: 'info',
        group
      },
      addresses.join('\n')
    )
  }
  const suffixes = resolution?.suffixes ?? []
  const subtitle =
    target.short && suffixes.length > 0
      ? `The system resolver's answer for the short name, completed with the search suffixes (${suffixes.join(', ')}). It asks the servers below in this order.`
      : "The system resolver's answer. It asks the servers below in this order and takes the first reply."
  return copyRow(
    { id: 'lookup', title: `${target.host} → ${listAddresses(addresses)}`, subtitle, iconHint: 'info', group },
    addresses.join('\n')
  )
}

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
  const resultRows = [
    copyRow(
      { id: 'summary', title, subtitle, iconHint: summaryIcon, group: 'Result' },
      reportText(report)
    ),
    ...proxyRow(report.proxy)
  ]

  const dnsGroup = target.isAddress ? 'DNS servers · not used for an IP' : 'Step 1 · DNS: name → addresses'
  const lookup = target.isAddress ? [] : [lookupRow(report, dnsGroup)]
  const servers = dnsRows(report.dns, report.resolution?.asked ?? [], dnsGroup)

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
    ? [...resultRows, ...routeRows, ...servers]
    : [...resultRows, ...lookup, ...servers, ...routeRows]
}

/** Rows for a name nothing resolves: why, from the system and from every server. */
export function notFoundRows(nf: NotFound): Row[] {
  const { target, systemError, asked, suffixes } = nf
  const how =
    target.short && suffixes.length > 0
      ? ` with the search suffixes (${suffixes.join(', ')})`
      : target.short
        ? ' (no search suffixes are set, so a short name can only come from the hosts file or the local network)'
        : ''
  const lines = [
    `${target.host}: name not found`,
    `System resolver: ${systemError}.`,
    ...asked.map((a) => `${a.configuredOn ?? 'DNS'} ${a.server.address} [${routeMark(a.server)}]: ${directAnswer(a)}`)
  ]
  return [
    copyRow(
      {
        id: 'summary',
        title: `${target.host}: name not found`,
        subtitle: `The system resolver: ${systemError}. Every DNS server was then asked directly${how}; the reason each gave is below.`,
        iconHint: 'circle-x',
        group: 'Result'
      },
      lines.join('\n')
    ),
    ...proxyRow(nf.proxy),
    ...dnsRows(nf.dns, asked, 'DNS servers, asked directly')
  ]
}

export async function check(target: Target, probe: NetworkProbe): Promise<CheckResult> {
  // DNS servers and the proxy are the extras; a failure reading them must
  // not hide the verdict.
  const dnsPromise = probe.dns().catch((err) => {
    console.warn('[route-check] reading DNS servers failed:', err)
    return [] as DnsEntry[]
  })
  const proxyPromise = probe.proxy().catch(() => null)

  let resolution: Report['resolution']
  let addresses: string[]
  if (target.isAddress) {
    addresses = [target.host]
  } else {
    try {
      resolution = await resolveName(
        target.host,
        target.short,
        () => dnsPromise,
        () => probe.searchSuffixes()
      )
      addresses = resolution.addresses
    } catch (err) {
      if (!(err instanceof ResolveFailure)) throw err
      return {
        kind: 'not-found',
        notFound: {
          target,
          systemError: err.systemError,
          asked: err.asked,
          suffixes: err.suffixes,
          dns: await dnsPromise,
          proxy: await proxyPromise
        }
      }
    }
  }
  const [routes, vpnUp, dns, proxy] = await Promise.all([
    probe.routes(addresses),
    probe.vpnUp(),
    dnsPromise,
    proxyPromise
  ])
  return {
    kind: 'report',
    report: { target, routes, verdict: verdictOf(routes), vpnUp, dns, resolution, proxy }
  }
}
