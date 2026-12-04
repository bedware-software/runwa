import { useCallback, useEffect, useState } from 'react'
import { Button, InputField, Notice, Panel, PanelRow, SectionTitle } from '@bedware/ui'
import {
  FREE3_BUTTONS,
  FREE3_GESTURES,
  FREE3_GESTURE_LABELS,
  FREE3_ID,
  FREE3_LAYOUT_KEY,
  parseFree3Combo,
  readFree3Layout,
  readFree3Written,
  serializeFree3Layout,
  type Free3Button,
  type Free3Gesture,
  type Free3Status,
  type Free3WriteResult
} from '@shared/free3-remote'
import { RefreshCw, Upload } from '@/lib/lucide-icons'
import { useSettingsStore } from '@/store/settings-store'
import { useModuleLocked } from './module-lock'

const GESTURE_HINTS: Record<Free3Gesture, string> = {
  click: 'One press.',
  double: 'A second press within 0.3 s.',
  long: 'Held for 0.4 s.'
}

function readableError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method '[^']+': Error: /, '') ||
    'Something went wrong. Please try again.'
}

/** One line of what the connected device says about itself. */
function deviceSummary(status: Free3Status): string {
  const parts: string[] = []
  if (status.model) parts.push(status.model)
  if (status.firmware) parts.push(`firmware ${status.firmware}`)
  if (status.battery !== undefined) parts.push(`battery ${status.battery}%`)
  if (status.port) parts.push(`port ${status.port}`)
  if (status.address) parts.push(`Bluetooth address ${status.address}`)
  return parts.join(' · ')
}

/** True when the saved value differs from what the remote got last. */
function isPending(gesture: Free3Gesture, combo: string, writtenCombo: string): boolean {
  // An empty click is not written at all, so it is never waiting.
  return combo !== writtenCombo && (gesture !== 'click' || combo !== '')
}

/**
 * Layout table for the Free3 Remote module: one key combination for each
 * button and gesture. The layout lives in the module config; "Write to
 * device" sends it over the USB cable. The remote cannot be read back, so
 * the module also keeps the layout it wrote last and shows what differs.
 */
