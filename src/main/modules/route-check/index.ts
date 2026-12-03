import { clipboard } from 'electron'
import type { ModuleManifest } from '@shared/types'
import { ROUTE_CHECK_ID } from '@shared/route-check'
import type { PaletteModule } from '../types'
import { notifications } from '../notifications/service'
import { createProbe } from './probe'
import { parseTarget } from './report'
import { check, hintRow, notFoundRows, rowsFor, type CheckResult, type CopyAction } from './check'

/**
 * Route Check — type a site or an IP, see whether the system sends its
 * traffic through the VPN or past it. For split tunnelling by site lists
 * (AmneziaVPN and the like), where a site that "loads strangely" is often
 * one whose addresses are only partly in the list.
 *
 * The name goes through the system resolver, the same one apps use unless
 * they bring their own DNS (a browser's Secure DNS), and each address is
 * looked up in the system routing table. Per-app split tunnelling is
 * invisible there: this shows the system's path, not one app's.
 */

const MANIFEST: ModuleManifest = {
  id: ROUTE_CHECK_ID,
  name: 'Route Check',
  icon: 'route',
  kind: 'search',
  description:
    'Shows whether traffic to a site or IP address goes through the VPN or directly, address by address, and which DNS servers are set. Reads the system routing table, so it shows the path of the whole system: per-app split tunnelling, and browsers that use their own Secure DNS, are not visible to it.',
  defaultEnabled: true,
  supportsDirectLaunch: true
}

/** Wait after the last keystroke before resolving, so half-typed names stay off DNS. */
const TYPING_PAUSE_MS = 350

function isCopyAction(a: unknown): a is CopyAction {
  if (typeof a !== 'object' || a === null) return false
  const x = a as { kind?: unknown; text?: unknown }
  return x.kind === 'copy' && typeof x.text === 'string' && x.text.length <= 16384
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t)
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      },
      { once: true }
    )
  })
}

export function createRouteCheckModule(): PaletteModule {
  const probe = createProbe()

  return {
    manifest: MANIFEST,

    async search(query, signal) {
      if (!probe) {
        return [
          hintRow(
            'unsupported',
            'Route Check works on Windows and macOS only',
            'This system has no route lookup Route Check knows how to read.',
            'circle-x'
          )
        ]
      }
      if (!query.trim()) {
        return [
          hintRow(
            'hint',
            'Type a site or an IP address',
            'For example youtube.com, https://example.org/page, 8.8.8.8, or a short intranet name such as jira. Enter copies a row.'
          )
        ]
      }
      const target = parseTarget(query)
      if (!target) {
        return [
          hintRow(
            'incomplete',
            'Keep typing a domain or IP address',
            'A full domain ends in a top-level part, like example.com. A short intranet name such as jira works too.'
          )
        ]
      }

      await sleep(TYPING_PAUSE_MS, signal)

      let result: CheckResult
      try {
        result = await check(target, probe)
      } catch (err) {
        if (signal.aborted) return []
        console.warn('[route-check] check failed:', err)
        return [
          hintRow(
            'error',
            `${target.host}: check failed`,
            err instanceof Error ? err.message : String(err),
            'circle-x'
          )
        ]
      }
      if (signal.aborted) return []
      const rows = result.kind === 'report' ? rowsFor(result.report) : notFoundRows(result.notFound)
      // Keep the rows in the order built: result, DNS, routes.
      return rows.map((row, n) => ({ ...row, score: n }))
    },

    async execute(item) {
      if (item.actionKind !== 'copy' || !isCopyAction(item.action)) {
        return { dismissPalette: false }
      }
      clipboard.writeText(item.action.text)
      notifications.showBriefly({
        source: `${ROUTE_CHECK_ID}:copy`,
        title: 'Route Check',
        message: item.id === 'summary' ? 'Report copied.' : 'Copied.'
      })
      return { dismissPalette: true }
    }
  }
}
