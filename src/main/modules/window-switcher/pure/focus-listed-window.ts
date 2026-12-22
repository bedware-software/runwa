/** The part of `BrowserWindow` a focus needs. */
export interface OwnWindow {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
}

/**
 * How long a focus of our own window counts as running. `show()` returns at
 * once, while the activation and Space-change notifications it causes come
 * later; the recency record ignores them only while the focus is running.
 * As long as the native focus waits out a Space switch (250 + 150 ms).
 */
export const OWN_FOCUS_SETTLE_MS = 400

/** macOS window ids are `${pid}:${cgWindowId}`. */
export function isOwnWindowId(id: string, ownPid: number): boolean {
  return id.startsWith(`${ownPid}:`)
}

/**
 * macOS: focus a window from the switcher's list. A window of another process
 * goes to `focusNative`, which works off the main thread. Runwa's own window
 * must not: an accessibility call to one's own process is served on the
 * calling thread, so the raise reached AppKit from a worker thread and
 * crashed the app. Electron focuses it here, on the main thread.
 *
 * Resolves to false when the window is gone.
 */
export async function focusListedWindow(
  id: string,
  options: {
    ownPid: number
    getOwnWindow: () => OwnWindow | null
    focusNative: (id: string) => Promise<boolean>
    settleMs?: number
  }
): Promise<boolean> {
  if (!isOwnWindowId(id, options.ownPid)) return options.focusNative(id)

  const win = options.getOwnWindow()
  if (!win || win.isDestroyed()) return false
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  return new Promise((resolve) => {
    setTimeout(() => resolve(!win.isDestroyed()), options.settleMs ?? OWN_FOCUS_SETTLE_MS)
  })
}
