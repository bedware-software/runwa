import { app, nativeImage, Notification, shell } from 'electron'
import path from 'path'
import type { DesktopHintPayload, Settings } from '@shared/types'
import {
  cleanNotificationLink,
  type NotificationButton,
  NOTIFICATIONS_ID,
  readNotificationsConfig,
  type NotificationsConfig
} from '@shared/notifications'
import { desktopHintWindow } from '../../desktop-hint-window'
import { settingsStore } from '../../settings-store'
import { NotificationInbox } from './inbox'
import { windowsToastXml } from './pure/toast-xml'

/** What a click does: `--open` and `--button` of `runwa-notify`. */
export interface NotificationLinks {
  open?: string
  buttons?: NotificationButton[]
}

/** What a module passes to `notifications.show`. */
export type NotificationRequest = Omit<DesktopHintPayload, 'position' | 'look'>

/** A message that used to go straight to the OS notification centre. */
export interface SystemNotification {
  source: string
  title: string
  body: string
  /** Critical ones make a sound in the OS centre and read as errors in the strip. */
  urgency?: 'low' | 'normal' | 'critical'
}

/**
 * The one way anything in Runwa puts a note on screen.
 *
 * Modules call `show` / `hide` with a `source` they own; the strip shows one
 * note at a time — the newest — and falls back to the previous one when it
 * expires (see DesktopHintWindow). Turning the Notifications module off
 * silences all of it, ongoing statuses included; they come back when it is
 * turned on again if their owner hasn't taken them down.
 *
 * Started from src/main/index.ts before any module can publish.
 */
class NotificationsService {
  private started = false
  private enabled = true
  private config: NotificationsConfig = readNotificationsConfig(undefined)
  /**
   * OS notifications with a click handler, held until they are done with:
   * one that is garbage-collected stops reporting clicks (macOS).
   */
  private readonly live = new Set<Notification>()

  private readonly inbox = new NotificationInbox(({ target, open, buttons, ...request }) => {
    // The command's --to wins over the module setting for that one call.
    const to = target ?? this.config.consoleNotifications
    const links: NotificationLinks = { open, buttons }
    if (to !== 'os') {
      this.showWithLinks(
        { ...request, durationMs: request.durationMs ?? this.config.defaultDurationMs },
        links
      )
    }
    if (to !== 'runwa') {
      this.showInOsCentre(
        request.title ?? 'Runwa',
        request.message,
        request.tone === 'error',
        links
      )
    }
  })

  private readonly onSettingsChange = (settings: Settings): void => {
    this.reconfigure(settings)
  }

  start(): void {
    if (this.started) return
    this.started = true
    settingsStore.on('change', this.onSettingsChange)
    this.reconfigure(settingsStore.get())
  }

  stop(): void {
    if (!this.started) return
    this.started = false
    settingsStore.off('change', this.onSettingsChange)
    this.inbox.stop()
  }

  /** Show or replace the note owned by `request.source`. */
  show(request: NotificationRequest): void {
    // Published even while the module is off: the window keeps it muted, so
    // an ongoing status is there to show once the module is turned on.
    desktopHintWindow.show(request)
  }

  /**
   * A note in the strip that opens `links.open` when clicked and carries
   * `links.buttons`. A button without a link only closes the note.
   */
  private showWithLinks(request: NotificationRequest, links: NotificationLinks): void {
    const buttons = links.buttons ?? []
    if (!links.open && buttons.length === 0) {
      this.show(request)
      return
    }
    desktopHintWindow.show(
      {
        ...request,
        clickable: !!links.open,
        ...(buttons.length ? { buttons: buttons.map((button) => button.text) } : {})
      },
      (index) => openLink(index === null ? links.open : buttons[index]?.open)
    )
  }

  /** Take down the note owned by `source`. */
  hide(source: string): void {
    desktopHintWindow.hide(source)
  }

