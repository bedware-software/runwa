// How two machines' copies are joined the first time one of them meets the other's in the sync
// folder (engine.ts, SyncAdapter.join). Every rule keeps everything local and adds what only the
// other copy has, so joining a folder never loses anything. No Electron imports: tests load it.

type Entry = Record<string, unknown>

function isEntry(value: unknown): value is Entry {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** User commands: ours, then the other copy's commands we don't have — the same id, or the
 *  same name for the same app, counts as the same command. The store's sanitising drops an
 *  alias that clashes. */
export function joinUserCommands(local: unknown, remote: unknown): unknown[] {
  const mine = Array.isArray(local) ? local.filter(isEntry) : []
  const theirs = Array.isArray(remote) ? remote.filter(isEntry) : []
  const ids = new Set(mine.map((c) => String(c.id ?? '')))
  const names = new Set(mine.map(nameKey))
  const out: unknown[] = [...mine]
  for (const command of theirs) {
    const id = String(command.id ?? '')
    const key = nameKey(command)
    if ((id && ids.has(id)) || names.has(key)) continue
    ids.add(id)
    names.add(key)
    out.push(command)
  }
  return out
}

function nameKey(command: Entry): string {
  const scope = typeof command.appScope === 'string' ? command.appScope.trim().toLowerCase() : ''
  const name = typeof command.name === 'string' ? command.name.trim().toLowerCase() : ''
  return `${scope}\u0000${name}`
}

/** Hotstrings: our rules text, plus the other copy's rule lines we don't have, appended under
 *  a comment. Comments and blank lines of the other copy are left out. */
export function joinHotstrings(local: unknown, remote: unknown): string | null {
  const mine = typeof local === 'string' ? local : null
  const theirs = typeof remote === 'string' ? remote : null
  if (mine === null) return theirs
  if (theirs === null) return mine
  const have = new Set(mine.split(/\r?\n/).map((line) => line.trim()))
  const missing = theirs
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !have.has(line))
  const unique = [...new Set(missing)]
  if (unique.length === 0) return mine
  const base = mine.replace(/\s*$/, '')
  return `${base}\n\n# Added from another computer when Cloud Sync joined them:\n${unique.join('\n')}\n`
}

/** Module settings: ours as they are, with modules only the other copy has, and aliases we
 *  lack added to the modules we share. */
export function joinModules(local: unknown, remote: unknown): Record<string, unknown> {
  const mine = isEntry(local) ? local : {}
  const theirs = isEntry(remote) ? remote : {}
  const out: Record<string, unknown> = { ...mine }
  for (const [id, mod] of Object.entries(theirs)) {
    const own = mine[id]
    if (!isEntry(own)) {
      out[id] = mod
      continue
    }
    if (isEntry(mod) && isEntry(mod.aliases)) {
      const aliases = { ...mod.aliases, ...(isEntry(own.aliases) ? own.aliases : {}) }
      out[id] = { ...own, aliases }
    }
  }
  return out
}
