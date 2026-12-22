/** The part of `BrowserWindow` the close needs. */
export interface ClosableWindow {
  isDestroyed(): boolean
  isVisible(): boolean
  close(): void
  once(event: 'closed', listener: () => void): unknown
}

/**
 * `close_window` rule (Space+Q): close the window that has focus, and only it.
 *
 * Runwa's own windows are handled here, on the main thread: an Accessibility
 * call to our own process off it crashes AppKit, and the palette is a
 * non-activating panel, so the native side sees the app under it as
 * frontmost. Order matters for that reason:
 *
 *   1. the palette is open → hide it, as Esc does;
 *   2. a window of Runwa has focus → close it, as its close button does, and
 *      once it is gone hand focus back (`refocusAfterOwnClose`): macOS leaves
 *      the app under it named in the menu bar with no window in focus;
 *   3. otherwise → the native close of another app's focused window, which
 *      closes nothing when it can't tell which window that is.
 *
 * Resolves to one line for the log.
 */
export async function closeFocusedWindow(options: {
  paletteOpen: () => boolean
  hidePalette: () => void
  focusedOwnWindow: () => ClosableWindow | null
  refocusAfterOwnClose: () => void
  closeForeign: () => Promise<string>
}): Promise<string> {
  if (options.paletteOpen()) {
    options.hidePalette()
    return 'hid the palette'
  }
  const own = options.focusedOwnWindow()
  if (own && !own.isDestroyed() && own.isVisible()) {
    // Only once it is really gone: the window may still refuse to close.
    own.once('closed', options.refocusAfterOwnClose)
    own.close()
    return "closed Runwa's own window"
  }
  return options.closeForeign()
}