  /** A one-shot note without a lifetime of its own: uses the module's default. */
  showBriefly(request: NotificationRequest): void {
    this.show({
      ...request,
      durationMs: request.durationMs ?? this.config.defaultDurationMs
    })
  }

  /**
   * Errors and "update ready". Goes to the OS notification centre or to the
   * strip, by the module's setting. The OS path does not depend on the module
   * being on — it is what these messages did before the module existed; the
   * strip path is silent while the module is off, like everything else on it.
   */
  system(note: SystemNotification): void {
    if (this.config.systemNotifications === 'runwa') {
      this.showBriefly({
        source: note.source,
        title: note.title,
        message: note.body,
        ...(note.urgency === 'critical' ? { tone: 'error' as const } : {})
      })
      return
    }
    this.showInOsCentre(note.title, note.body, note.urgency === 'critical')
  }

  /**
   * Critical ones make a sound; the rest arrive silently. With links, a click
   * opens `links.open` and the buttons open theirs: on macOS through Electron's
   * click and action events (buttons need Runwa's notification style set to
   * Alerts; the first is shown, the rest are listed under it), on Windows as
   * a toast whose clicks Windows opens itself (protocol activation), so the
   * link never starts from an elevated Runwa.
   */
  private showInOsCentre(
    title: string,
    body: string,
    critical: boolean,
    links: NotificationLinks = {}
  ): void {
    if (!Notification.isSupported()) {
      console.log(`[notifications] ${title}: ${body}`)
      return
    }
    const buttons = links.buttons ?? []
    const hasLinks = !!links.open || buttons.length > 0
    try {
      if (hasLinks && process.platform === 'win32') {
        new Notification({
          toastXml: windowsToastXml({
            title,
            body,
            silent: !critical,
            open: links.open,
            buttons
          })
        }).show()
        return
      }
      const notification = new Notification({
        title,
        body,
        silent: !critical,
        icon: getNotificationIcon(),
        ...(process.platform === 'darwin' && buttons.length
          ? { actions: buttons.map((button) => ({ type: 'button' as const, text: button.text })) }
          : {})
      })
      if (hasLinks) {
        const done = (): void => {
          this.live.delete(notification)
        }
        notification.on('click', () => {
          done()
          openLink(links.open)
        })
        notification.on('action', (_event, index) => {
          done()
          openLink(buttons[index]?.open)
        })
        notification.on('close', done)
        notification.on('failed', done)
        this.live.add(notification)
      }
      notification.show()
    } catch (err) {
      console.warn('[notifications] OS notification failed:', err)
    }
  }

  getInboxDir(): string {
    return this.inbox.dir()
  }

  private reconfigure(settings: Settings): void {
    const moduleSettings = settings.modules[NOTIFICATIONS_ID]
    this.enabled = this.started && (moduleSettings?.enabled ?? true)
    this.config = readNotificationsConfig(moduleSettings?.config)

    desktopHintWindow.setPresentation(this.config.position, this.config.look)
    desktopHintWindow.setMuted(!this.enabled)
    // Requests from the console are only read while the module is on, so
    // nothing queues up to appear all at once later.
    if (this.enabled) this.inbox.start()
    else this.inbox.stop()
  }
}

/**
 * Opens a link from a notification. Checked again here, not only in the
 * inbox: this is the one place a link leaves Runwa.
 */
function openLink(link: string | undefined): void {
  const safe = cleanNotificationLink(link)
  if (!safe) return
  shell.openExternal(safe).catch((err) => {
    console.warn('[notifications] could not open the link:', err)
  })
}

let notificationIcon: Electron.NativeImage | null = null
function getNotificationIcon(): Electron.NativeImage | undefined {
  if (notificationIcon) return notificationIcon
  try {
    const iconPath = app.isPackaged
      ? path.join(process.resourcesPath, 'icon.png')
      : path.join(app.getAppPath(), 'resources', 'icon.png')
    notificationIcon = nativeImage.createFromPath(iconPath)
    return notificationIcon
  } catch {
    return undefined
  }
}

export const notifications = new NotificationsService()
