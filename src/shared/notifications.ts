import type { ModuleConfigValue } from './types'

/**
 * Notifications module — the one surface every module publishes its
 * on-screen notes through (the strip at the edge of the screen), plus the
 * `runwa-notify` command that lets a script show one.
 */
export const NOTIFICATIONS_ID = 'notifications'

export const NOTIFICATIONS_LOOK_KEY = 'look'
export const NOTIFICATIONS_POSITION_KEY = 'position'
export const NOTIFICATIONS_DURATION_KEY = 'defaultDuration'
export const NOTIFICATIONS_SYSTEM_KEY = 'systemNotifications'
export const NOTIFICATIONS_CONSOLE_KEY = 'consoleNotifications'
export const NOTIFICATIONS_TEST_ACTION = 'test'

export const NOTIFICATION_POSITIONS = [
  'bottom-center',
  'top-center',
  'bottom-left',
  'bottom-right',
  'top-left',
  'top-right'
] as const
export type NotificationPosition = (typeof NOTIFICATION_POSITIONS)[number]
export const DEFAULT_NOTIFICATION_POSITION: NotificationPosition = 'bottom-center'

/** The design system's four Toast looks; the owner's default is the plate. */
export const NOTIFICATION_LOOKS = ['plate', 'bar', 'tag', 'line'] as const
export type NotificationLook = (typeof NOTIFICATION_LOOKS)[number]
export const DEFAULT_NOTIFICATION_LOOK: NotificationLook = 'plate'

/** Stored as strings because module config radios hold strings. */
export const NOTIFICATION_DURATIONS_MS = [2000, 3000, 4000, 6000, 10000] as const
export const DEFAULT_NOTIFICATION_DURATION_MS = 4000

/** Where errors and "update ready" go: the OS notification centre or the strip. */
export type SystemNotificationsTarget = 'os' | 'runwa'

/**
 * Where a notification sent with `runwa-notify` goes: the Runwa strip, the OS
 * notification centre, or both. The module setting is the default; the
 * command's `--to` overrides it for one call (there the OS centre is spelled
 * `system`, see CONSOLE_TARGET_ARGUMENTS).
 */
export const CONSOLE_NOTIFICATION_TARGETS = ['runwa', 'os', 'both'] as const
export type ConsoleNotificationsTarget = (typeof CONSOLE_NOTIFICATION_TARGETS)[number]
export const DEFAULT_CONSOLE_NOTIFICATIONS_TARGET: ConsoleNotificationsTarget = 'runwa'

/** Values of the command's `--to` option. */
export const CONSOLE_TARGET_ARGUMENTS: Record<string, ConsoleNotificationsTarget> = {
  runwa: 'runwa',
  system: 'os',
  both: 'both'
}

export const NOTIFICATION_TONES = ['neutral', 'error', 'success'] as const
export type NotificationTone = (typeof NOTIFICATION_TONES)[number]

/** Limits for anything that arrives from outside the app (`runwa-notify`). */
export const NOTIFICATION_TITLE_MAX = 80
export const NOTIFICATION_TEXT_MAX = 300
export const NOTIFICATION_MIN_DURATION_MS = 1000
export const NOTIFICATION_MAX_DURATION_MS = 30000

export interface NotificationsConfig {
  look: NotificationLook
  position: NotificationPosition
  defaultDurationMs: number
  systemNotifications: SystemNotificationsTarget
  consoleNotifications: ConsoleNotificationsTarget
}

