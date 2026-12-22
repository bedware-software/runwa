export interface FinderWindowCandidate {
  id: string
  title: string
  executablePath?: string
}

/** `shown` also covers a window on another Space. */
export type WindowVisibility = 'shown' | 'minimized' | 'hidden'

export const FINDER_APP_PATH = '/System/Library/CoreServices/Finder.app'

/**
 * The Finder window that picking Finder should lead to, or null when it has
 * none. A window on the Space in view wins, topmost first; then the most
 * recently used one on any other Space; a minimized window only when there is
 * nothing else.
 *
 * Finder also owns surfaces that are not windows. The desktop itself and the
 * thin strips are gone from `all` already (window layer and size); what is
 * left of them has no title, while a real Finder window always has one.
 * Titles read blank without the Screen Recording permission, so they only
 * count when `titlesReadable`.
 */
export function pickFinderWindow<T extends FinderWindowCandidate>(input: {
  /** Windows of every Space, system surfaces dropped, most recent first. */
  all: T[]
  /** Ids of the windows on the Space in view, front to back. */
  currentSpaceIds: string[]
  titlesReadable: boolean
  visibilityOf: (id: string) => WindowVisibility
}): { window: T; visibility: WindowVisibility } | null {
  const windows = input.all.filter(
    (w) =>
      w.executablePath === FINDER_APP_PATH &&
      (!input.titlesReadable || w.title.trim().length > 0)
  )

  for (const id of input.currentSpaceIds) {
    const window = windows.find((w) => w.id === id)
    if (window) return { window, visibility: 'shown' }
  }

  const rest = windows.map((window) => ({ window, visibility: input.visibilityOf(window.id) }))
  return rest.find((w) => w.visibility !== 'minimized') ?? rest[0] ?? null
}
