import { app, Menu, MenuItemConstructorOptions, nativeImage, Tray } from 'electron'
import path from 'path'
import { settingsWindow } from './settings-window'
import { resetCapsLockRemap } from './modules/keyboard-remap/hidutil'
import { checkForUpdatesNow } from './auto-update'
import { getCurrentDesktopNumber, onDesktopChanged } from './modules/window-switcher/native'
import { settingsStore } from './settings-store'
import {
  SHOW_DESKTOP_NUMBER_IN_TRAY_DEFAULT,
  SHOW_DESKTOP_NUMBER_IN_TRAY_KEY
} from './modules/keyboard-remap'

/**
 * System tray icon. On Windows, the icon reflects the current virtual
 * desktop number (1..10, `+` for 11+). The icons are the bedware plate
 * (brand design system, bedware-design `npm run icons:apps`): a yellow plate
 * with cut corners and a bottom edge, the runwa mark or the desktop number
 * on it. Coloured, not a macOS template, so one set serves light and dark
 * menu bars and taskbars.
 *
 * Desktop detection: event-driven, no polling. The keyboard-remap module's
 * `switch_to_workspace` / `move_to_workspace` rule actions push the new
 * ordinal to the main process the instant they fire (see `onDesktopChanged`).
 * The initial number is read once at startup: Windows reports the real
 * `winvd` ordinal; macOS / Linux start at "1" (Spaces have no public ordinal
 * API), then macOS tracks subsequent runwa-initiated switches.
 */

const MAX_NUMBERED_DESKTOP = 10 // we ship 1…10, then +

class TrayManager {
  private tray: Tray | null = null
  private settingsListener: (() => void) | null = null
  private lastDesktop = -1
  private lastShowNumber: boolean | null = null

  init(): void {
    const initialDesktop = this.readDesktopNumber()
    const initialShowNumber = this.readShowNumberSetting()
    const initialIcon = this.resolveIcon(initialDesktop, initialShowNumber)

    this.tray = new Tray(initialIcon)
    this.tray.setToolTip(this.tooltipFor(initialDesktop, initialShowNumber))
    this.refreshMenu()

    // Prime state so the first pushed update recognises changes correctly.
    this.lastDesktop = initialDesktop
    this.lastShowNumber = initialShowNumber

    // React to virtual-desktop switches as they happen. The native
    // keyboard-remap hook pushes the new ordinal whenever a
    // switch_to_workspace / move_to_workspace rule action fires — no
    // polling. On platforms without virtual desktops this never fires.
    onDesktopChanged((desktop) => this.handleDesktopChange(desktop))

    // React to the keyboard-remap module's "show desktop number" toggle
    // being flipped in settings, so the tray switches between the
    // numbered glyph and the plain runwa mark without needing a restart.
    const settingsListener = (): void => {
      const next = this.readShowNumberSetting()
      if (next !== this.lastShowNumber) {
        this.lastShowNumber = next
        this.applyIcon()
      }
    }
    settingsStore.on('change', settingsListener)
    this.settingsListener = (): void => {
      settingsStore.off('change', settingsListener)
    }
  }

  dispose(): void {
    // The native desktop-change subscription is process-lifetime; a stray
    // callback after teardown is harmless because handleDesktopChange and
    // applyIcon both guard on `this.tray`.
    if (this.settingsListener) {
      this.settingsListener()
      this.settingsListener = null
    }
    this.tray?.destroy()
    this.tray = null
  }

  private refreshMenu(): void {
    if (!this.tray) return
    const items: MenuItemConstructorOptions[] = [
      { label: 'Settings', click: () => settingsWindow.open() }
    ]

    // macOS-only recovery item: if runwa crashed with the keyboard-remap's
    // hidutil CapsLock→F19 mapping still active, the user is stuck with a
    // broken CapsLock key until reboot. This clears it without a terminal.
    // Hidden on Windows/Linux where no such state exists.
    if (process.platform === 'darwin') {
      items.push(
        { type: 'separator' },
        {
          label: 'Reset CapsLock HID remap',
          toolTip:
            'Clear hidutil UserKeyMapping. Use only after a runwa crash if CapsLock is stuck producing the wrong key.',
          click: () => resetCapsLockRemap()
        }
      )
    }

    items.push(
      { type: 'separator' },
      {
        label: 'Check for updates',
        // Route through the About tab so the user sees the live update
        // status (checking → downloading → ready). The check itself is a
        // no-op in unpackaged dev runs; the About panel still surfaces a
        // "disabled for dev builds" state so the click isn't a dead end.
        click: () => {
          settingsWindow.open('about')
          void checkForUpdatesNow()
        }
      },
      {
        label: `About ${app.getName()} ${app.getVersion()}`,
        click: () => settingsWindow.open('about')
      },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() }
    )

