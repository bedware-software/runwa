/**
 * macOS: whether closing a window of Runwa should hand focus back to the
 * window under it. When the last window of an app closes, macOS makes the
 * next app active but focuses none of its windows: the menu bar names it and
 * typing goes nowhere. So Runwa focuses that window itself — after Esc, the
 * close button or Space+Q alike — but only when the closed window had focus
 * (closing it changed nothing for the user otherwise), the app isn't
 * quitting, and no other window of Runwa is left to take the focus.
 */
export function shouldHandFocusBack(state: {
  platform: NodeJS.Platform
  hadFocus: boolean
  quitting: boolean
  ownWindowLeft: boolean
}): boolean {
  return (
    state.platform === 'darwin' && state.hadFocus && !state.quitting && !state.ownWindowLeft
  )
}