export function Free3RemoteSection() {
  const storedConfig = useSettingsStore((s) => s.settings?.modules[FREE3_ID]?.config)
  const setConfig = useSettingsStore((s) => s.setModuleConfig)
  const layout = readFree3Layout(storedConfig)
  const written = readFree3Written(storedConfig)
  const locked = useModuleLocked()

  const [status, setStatus] = useState<Free3Status | null>(null)
  const [writing, setWriting] = useState(false)
  const [writeError, setWriteError] = useState<string | null>(null)
  const [writeResult, setWriteResult] = useState<Free3WriteResult | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    setStatus(null)
    try {
      setStatus(await window.electronAPI.free3RemoteStatus())
    } catch (err) {
      setStatus({ connected: false, error: readableError(err) })
    }
  }, [])

  // Looking for the remote opens its serial port for a moment: not while
  // the module is switched off.
  useEffect(() => {
    if (!locked) void refresh()
  }, [refresh, locked])

  const saveCombo = (button: Free3Button, gesture: Free3Gesture, combo: string): void => {
    const next = { ...layout, [button]: { ...layout[button], [gesture]: combo } }
    void setConfig(FREE3_ID, { [FREE3_LAYOUT_KEY]: serializeFree3Layout(next) })
  }

  const write = async (): Promise<void> => {
    setWriting(true)
    setWriteError(null)
    setWriteResult(null)
    try {
      const result = await window.electronAPI.free3RemoteWrite()
      setWriteResult(result)
      // Keep the model, charge and address the last look at the device gave.
      setStatus((seen) => ({
        ...(seen?.connected ? seen : {}),
        connected: true,
        port: result.port,
        firmware: result.firmware
      }))
    } catch (err) {
      setWriteError(readableError(err))
    } finally {
      setWriting(false)
    }
  }

  const pending = FREE3_BUTTONS.reduce(
    (count, button) =>
      count +
      FREE3_GESTURES.filter((gesture) =>
        isPending(gesture, layout[button][gesture], written[button][gesture])
      ).length,
    0
  )

  return (
    <div className="flex flex-col gap-2">
      <SectionTitle
        flush
        title="Device"
        description="The layout is written over a USB cable and then used over Bluetooth. While the cable is in, the buttons do not follow the layout: the device sends Ctrl+C, Ctrl+V and Ctrl+X. The device cannot report its layout, so the table below shows what this computer wrote last, not what another computer may have written since."
        side={
          <Button data-vim-item="free3:refresh"
            variant="ghost"
            onClick={() => void refresh()}
            title="Look for the device again"
            icon={<RefreshCw size={12} />}
          >
            Refresh
          </Button>
        }
      />
      <Panel>
        {locked ? (
          <PanelRow className="py-5 text-xs text-muted-foreground">
            Switch the module on to look for the device.
          </PanelRow>
        ) : status === null ? (
          <PanelRow className="py-5 text-xs text-muted-foreground">Looking for the device…</PanelRow>
        ) : status.error ? (
          <Notice
            flush
            role="alert"
            side={<Button data-vim-item="free3:retry" size="sm" onClick={() => void refresh()}>Retry</Button>}
          >
            {status.error}
          </Notice>
        ) : status.connected ? (
          <PanelRow title="Connected" description={deviceSummary(status)} />
        ) : (
          <PanelRow className="py-5 text-xs text-muted-foreground">
            Not connected. Plug the device in with a USB cable to write the layout.
          </PanelRow>
        )}
      </Panel>

      <SectionTitle
        flush
        className="mt-4"
        title="Buttons"
        description={
          <>
            Type a key or a combination: <span className="text-foreground">F13</span>,{' '}
            <span className="text-foreground">Ctrl+Alt+F9</span>,{' '}
            <span className="text-foreground">Shift+PageDown</span>. Ctrl, Alt, Shift and
            Super are the left keys; put an R in front for the right one, and a modifier
            can stand alone: <span className="text-foreground">RCtrl</span>. F13–F24 are a
            good choice — no keyboard has them, so only the device can trigger what you
            bind to them. A button with a double click waits 0.3 s before sending its click; one
            with only a hold sends its click on release; one with neither sends it at
            once. Leave Double click or Hold empty to switch that gesture off. An empty
            Click is not written: the button keeps the click it has.
          </>
        }
        side={
          <Button data-vim-item="free3:write"
            variant="primary"
            disabled={writing}
            onClick={() => void write()}
            title="Send the layout to the device over the USB cable"
            icon={<Upload size={12} />}
          >
            {writing ? 'Writing…' : pending > 0 ? `Write to device (${pending} new)` : 'Write to device'}
          </Button>
        }
      />
      {writeError && (
        <Notice role="alert" tone="error">
          {writeError}
        </Notice>
      )}
      {writeResult && !writeError && (
        <Notice tone="neutral" role="status">
          The layout is in the device. Unplug the cable to use it over Bluetooth.
        </Notice>
      )}
      {FREE3_BUTTONS.map((button) => (
        <div key={button} className="flex flex-col gap-2">
          <SectionTitle flush level={2} className="mt-2" title={`Button ${button}`} />
          <Panel>
            {FREE3_GESTURES.map((gesture) => (
              <GestureRow
                key={gesture}
                button={button}
                gesture={gesture}
                combo={layout[button][gesture]}
                writtenCombo={written[button][gesture]}
                onSave={(combo) => saveCombo(button, gesture, combo)}
              />
            ))}
          </Panel>
        </div>
      ))}
    </div>
  )
}

interface GestureRowProps {
  button: Free3Button
  gesture: Free3Gesture
  /** Saved combination, canonical; '' when not set. */
  combo: string
  /** What the remote got on the last write; '' when unknown. */
  writtenCombo: string
  onSave: (combo: string) => void
}

function GestureRow({ button, gesture, combo, writtenCombo, onSave }: GestureRowProps) {
  const [draft, setDraft] = useState(combo)
  const [error, setError] = useState<string | null>(null)
  // Adopt saved values (another window, a reset) without fighting typing:
  // the draft only commits on blur / Enter.
  useEffect(() => {
    setDraft(combo)
    setError(null)
  }, [combo])

  const commit = (): void => {
    const parsed = parseFree3Combo(draft)
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    setError(null)
    setDraft(parsed.combo)
    if (parsed.combo !== combo) onSave(parsed.combo)
  }

  const label = FREE3_GESTURE_LABELS[gesture]
  const description = error
    ? <span className="text-destructive">{error}</span>
    : isPending(gesture, combo, writtenCombo)
      ? `${GESTURE_HINTS[gesture]} Not written to the device yet.`
      : GESTURE_HINTS[gesture]

  return (
    <PanelRow title={label} description={description}>
      <InputField data-vim-item={`free3:combo:${button}:${gesture}`}
        type="text"
        size="sm"
        mono
        invalid={error !== null}
        value={draft}
        placeholder={gesture === 'click' ? 'Not changed' : 'Off'}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
        }}
        aria-label={`${label} of button ${button}`}
        spellCheck={false}
        autoComplete="off"
        boxClassName="w-56"
      />
    </PanelRow>
  )
}
