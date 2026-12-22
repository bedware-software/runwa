import { spawn } from 'child_process'
import os from 'os'
import type { AppEntry } from './enumerator'
import { FINDER_APP_PATH, pickFinderWindow, type WindowVisibility } from './pure/finder-window'
import {
  focusWindowAsync,
  getWindowVisibility,
  invalidateCache,
  isScreenRecordingGranted,
  listWindowsCached,
  unminimizeWindowAsync
} from '../window-switcher/native'
import { recordSwitcherFocus, sortByRecency } from '../window-switcher/recency'
import { paletteWindow } from '../../palette-window'

/**
 * macOS: go to Finder's window instead of only activating Finder.
 *
 * For any other app `open Foo.app` is enough: LaunchServices activates it and
 * macOS moves to the Space its window is on. Finder draws the desktop, which
 * is on every Space, so macOS has nowhere to go: the menu bar says "Finder"
 * and no window comes up. Here we pick the window ourselves and focus it the
 * way Window Switcher does.
 *
 * Returns false when `entry` isn't Finder or its windows can't be listed; the
 * caller then launches it as any other app. On true the palette is hidden
 * already: it is visible on all Spaces and would ride along otherwise.
 */
export function tryGoToFinderWindow(entry: AppEntry): boolean {
  if (process.platform !== 'darwin' || entry.filePath !== FINDER_APP_PATH) return false

  let target: ReturnType<typeof pickFinderWindow>
  try {
    // The palette may have cached the list just before a window was closed.
    invalidateCache()
    target = pickFinderWindow({
      all: sortByRecency(listWindowsCached(false, true)),
      currentSpaceIds: listWindowsCached(true, true).map((w) => w.id),
      titlesReadable: isScreenRecordingGranted(),
      visibilityOf: getWindowVisibility
    })
  } catch (err) {
    console.warn('[app-search] listing Finder windows failed', err)
    return false
  }

  paletteWindow.hide()

  if (!target) {
    void openPath(os.homedir())
    return true
  }

  const { id } = target.window
  const focus = bringForward(id, target.visibility)
  recordSwitcherFocus(id, focus)
  focus
    .then((ok) => {
      if (ok) return
      // Closed since the listing, or no Accessibility permission to bring it
      // out of the Dock. A folder window beats an empty focus.
      invalidateCache()
      return openPath(os.homedir())
    })
    .catch((err) => console.warn('[app-search] focusing Finder failed', err))
  return true
}

async function bringForward(id: string, visibility: WindowVisibility): Promise<boolean> {
  if (visibility === 'minimized' && !(await unminimizeWindowAsync(id))) return false
  // Hidden with Cmd+H: activating Finder brings its windows back.
  if (visibility === 'hidden') await openPath(FINDER_APP_PATH)
  return focusWindowAsync(id)
}

/** `open <target>`; resolves when the request is delivered, never rejects. */
function openPath(target: string): Promise<void> {
  return new Promise((resolve) => {
    const proc = spawn('/usr/bin/open', [target], { stdio: 'ignore' })
    proc.once('error', (err) => {
      console.warn('[app-search] open failed for Finder:', err)
      resolve()
    })
    proc.once('exit', (code) => {
      if (code !== 0) console.warn(`[app-search] open exited with ${code} for Finder`)
      resolve()
    })
  })
}