    this.tray.setContextMenu(Menu.buildFromTemplate(items))
  }

  /**
   * Handle a virtual-desktop switch pushed from the native hook. Repaints
   * only when the ordinal actually changed (the move_to_workspace and
   * switch_to_workspace paths can both land on the same desktop).
   */
  private handleDesktopChange(zeroBasedDesktop: number): void {
    if (zeroBasedDesktop === this.lastDesktop) return
    this.lastDesktop = zeroBasedDesktop
    this.applyIcon()
  }

  /**
   * Render whatever icon the current (desktop, show-number) tuple
   * resolves to, plus the matching tooltip. Cheap — called on each pushed
   * desktop change and on the module's settings toggle.
   */
  private applyIcon(): void {
    if (!this.tray) return
    const showNumber = this.lastShowNumber ?? SHOW_DESKTOP_NUMBER_IN_TRAY_DEFAULT
    const icon = this.resolveIcon(this.lastDesktop, showNumber)
    this.tray.setImage(icon)
    this.tray.setToolTip(this.tooltipFor(this.lastDesktop, showNumber))
  }

  /**
   * Pick an icon based on whether the user wants the numbered desktop
   * glyph or the plain runwa mark.
   */
  private resolveIcon(zeroBasedDesktop: number, showNumber: boolean): Electron.NativeImage {
    if (!showNumber) return this.fallbackIcon()
    return this.iconForDesktop(zeroBasedDesktop)
  }

  /**
   * Tooltip text. On Windows we include the current desktop ordinal when
   * the numbered icon is active — on other platforms or when the user
   * disabled the number, we just show the app name.
   */
  private tooltipFor(zeroBasedDesktop: number, showNumber: boolean): string {
    const name = app.getName()
    if (showNumber && process.platform === 'win32') {
      return `${name} — desktop ${zeroBasedDesktop + 1}`
    }
    return name
  }

  /**
   * Read the `showDesktopNumberInTray` toggle off the keyboard-remap
   * module's config. Falls back to the manifest default if the setting
   * isn't written yet (fresh install) or has the wrong type (hand-edited
   * JSON).
   */
  private readShowNumberSetting(): boolean {
    const cfg = settingsStore.get().modules['keyboard-remap']?.config
    const v = cfg?.[SHOW_DESKTOP_NUMBER_IN_TRAY_KEY]
    return typeof v === 'boolean' ? v : SHOW_DESKTOP_NUMBER_IN_TRAY_DEFAULT
  }

  private readDesktopNumber(): number {
    try {
      return getCurrentDesktopNumber()
    } catch {
      // Native addon missing / winvd hiccup — fall back to 0 so the tray
      // just shows desktop 1 instead of crashing.
      return 0
    }
  }

  /** The plate with the desktop number for the given desktop index (0-based). */
  private iconForDesktop(zeroBased: number): Electron.NativeImage {
    const humanNum = zeroBased + 1
    return this.plateIcon(humanNum > MAX_NUMBERED_DESKTOP ? '+' : String(humanNum))
  }

  /** The plate with the runwa mark (chevron and cursor): no desktop number. */
  private fallbackIcon(): Electron.NativeImage {
    return this.plateIcon('mark')
  }

  /**
   * Load one plate icon by name (`mark`, `1`…`10`, `+`) from the `plate` set.
   * macOS: `<name>.png` is 18×18 (18pt menu-bar icon) and Electron picks up
   * the `<name>@2x.png` sibling (36×36) for Retina by itself. Windows: an
   * .ico with 16, 20, 24, 32, 40 and 48 px, so the shell takes the size for
   * the display scale instead of downscaling one bitmap. Linux: the PNG.
   */
  private plateIcon(name: string): Electron.NativeImage {
    const ext = process.platform === 'win32' ? 'ico' : 'png'
    const iconPath = path.join(this.iconsRoot(), 'plate', `${name}.${ext}`)
    const img = nativeImage.createFromPath(iconPath)
    if (img.isEmpty()) console.warn(`[tray] icon missing at ${iconPath}`)
    return img
  }

  private iconsRoot(): string {
    // Packaged apps: electron-builder copies `resources/tray-icons` to
    // `process.resourcesPath/tray-icons` (see electron-builder.yml).
    // Dev runs read straight from the repo.
    return app.isPackaged
      ? path.join(process.resourcesPath, 'tray-icons')
      : path.join(app.getAppPath(), 'resources', 'tray-icons')
  }
}

export const trayManager = new TrayManager()
