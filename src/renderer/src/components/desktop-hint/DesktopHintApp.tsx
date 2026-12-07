import { useEffect, useState } from 'react'
import { Button, Toast } from '@bedware/ui'
import type { DesktopHintPayload } from '@shared/types'
import { Clipboard } from '@/lib/lucide-icons'
import { cn } from '@/lib/utils'
import { applyThemeFromSettings } from '@/lib/theme'

/**
 * Renderer for the Notifications strip (the shared, always-on-top Desktop
 * Hint window). Main owns placement and lifetime; the surface itself is the
 * design system's Toast, in the look chosen in the Notifications module.
 *
 * The window is a fixed transparent box placed against a screen edge; the
 * toast sits at that edge of it and grows inward. The 24px padding
 * (SURFACE_INSET in desktop-hint-window.ts) keeps every look clear of the
 * window's edge — the "tag" look's title sticks out 7px above the toast.
 *
 * A note with a link or buttons (`runwa-notify --open / --button`) is the one
 * thing here that takes the mouse: the window is click-through, so the toast
 * tells main when the pointer is on it, and main lets clicks in only then.
 */
export function DesktopHintApp() {
  const [payload, setPayload] = useState<DesktopHintPayload | null>(null)

  useEffect(() => {
    const api = window.desktopHint
    if (!api) {
      console.error('[desktop-hint] preload API missing')
      return
    }

    const offPayload = api.onPayload((next) => {
      setPayload(next)
      // The strip follows the OS appearance, with the light background chosen
      // in Settings. Read as each notification arrives: this window gets no
      // settings broadcasts of its own.
      if (next) {
        void window.electronAPI
          .settingsGet()
          .then((settings) => applyThemeFromSettings(settings, 'system'))
          .catch(() => {})
      }
    })
    api.signalReady()

    return () => {
      offPayload()
    }
  }, [])

  // A new note under a resting pointer gets no mouseenter: start from "out".
  useEffect(() => {
    window.desktopHint?.setPointerInside(false)
  }, [payload])

  if (!payload) return null

  const interactive = !!payload.clickable || !!payload.buttons?.length
  const source = payload.source

  const [vertical, horizontal] = (payload.position ?? 'bottom-center').split('-')

  return (
    <div
      className={cn(
        'fixed inset-0 flex p-6 pointer-events-none',
        vertical === 'top' ? 'items-start' : 'items-end',
        horizontal === 'left'
          ? 'justify-start'
          : horizontal === 'right'
            ? 'justify-end'
            : 'justify-center'
      )}
    >
      <Toast
        // A new key replays the toast's entrance when the content changes.
        key={`${payload.source}:${payload.title ?? ''}:${payload.message}:${payload.icon ?? ''}:${payload.look ?? ''}:${payload.buttons?.join('|') ?? ''}`}
        look={payload.look}
        tone={payload.tone}
        title={payload.title}
        icon={
          payload.icon === 'clipboard' ? (
            <Clipboard size={15} />
          ) : undefined
        }
        state={payload.icon === 'spinner' ? 'waiting' : undefined}
        aria-live="polite"
        className={cn(interactive && 'pointer-events-auto', payload.clickable && 'cursor-pointer')}
        onMouseEnter={interactive ? () => window.desktopHint?.setPointerInside(true) : undefined}
        onMouseLeave={interactive ? () => window.desktopHint?.setPointerInside(false) : undefined}
        onClick={payload.clickable ? () => window.desktopHint?.activate(source, null) : undefined}
      >
        {payload.message}
        {payload.buttons?.length ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {payload.buttons.map((text, index) => (
              <Button
                key={`${index}:${text}`}
                size="sm"
                variant={index === 0 ? 'primary' : 'secondary'}
                onClick={(event) => {
                  event.stopPropagation()
                  window.desktopHint?.activate(source, index)
                }}
              >
                {text}
              </Button>
            ))}
          </div>
        ) : null}
      </Toast>
    </div>
  )
}
