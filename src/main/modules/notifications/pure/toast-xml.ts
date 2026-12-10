import type { NotificationButton } from '@shared/notifications'

/**
 * A Windows toast with a link and buttons, for `Notification({ toastXml })`.
 *
 * Every click is protocol activation: Windows itself opens the link, so it
 * never starts from Runwa's (often elevated) process, and the toast does not
 * depend on Runwa still running. A button without a link is a system
 * "dismiss" button. Links are checked by the caller (NOTIFICATION_LINK_SCHEMES);
 * all text is escaped here.
 */
export function windowsToastXml(options: {
  title: string
  body: string
  silent: boolean
  open?: string
  buttons: NotificationButton[]
}): string {
  const launch = options.open
    ? ` activationType="protocol" launch="${escapeXml(options.open)}"`
    : ''
  const actions = options.buttons
    .map((button) =>
      button.open
        ? `<action content="${escapeXml(button.text)}" activationType="protocol" arguments="${escapeXml(button.open)}"/>`
        : `<action content="${escapeXml(button.text)}" activationType="system" arguments="dismiss"/>`
    )
    .join('')
  return [
    `<toast${launch}>`,
    '<visual><binding template="ToastGeneric">',
    `<text>${escapeXml(options.title)}</text>`,
    `<text>${escapeXml(options.body)}</text>`,
    '</binding></visual>',
    actions ? `<actions>${actions}</actions>` : '',
    options.silent ? '<audio silent="true"/>' : '',
    '</toast>'
  ].join('')
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}
