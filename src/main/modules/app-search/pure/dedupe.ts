/**
 * Name-collision rules for the app index. Kept free of Electron imports so
 * the rules can be tested with plain `node --test`. The package.json next to
 * this file tells that Node these files are ES modules; it lives in this
 * folder only, since it also makes the bundler import CommonJS packages the
 * way Node does, and the rest of app-search imports fuse.js.
 */

/** The fields of `AppEntry` these rules look at. */
export interface DedupeEntry {
  id: string
  name: string
  filePath?: string
  uwpAppId?: string
  /**
   * Ids of the entries this one absorbed when their names collided. An
   * alias saved against any of them still belongs to this app — the id the
   * index keeps can change when an app is reinstalled another way.
   */
  mergedIds?: string[]
}

/**
 * Dedupe by case-insensitive name. On a collision between a file entry
 * (.lnk / .exe / .app) and a Store/UWP entry, the file entry wins — its
 * icon and launch path are the ones the user sees in Explorer — unless it
 * is a packaged-app shortcut: a .lnk with no filesystem target that only
 * points at the package's AUMID. MSIX installers (Claude since 2026-12)
 * drop such a shortcut into the Start Menu. It launches through the shell
 * namespace and `getFileIcon` returns the blank shortcut glyph for it, so
 * the UWP entry, which carries the package logo and the AUMID, is the
 * better one to keep.
 */
export function dedupeByName<T extends DedupeEntry>(
  apps: T[],
  isPackagedShortcut: (filePath: string) => boolean
): T[] {
  const seen = new Map<string, T>()
  for (const a of apps) {
    const key = a.name.toLowerCase()
    const existing = seen.get(key)
    if (!existing) {
      seen.set(key, a)
      continue
    }
    const keep = preferred(existing, a, isPackagedShortcut)
    const drop = keep === existing ? a : existing
    seen.set(key, {
      ...keep,
      mergedIds: [...(keep.mergedIds ?? []), drop.id, ...(drop.mergedIds ?? [])]
    })
  }
  return [...seen.values()]
}

function preferred<T extends DedupeEntry>(
  existing: T,
  incoming: T,
  isPackagedShortcut: (filePath: string) => boolean
): T {
  const fileOf = (e: T): string | undefined => (e.uwpAppId ? undefined : e.filePath)
  const existingFile = fileOf(existing)
  const incomingFile = fileOf(incoming)
  if (!existingFile && incomingFile && existing.uwpAppId) {
    return isPackagedShortcut(incomingFile) ? existing : incoming
  }
  if (existingFile && !incomingFile && incoming.uwpAppId) {
    return isPackagedShortcut(existingFile) ? incoming : existing
  }
  if (!existing.filePath && incoming.filePath) return incoming
  return existing
}

/**
 * The alias for an entry: the one saved against its own id, else one saved
 * against an entry it absorbed in `dedupeByName`.
 */
export function aliasFor(entry: DedupeEntry, aliases: Record<string, string>): string | undefined {
  const own = aliases[entry.id]
  if (own) return own
  for (const id of entry.mergedIds ?? []) {
    const merged = aliases[id]
    if (merged) return merged
  }
  return undefined
}
