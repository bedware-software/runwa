import Fuse from 'fuse.js'
import type { ModuleConfigValue, ModuleManifest, PaletteItem } from '@shared/types'
import { MAX_RESULTS, type PaletteModule } from '../types'
import {
  enumerateApps,
  invalidateAppCache,
  type AppEntry,
  type EnumerateOptions
} from './enumerator'
import { launchApp } from './launcher'
import { tryFocusRunningInstance } from './focus-running'
import { tryGoToFinderWindow } from './focus-finder'
import { getIconDataUrlSync, warmIconCache } from '../../icon-cache'
import { fuzzyScore } from '../../fuzzy-match'
import { aliasFor } from './pure/dedupe'

const MANIFEST: ModuleManifest = {
  id: 'app-search',
  name: 'App Search',
  icon: 'rocket',
  kind: 'search',
  description: 'Launch installed applications. Indexes Start Menu (Windows) / Applications (macOS), plus Store apps and optional extra locations.',
  defaultEnabled: true,
  supportsDirectLaunch: true,
  defaultDirectLaunchHotkey: 'Ctrl+Alt+Super+A',
  configFields: [
    {
      key: 'includeStartMenu',
      type: 'checkbox',
      label: 'Start Menu apps',
      description:
        'Windows: User and system Start Menu shortcuts. macOS: `.app` bundles under `/Applications`, `/System/Applications` (including Utilities and System Settings), and `~/Applications`.',
      defaultValue: true
    },
    {
      key: 'hideHelperApps',
      type: 'checkbox',
      os: 'macos',
      label: 'Hide helper apps',
      description:
        'Hide `.app` bundles whose name starts with a dot (e.g. `.Karabiner-VirtualHIDDevice-Manager`). These are system helpers macOS hides from Finder and Spotlight by default — usually not what you want to launch.',
      defaultValue: true
    },
    {
      key: 'includeUwp',
      type: 'checkbox',
      os: 'windows',
      label: 'Store / UWP apps',
      description:
        'Apps registered with Windows AppX / Microsoft Store (Calculator, Settings, PWAs, etc.) that aren\'t plain shortcuts.',
      defaultValue: true
    },
    {
      key: 'includeDesktop',
      type: 'checkbox',
      os: 'windows',
      label: 'Desktop shortcuts',
      description:
        'User and Public Desktop shortcuts. Often duplicates Start Menu entries — on by the user\'s request only.',
      defaultValue: false
    },
    {
      key: 'customPaths',
      type: 'text',
      label: 'Additional folders',
      description:
        'One folder per line. Walked recursively (up to three levels) for executables / shortcuts / .app bundles. Useful for portable apps outside the Start Menu.',
      multiline: true,
      defaultValue: '',
      placeholder: 'D:\\Portable\\Apps'
    },
    {
      key: 'aliasMode',
      type: 'radio',
      label: 'Alias match behavior',
      description:
        'Aliases are set per-app from the Ctrl+K context menu. When the typed query exactly matches one:',
      defaultValue: 'launch',
      options: [
        {
          value: 'launch',
          label: 'Run on match'
        },
        {
          value: 'prioritize',
          label: 'Prioritize in results'
        }
      ]
    }
  ]
}

interface LaunchAction {
  entryId: string
  /**
   * Set by the renderer when the user pressed Alt+Enter: skip the
   * focus-running-instance pass and always spawn a fresh instance.
   * Absent on the items search() produces — it's spliced into a clone
   * of the action at execute time.
   */
  newInstance?: boolean
}

function isLaunchAction(a: unknown): a is LaunchAction {
  return (
    typeof a === 'object' &&
    a !== null &&
    'entryId' in a &&
    typeof (a as { entryId: unknown }).entryId === 'string'
  )
}

