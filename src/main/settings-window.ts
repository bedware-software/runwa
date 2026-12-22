import { app, BrowserWindow, nativeTheme, screen } from 'electron'
import path from 'path'
import { settingsStore } from './settings-store'
import { removeWindowBorder } from './modules/window-switcher/native'
import { handFocusBack } from './focus-back'
import {
  DEFAULT_SETTINGS,
  type LightBackground,
  type Settings,
  type SettingsTabId,
  type SettingsWindowBounds
} from '@shared/types'

// Windows takes the plate (.ico, no macOS tile) for the window and taskbar icon.
const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon.png'
const iconPath = app.isPackaged
  ? path.join(process.resourcesPath, iconFile)
  : path.join(app.getAppPath(), 'resources', iconFile)

const isMac = process.platform === 'darwin'

/**
 * The `--color-card` / `--color-foreground` values of the bedware design
 * system (`surface-1` / `text` in @bedware/ui's tailwind-theme.css) — update
 * by hand when those tokens change. These are what `titleBarOverlay` uses to draw the native
 * min/max/close strip on Windows and Linux — they need to match the toolbar
 * background closely enough that the seam at the overlay edge isn't visible.
 * A 1–2 pixel delta gets absorbed by the `border-b` under the toolbar.
 */
const DARK_CHROME = { bg: '#0e0d0c', fg: '#f4f1e8' }
/** One per light background (the design system's light theme and its steps). */
const LIGHT_CHROME: Record<LightBackground, { bg: string; fg: string }> = {
  white: { bg: '#f5f5f3', fg: '#1a1a18' },
  paper: { bg: '#faf8f2', fg: '#1d1b18' },
  soft: { bg: '#f4f1e8', fg: '#1a1a18' },
  steel: { bg: '#edf0f4', fg: '#171a1f' },
  stone: { bg: '#cfd1d4', fg: '#111111' }
}

/**
 * Height of the Windows min/max/close strip: the 48px title bar
 * (SettingsTitleBar) less its 1px bottom border, so the strip meets the
 * border with no gap and the border runs under the buttons. One value for
 * creating the window and for re-tinting it on a theme change — the re-tint
 * used to pass 48 and covered the border. 46 left a gap that at 150% scaling
 * showed as a pale line over the border.
 */
const OVERLAY_HEIGHT = 47

const DEFAULT_SIZE = { width: 960, height: 640 }
const MIN_SIZE = { width: 720, height: 480 }

/**
 * The bounds the window was last closed with, if they still land on a
 * display (a monitor may be gone since): at least a title bar's worth of the
 * window inside some display's work area.
 */
function restoredBounds(saved: SettingsWindowBounds | undefined): SettingsWindowBounds | null {
  if (!saved) return null
  const { x, y, width, height } = saved
  if (![x, y, width, height].every(Number.isFinite)) return null
  if (width < MIN_SIZE.width || height < MIN_SIZE.height) return null
  const visible = screen.getAllDisplays().some(({ workArea: a }) => {
    const w = Math.min(x + width, a.x + a.width) - Math.max(x, a.x)
    const h = Math.min(y + 48, a.y + a.height) - Math.max(y, a.y)
    return w >= 120 && h >= 24
  })
  return visible ? saved : null
}

function chromeColors(settings: Settings): { bg: string; fg: string } {
  const dark =
    settings.theme === 'system' ? nativeTheme.shouldUseDarkColors : settings.theme === 'dark'
  if (dark) return DARK_CHROME
  return (
    LIGHT_CHROME[settings.lightBackground ?? DEFAULT_SETTINGS.lightBackground] ??
    LIGHT_CHROME.white
  )
}

class SettingsWindow {
  private window: BrowserWindow | null = null
  private offSettingsChange: (() => void) | null = null
  private offNativeThemeChange: (() => void) | null = null