export function readNotificationsConfig(
  stored: Record<string, ModuleConfigValue> | undefined
): NotificationsConfig {
  const look = stored?.[NOTIFICATIONS_LOOK_KEY]
  const position = stored?.[NOTIFICATIONS_POSITION_KEY]
  const duration = Number(stored?.[NOTIFICATIONS_DURATION_KEY])
  const consoleTarget = stored?.[NOTIFICATIONS_CONSOLE_KEY]
  return {
    consoleNotifications: (CONSOLE_NOTIFICATION_TARGETS as readonly unknown[]).includes(
      consoleTarget
    )
      ? (consoleTarget as ConsoleNotificationsTarget)
      : DEFAULT_CONSOLE_NOTIFICATIONS_TARGET,
    look: (NOTIFICATION_LOOKS as readonly unknown[]).includes(look)
      ? (look as NotificationLook)
      : DEFAULT_NOTIFICATION_LOOK,
    position: (NOTIFICATION_POSITIONS as readonly unknown[]).includes(position)
      ? (position as NotificationPosition)
      : DEFAULT_NOTIFICATION_POSITION,
    defaultDurationMs: (NOTIFICATION_DURATIONS_MS as readonly number[]).includes(duration)
      ? duration
      : DEFAULT_NOTIFICATION_DURATION_MS,
    systemNotifications:
      stored?.[NOTIFICATIONS_SYSTEM_KEY] === 'runwa' ? 'runwa' : 'os'
  }
}

/** What Settings shows in the "From the console" block. */
export interface NotificationsCliInfo {
  /** Full path of the `runwa-notify` command for this OS. */
  commandPath: string
  /** A ready-to-paste example line for the user's shell. */
  example: string
  /** Folder the command drops its request into. */
  inboxDir: string
}

/**
 * Links a notification may open on click (`runwa-notify --open`, `--button`).
 * The request comes from less-privileged code (the inbox folder), and Runwa
 * often runs elevated on Windows, so a link is opened only for these schemes:
 * web pages, mail and Claude's own `claude://` links. `file:`, `javascript:`
 * and OS handler schemes (`ms-msdt:`, `search-ms:`…) are dropped.
 */
export const NOTIFICATION_LINK_SCHEMES = ['https:', 'http:', 'mailto:', 'claude:'] as const
export const NOTIFICATION_LINK_MAX = 2048
/** Buttons per notification; macOS shows the first and lists the rest under it. */
export const NOTIFICATION_BUTTONS_MAX = 3
export const NOTIFICATION_BUTTON_TEXT_MAX = 24

/**
 * A button on a notification. `open` is the link it opens; absent, the button
 * only closes the notification.
 */
export interface NotificationButton {
  text: string
  open?: string
}

/** The link if it is one a notification may open, else undefined. */
export function cleanNotificationLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const link = value.trim()
  if (!link || link.length > NOTIFICATION_LINK_MAX) return undefined
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F\s]/.test(link)) return undefined
  try {
    const url = new URL(link)
    return (NOTIFICATION_LINK_SCHEMES as readonly string[]).includes(url.protocol)
      ? link
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Buttons from a request file: the `--button` values as given, each
 * `Text`, `Text=link` or `Text=` (split on the first `=`). `Text` opens the
 * notification's own link (`--open`), `Text=link` opens that link, `Text=`
 * only closes the notification. A button with an unusable link or no text is
 * dropped; past NOTIFICATION_BUTTONS_MAX the rest are ignored.
 */
export function readNotificationButtons(
  value: unknown,
  defaultOpen: string | undefined
): NotificationButton[] {
  if (!Array.isArray(value)) return []
  const buttons: NotificationButton[] = []
  for (const item of value) {
    if (buttons.length >= NOTIFICATION_BUTTONS_MAX) break
    if (typeof item !== 'string') continue
    const at = item.indexOf('=')
    const rawText = at < 0 ? item : item.slice(0, at)
    // eslint-disable-next-line no-control-regex
    let text = rawText.replace(/[\u0000-\u001F\u007F]+/g, ' ').trim()
    if (!text) continue
    if (text.length > NOTIFICATION_BUTTON_TEXT_MAX) {
      text = `${text.slice(0, NOTIFICATION_BUTTON_TEXT_MAX - 1).trimEnd()}…`
    }
    let open: string | undefined
    if (at < 0) {
      open = defaultOpen
    } else if (item.slice(at + 1).trim() !== '') {
      open = cleanNotificationLink(item.slice(at + 1))
      if (!open) continue
    }
    buttons.push(open ? { text, open } : { text })
  }
  return buttons
}