function parseCustomPaths(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function enumerateOptions(
  config: Record<string, ModuleConfigValue>
): EnumerateOptions {
  return {
    includeStartMenu: config.includeStartMenu !== false,
    includeUwp: config.includeUwp !== false,
    includeDesktop: config.includeDesktop === true,
    includeHidden: config.hideHelperApps === false,
    customPaths: parseCustomPaths(config.customPaths)
  }
}

/** Icons per batch when warming in the background — see `warmIconCache`. */
const PREWARM_ICON_BATCH = 16

/**
 * First app whose stored alias exactly matches the (normalised) query.
 * Aliases are stored lowercased by the main-process setter, so a simple
 * equality check is enough here.
 */
function findExactAliasMatch(
  apps: AppEntry[],
  aliases: Record<string, string>,
  normalisedQuery: string
): AppEntry | undefined {
  if (!normalisedQuery) return undefined
  for (const a of apps) {
    const alias = aliasFor(a, aliases)
    if (alias && alias === normalisedQuery) return a
  }
  return undefined
}

export function createAppSearchModule(): PaletteModule {
  // Every enumeration call caches internally; this map is a process-wide
  // lookup so `execute()` can find the entry by id without re-enumerating.
  const entriesById = new Map<string, AppEntry>()
  // Ids the user marked "run as administrator". Refreshed on every search
  // from the context, for the same reason `entriesById` is: `execute()` gets
  // an item, not a context, and a search always precedes an execute.
  let elevatedIds = new Set<string>()

  const toItem = (
    entry: AppEntry,
    score: number,
    alias?: string,
    autoExecute = false
  ): Omit<PaletteItem, 'moduleId'> => ({
    id: entry.id,
    title: entry.name,
    subtitle: entry.uwpAppId ? 'Store app' : entry.filePath,
    // Icon resolution, in priority order:
    //  1. `iconPath` when set — UWP entries resolve their
    //     `Square44x44Logo.*.png` at enumeration time, and icon-cache routes
    //     plain PNGs through `nativeImage.createFromPath`.
    //  2. `filePath` — Start-Menu .lnk / .exe / .url / .appref-ms on Windows,
    //     `.app` bundles on macOS.
    //  3. Lucide `rocket` glyph fallback — either UWP entry with no Assets
    //     folder match, or Win32 path that getFileIcon couldn't resolve.
    iconHint:
      getIconDataUrlSync(entry.iconPath ?? entry.filePath) ?? 'rocket',
    // Ctrl+K context menu's "Show in file explorer" target. Only Win32
    // entries carry a usable filesystem path; UWP entries are addressed by
    // AUMID and have no stable folder to open, so we leave revealPath
    // undefined for them (the menu hotkey then becomes a no-op per row).
    revealPath: entry.filePath,
    // Marker for apps the user opted into an elevated launch for. Everything
    // else runwa starts runs as the plain interactive user, so the marked
    // rows are the exception worth showing — same reasoning as the window
    // switcher's fullscreen-bypass badge.
    ...(elevatedIds.has(entry.id)
      ? {
          iconBadge: 'shield',
          iconTooltip: 'Runwa launches this app as administrator'
        }
      : {}),
    alias,
    autoExecute: autoExecute || undefined,
    actionKind: 'launch-app',
    action: { entryId: entry.id } satisfies LaunchAction,
    score
  })

  return {
    manifest: MANIFEST,

    async search(query, signal, context) {
      if (signal.aborted) return []

      const aliasMode =
        context.config.aliasMode === 'prioritize' ? 'prioritize' : 'launch'

      const apps = await enumerateApps(enumerateOptions(context.config))
      if (signal.aborted) return []

      // Refresh the id→entry map for execute().
      entriesById.clear()
      for (const a of apps) entriesById.set(a.id, a)
      elevatedIds = new Set(context.elevated ?? [])

      const aliases = context.aliases ?? {}
      const trimmed = query.trim()
      const normalisedQuery = trimmed.toLowerCase()

      // Empty query: alphabetical full list, alias chip rendered where
      // the user set one so they can double-check their mappings.
      if (trimmed === '') {
        await warmIconCache(apps.map((a) => a.iconPath ?? a.filePath))
        if (signal.aborted) return []
        return apps.map((a, i) => toItem(a, i / 10000, aliasFor(a, aliases)))
      }

      // Exact alias match short-circuits when the user opted into
      // `launch` mode — return a single autoExecute item and skip the
      // fuzzy pass entirely. In `prioritize` mode we still run the
      // fuzzy search but bump the matching entry to the top below.
      const exactAliasEntry = findExactAliasMatch(apps, aliases, normalisedQuery)
      if (exactAliasEntry && aliasMode === 'launch') {
        await warmIconCache([exactAliasEntry.iconPath ?? exactAliasEntry.filePath])
        if (signal.aborted) return []
        return [toItem(exactAliasEntry, -1, aliasFor(exactAliasEntry, aliases), true)]
      }

      // Ranking pass. `fuzzyScore` is the launcher matcher: it scores where
      // the typed characters landed, so a word-start hit beats a mid-word one
      // and "vpn on" / "vpnon" both settle on "Corp VPN - On" rather than
      // tying with "- Off" the way a plain edit-distance pass did. Aliases
      // are scored against the same query and the better of the two wins —
      // a partial alias hit ("ch" → chrome) still surfaces the app, while an
      // exact one already short-circuited above.
      let matches: Array<{ entry: AppEntry; score: number }> = []
      for (const a of apps) {
        const alias = aliasFor(a, aliases)
        const byName = fuzzyScore(trimmed, a.name)
        const byAlias = alias ? fuzzyScore(trimmed, alias) : null
        const score =
          byName === null
            ? byAlias
            : byAlias === null
              ? byName
              : Math.min(byName, byAlias)
        if (score !== null) matches.push({ entry: a, score })
      }

      // Nothing lined up character-for-character — fall back to Fuse's
      // edit-distance search, which is the only pass that tolerates a typo
      // ("chorme"). It only ever runs on a query that found no real match,
      // so its looseness can't outrank an exact one.
      if (matches.length === 0) {
        const fuse = new Fuse(
          apps.map((a) => ({ entry: a, name: a.name, alias: aliasFor(a, aliases) ?? '' })),
          {
            keys: [
              { name: 'name', weight: 0.7 },
              { name: 'alias', weight: 0.3 }
            ],
            includeScore: true,
            threshold: 0.4,
            ignoreLocation: true
          }
        )
        matches = fuse
          .search(trimmed)
          .map((r) => ({ entry: r.item.entry, score: r.score ?? 1 }))
      }

      matches.sort((a, b) => a.score - b.score)
      // Subsequence matching casts a wider net than a substring pass, so a
      // loose query can match most of the list. Only the rows that survive
      // the registry's cap are worth an icon lookup.
      matches.length = Math.min(matches.length, MAX_RESULTS)
      if (signal.aborted) return []

      // Prioritize mode: lift the exact-alias entry to score -1 (above
      // any fuzzy hit). The matcher may not have ranked it at all — an
      // alias needn't resemble the app's name — so re-insert rather than
      // only re-sort, and the alias always wins against similar names.
      if (exactAliasEntry && aliasMode === 'prioritize') {
        const idx = matches.findIndex((m) => m.entry.id === exactAliasEntry.id)
        if (idx >= 0) matches.splice(idx, 1)
        matches = [{ entry: exactAliasEntry, score: -1 }, ...matches]
      }

      await warmIconCache(
        matches.map((r) => r.entry.iconPath ?? r.entry.filePath)
      )
      if (signal.aborted) return []

      return matches.map((r) => toItem(r.entry, r.score, aliasFor(r.entry, aliases)))
    },

    async execute(item) {
      if (item.actionKind !== 'launch-app' || !isLaunchAction(item.action)) {
        console.warn('[app-search] invalid action', item)
        return { dismissPalette: false }
      }
      const entry = entriesById.get(item.action.entryId)
      if (!entry) {
        // Stale item from a previous enumeration run — drop the cache so
        // the next search picks up a fresh snapshot.
        invalidateAppCache()
        return { dismissPalette: false }
      }
      // macOS-like default (Windows only inside the helper): plain Enter on
      // an already-running app focuses its window — switching virtual
      // desktop when it lives on another one — instead of spawning a second
      // instance. Alt+Enter sets `newInstance` and goes straight to a fresh
      // launch, which was the old unconditional behavior.
      if (item.action.newInstance !== true && tryFocusRunningInstance(entry)) {
        return { dismissPalette: true }
      }
      // macOS: Finder is the one app that activating doesn't lead to its
      // window on another Space. The palette is hidden inside already.
      if (item.action.newInstance !== true && tryGoToFinderWindow(entry)) {
        return { dismissPalette: false }
      }
      const ok = await launchApp(entry, { asAdmin: elevatedIds.has(entry.id) })
      if (!ok) invalidateAppCache()
      return { dismissPalette: ok }
    },

    // Hotkey-driven actions. The palette's Ctrl+R handler (only wired while
    // app-search is the active scope) dispatches `rescan` here — invalidates
    // the enumeration cache so the subsequent automatic re-search picks up
    // newly-installed apps without waiting for a process restart.
    async onAction(key) {
      if (key === 'rescan') invalidateAppCache()
    },

    // Startup prewarm. After a reboot the first search used to pay for the
    // whole index while the palette sat empty — Get-AppxPackage on a cold
    // machine, the Start Menu walk, then an icon per app — measured at
    // several seconds. Doing it here, while runwa idles in the tray, turns
    // the first open into a cache hit. Every icon is warmed, not just the
    // first page: the empty-query list shows them all.
    async prewarm(config) {
      const startedAt = Date.now()
      const apps = await enumerateApps(enumerateOptions(config))
      const enumeratedAt = Date.now()
      await warmIconCache(
        apps.map((a) => a.iconPath ?? a.filePath),
        { batchSize: PREWARM_ICON_BATCH }
      )
      console.log(
        `[app-search] prewarm: ${apps.length} apps indexed in ${enumeratedAt - startedAt} ms, ` +
          `icons warmed in ${Date.now() - enumeratedAt} ms`
      )
    }
  }
}