  open(tab?: SettingsTabId): void {
    if (this.window && !this.window.isDestroyed()) {
      this.window.show()
      this.window.focus()
      // Existing window — push the tab over IPC. The renderer's
      // `onOpenSettingsTab` subscription is live by the time we get here
      // (set up on mount, long before any subsequent tray click).
      if (tab) this.sendTab(tab)
      return
    }

    const settings = settingsStore.get()
    const colors = chromeColors(settings)
    const saved = restoredBounds(settings.settingsWindowBounds)

    this.window = new BrowserWindow({
      ...(saved
        ? { x: saved.x, y: saved.y, width: saved.width, height: saved.height }
        : DEFAULT_SIZE),
      minWidth: MIN_SIZE.width,
      minHeight: MIN_SIZE.height,
      show: false,
      icon: iconPath,
      title: `${app.getName()} — Settings`,
      backgroundColor: colors.bg,
      titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
      ...(isMac
        ? { trafficLightPosition: { x: 14, y: 14 } }
        : {
            autoHideMenuBar: true,
            titleBarOverlay: {
              color: colors.bg,
              symbolColor: colors.fg,
              height: OVERLAY_HEIGHT
            }
          }),
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    })
    removeWindowBorder(this.window)

    if (!isMac) {
      this.window.setMenuBarVisibility(false)
    }

    this.window.once('ready-to-show', () => {
      if (saved?.maximized) this.window?.maximize()
      this.window?.show()
    })

    // Size and place are kept from one opening to the next, as the palette's
    // are. Read as the window moves and resizes, written once it has closed:
    // a close from the page (Esc → window.close()) closes it at once, with no
    // 'close' event to read them in. The normal bounds, so a maximized window
    // comes back maximized over the size it had before.
    const win = this.window
    let last: SettingsWindowBounds | null = null
    const remember = (): void => {
      if (win.isDestroyed() || win.isMinimized()) return
      const { x, y, width, height } = win.getNormalBounds()
      last = { x, y, width, height, maximized: win.isMaximized() }
    }
    win.on('resize', remember)
    win.on('move', remember)
    win.on('maximize', remember)
    win.on('unmaximize', remember)
    win.once('show', remember)
    // Read on focus changes: by 'closed' the window can no longer say.
    let hadFocus = false
    win.on('focus', () => (hadFocus = true))
    win.on('blur', () => (hadFocus = false))
    win.on('closed', () => {
      if (last) settingsStore.patch({ settingsWindowBounds: last })
      handFocusBack(hadFocus, 'settings-window')
    })

    // Keep the overlay colors in sync when the user switches themes while the
    // settings window is open. Windows/Linux only — macOS draws the traffic
    // lights itself and doesn't need re-tinting.
    if (!isMac) {
      const applyChromeTheme = (next: Settings): void => {
        if (!this.window || this.window.isDestroyed()) return
        const nextColors = chromeColors(next)
        this.window.setTitleBarOverlay({
          color: nextColors.bg,
          symbolColor: nextColors.fg,
          height: OVERLAY_HEIGHT
        })
        this.window.setBackgroundColor(nextColors.bg)
      }
      const handler = (next: Settings): void => {
        applyChromeTheme(next)
      }
      const nativeThemeHandler = (): void => {
        // When Runwa follows System, Auto Dark Mode changes the OS without
        // mutating Settings.theme. Listen to nativeTheme as well so the
        // Windows title-bar overlay follows that live appearance change.
        applyChromeTheme(settingsStore.get())
      }
      settingsStore.on('change', handler)
      nativeTheme.on('updated', nativeThemeHandler)
      this.offSettingsChange = () => settingsStore.off('change', handler)
      this.offNativeThemeChange = () =>
        nativeTheme.off('updated', nativeThemeHandler)
    }

    this.window.on('closed', () => {
      this.offSettingsChange?.()
      this.offSettingsChange = null
      this.offNativeThemeChange?.()
      this.offNativeThemeChange = null
      this.window = null
      // Equal to the startup count in index.ts on every close; see
      // MAX_CHANGE_LISTENERS in settings-store.ts.
      console.log(
        `[settings-window] closed, ${settingsStore.listenerCount('change')} settings change listeners`
      )
    })

    // Initial tab is baked into the hash fragment so the renderer can read
    // it synchronously during mount. Subsequent open-to-tab requests
    // (while the window stays alive) go over the IPC event instead.
    const hash = tab ? `settings?tab=${encodeURIComponent(tab)}` : 'settings'
    if (process.env.ELECTRON_RENDERER_URL) {
      this.window.loadURL(`${process.env.ELECTRON_RENDERER_URL}#${hash}`)
    } else {
      this.window.loadFile(path.join(__dirname, '../renderer/index.html'), { hash })
    }
  }

  getBrowserWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null
  }

  private sendTab(tab: SettingsTabId): void {
    const win = this.getBrowserWindow()
    if (!win) return
    // On a fresh window the renderer's subscription isn't wired up by the
    // time `ready-to-show` fires, so buffer the message until the web
    // contents finish loading. On an already-open window this branch
    // skips straight to send.
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', () => {
        if (!win.isDestroyed()) win.webContents.send('settings:open-tab', tab)
      })
    } else {
      win.webContents.send('settings:open-tab', tab)
    }
  }
}

export const settingsWindow = new SettingsWindow()
