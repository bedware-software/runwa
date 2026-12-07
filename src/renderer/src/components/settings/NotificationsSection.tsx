import { useEffect, useState } from 'react'
import { Button, InputField, Label, SectionTitle } from '@bedware/ui'
import type { NotificationsCliInfo } from '@shared/notifications'
import { Check, Clipboard } from '@/lib/lucide-icons'
import { IS_MAC } from '@/lib/platform'

/**
 * "From the console" block of the Notifications module: where the
 * `runwa-notify` command lives and a line to paste. The command isn't put on
 * PATH — Runwa doesn't edit the user's environment — so the full path is the
 * thing to show and copy.
 */
export function NotificationsSection() {
  const [info, setInfo] = useState<NotificationsCliInfo | null>(null)

  useEffect(() => {
    let cancelled = false
    void window.electronAPI
      .notificationsCliInfo()
      .then((next) => {
        if (!cancelled) setInfo(next)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="flex flex-col gap-3">
      <SectionTitle
        flush
        title="From the console"
        description={
          <>
            Any script can show a notification with the{' '}
            <span className="font-mono text-foreground">runwa-notify</span> command.{' '}
            <span className="font-mono text-foreground">--text</span> is required;{' '}
            <span className="font-mono text-foreground">--title</span>,{' '}
            <span className="font-mono text-foreground">--duration</span> (milliseconds),{' '}
            <span className="font-mono text-foreground">--tone</span> (neutral, error,
            success), <span className="font-mono text-foreground">--source</span> and{' '}
            <span className="font-mono text-foreground">--to</span> (runwa, system, both)
            are optional. A later notification with the same source replaces the
            earlier one.{' '}
            <span className="font-mono text-foreground">--open</span> makes a click open a
            link (https, http, mailto or claude://);{' '}
            <span className="font-mono text-foreground">--button</span>, up to three times,
            adds a button: <span className="font-mono text-foreground">"Text"</span> opens
            the --open link, <span className="font-mono text-foreground">"Text=link"</span>{' '}
            its own, <span className="font-mono text-foreground">"Text="</span> only closes.
            {IS_MAC
              ? ' In the system notification centre buttons show only when Runwa’s notification style is Alerts (System Settings → Notifications → Runwa).'
              : ''}
          </>
        }
      />
      <CopyLine
        label="Example"
        description="Paste into your shell. Add the folder to PATH, or make an alias, to call it by name."
        value={info?.example ?? ''}
      />
      <CopyLine
        label="Command"
        value={info?.commandPath ?? ''}
      />
    </div>
  )
}

function CopyLine({
  label,
  description,
  value
}: {
  label: string
  description?: string
  value: string
}) {
  const [copied, setCopied] = useState(false)
  const copy = (): void => {
    void window.electronAPI
      .copyText(value)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1200)
      })
      .catch(() => {})
  }
  return (
    <div>
      <Label description={description}>{label}</Label>
      <div className="flex items-center gap-2">
        <InputField
          type="text"
          size="sm"
          mono
          readOnly
          value={value}
          aria-label={label}
          onFocus={(e) => e.currentTarget.select()}
          boxClassName="flex-1"
          className="text-xs truncate"
        />
        <Button data-vim-item={`notify:copy:${label}`}
          onClick={copy}
          disabled={!value}
          icon={copied ? <Check size={12} /> : <Clipboard size={12} />}
          className="shrink-0"
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
    </div>
  )
}
