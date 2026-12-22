import { useCallback, useEffect, useState } from 'react'
import { Badge, Button, Notice, Panel, PanelRow, SectionTitle } from '@bedware/ui'
import {
  FREE3_BUTTONS,
  FREE3_GESTURES,
  FREE3_GESTURE_LABELS,
  FREE3_ID,
  FREE3_LAYOUT_KEY,
  FREE3_OFFERED_KEYS,
  free3KeyOfCode,
  free3ModifierOfCode,
  parseFree3Combo,
  readFree3Layout,
  readFree3Written,
  serializeFree3Layout,
  type Free3Button,
  type Free3Gesture,
  type Free3Link,
  type Free3Status,
  type Free3WriteResult
} from '@shared/free3-remote'
import { formatKey } from '@/lib/hotkey-display'
import { RefreshCw, Upload } from '@/lib/lucide-icons'
import { CURRENT_OS, IS_MAC } from '@/lib/platform'
import { useSettingsStore } from '@/store/settings-store'
import { HotkeyRecorder, type KeyCapture } from './HotkeyRecorder'
import { useModuleLocked } from './module-lock'

const GESTURE_HINTS: Record<Free3Gesture, string> = {
  click: 'One press.',
  double: 'A second press within 0.3 s.',
  long: 'Held for 0.4 s.'
}

/** Modifier labels of the layout -> the name of the key on this computer. */
const MODIFIER_CAPS: Record<string, string> = IS_MAC
  ? { Ctrl: 'Ctrl', Alt: 'Opt', Shift: 'Shift', Super: 'Cmd' }
  : { Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Super: 'Win' }

/**
 * A key of the layout as it reads on a key cap. A modifier always shows its
 * side — LCtrl, RCtrl — because the remote sends exactly that key.
 */
function keyCap(name: string): string {
  if (name in MODIFIER_CAPS) return `L${MODIFIER_CAPS[name]}`
  const right = name.startsWith('R') ? name.slice(1) : ''
  if (right in MODIFIER_CAPS) return `R${MODIFIER_CAPS[right]}`
  return formatKey(name)
}

/** The recorder takes any key here: the remote sends it, Runwa does not listen for it. */
const CAPTURE: KeyCapture = {
  modifier: free3ModifierOfCode,
  key: free3KeyOfCode,
  offered: FREE3_OFFERED_KEYS,
  cap: keyCap
}

function readableError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^Error invoking remote method '[^']+': Error: /, '') ||
    'Something went wrong. Please try again.'
}

/** How the device is reached, as the badge of the connection row says it. */
const LINK_NAMES: Record<Free3Link, string> = { usb: 'USB cable', bluetooth: 'Bluetooth' }

/** One line of what the connected device says about itself. */
function deviceSummary(status: Free3Status): string {
  const parts: string[] = []
  if (status.model) parts.push(status.model)
  if (status.firmware) parts.push(`firmware ${status.firmware}`)
  if (status.battery !== undefined) parts.push(`battery ${status.battery}%`)
  if (status.port) parts.push(`port ${status.port}`)
  if (status.address) parts.push(`Bluetooth address ${status.address}`)
  parts.push(
    status.layoutRead
      ? 'layout read from the device'
      : status.link === 'bluetooth'
        ? 'layout not read (over Bluetooth it takes firmware patch v4)'
        : 'layout not read (it takes firmware patch v3)'
  )
  return parts.join(' · ')
}

/** Runwa reaches the device over Bluetooth on Windows and macOS. */
const BLUETOOTH_WRITE = CURRENT_OS === 'windows' || CURRENT_OS === 'macos'

const DEVICE_NOTE =
  'While the cable is in, the buttons do not follow the layout: the device sends Ctrl+C, Ctrl+V and Ctrl+X. With firmware patch v4 the device reports its layout whenever it is found (v3: only over the cable), and the table below takes it, keeping only edits not written yet; otherwise the table shows what this computer wrote last, not what another computer may have written since. The layout is read for the position the slider is at: keep it at P.'

/** What to do when the device is not there. */
function absentHint(status: Free3Status): string {
  if (status.bluetooth === 'not_connected') {
    return 'The device is paired with this computer but is not connected to it now: it is asleep, switched off or connected to another computer. Press a button on it and refresh, or plug it in with a USB cable.'
  }
  if (status.bluetooth === 'not_paired') {
    return 'Plug the device in with a USB cable, or pair it with this computer over Bluetooth.'
  }
  return 'Plug the device in with a USB cable.'
}

/** Which way "Write to device" will send the layout, as far as the last look at the device tells. */
function writeHint(status: Free3Status | null): string {
  if (status?.connected && status.link === 'bluetooth') {
    return 'Write to device sends the table below over Bluetooth.'
  }
  if (status?.connected) return 'Write to device sends the table below over the USB cable.'
  return BLUETOOTH_WRITE
    ? 'Write to device looks for the device again, on the cable first and then over Bluetooth, and sends the table below.'
    : 'Write to device looks for the device on the USB cable again and sends the table below.'
}

/** True when the saved value differs from what the remote got last. */
function isPending(gesture: Free3Gesture, combo: string, writtenCombo: string): boolean {
  // An empty click is not written at all, so it is never waiting.
  return combo !== writtenCombo && (gesture !== 'click' || combo !== '')
}

/**
 * Settings page of the Free3 Remote module, in two parts. "Device" is the
 * remote itself: how it is connected - by cable or over Bluetooth - and
 * "Write to device", which sends the layout that way (the cable when it is
 * in, otherwise Bluetooth; Windows and macOS). "Buttons" is the layout:
 * one key combination for each button and gesture, kept in the module
 * config. The module also keeps the layout the remote has - read from it
 * when its firmware can report it (patch v4, over the cable v3), else what this computer wrote
 * last - and shows what differs.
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

  // A quiet look keeps what is shown until the answer comes.
  const refresh = useCallback(async (quiet = false): Promise<void> => {
    if (!quiet) setStatus(null)
    try {
      setStatus(await window.electronAPI.free3RemoteStatus())
    } catch (err) {
      setStatus({ connected: false, error: readableError(err) })
    }
  }, [])

  // Looking for the remote opens its serial port for a moment, or asks it
  // over Bluetooth: not while the module is switched off.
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
        link: result.link,
        port: result.port,
        firmware: result.firmware
      }))
    } catch (err) {
      setWriteError(readableError(err))
      // The device may be gone: show how it is connected now.
      void refresh(true)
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
        description={
          BLUETOOTH_WRITE
            ? `The layout is written over Bluetooth while the device is connected to this computer, or over a USB cable; with both, the cable is used. ${DEVICE_NOTE}`
            : `The layout is written over a USB cable and then used over Bluetooth. ${DEVICE_NOTE}`
        }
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
          <PanelRow title="Connected" description={deviceSummary(status)}>
            <Badge tone="accent">{LINK_NAMES[status.link ?? 'usb']}</Badge>
          </PanelRow>
        ) : (
          <PanelRow title="Not connected" description={absentHint(status)} />
        )}
        <PanelRow title="Layout" description={writeHint(locked ? null : status)}>
          <Button data-vim-item="free3:write"
            variant="primary"
            disabled={writing}
            onClick={() => void write()}
            icon={<Upload size={12} />}
          >
            {writing ? 'Writing…' : pending > 0 ? `Write to device (${pending} new)` : 'Write to device'}
          </Button>
        </PanelRow>
      </Panel>
      {writeError && (
        <Notice role="alert" tone="error">
          {writeError}
        </Notice>
      )}
      {writeResult && !writeError && (
        <Notice tone="neutral" role="status">
          {writeResult.link === 'bluetooth'
            ? 'The layout is in the device, written over Bluetooth. The buttons follow it from the next press.'
            : 'The layout is in the device, written over the USB cable. Unplug the cable to use it over Bluetooth.'}
        </Notice>
      )}

      <SectionTitle
        flush
        className="mt-4"
        title="Buttons"
        description={
          <>
            Click a field and press a key or a combination. Any key will do, also a
            modifier on its own: it is taken when you release it, and the left key is
            told from the right one. F13–F24 are a good choice — no keyboard has them,
            so only the device can trigger what you bind to them; while a field is
            recording they are offered as buttons, with Esc, Backspace and Delete, which
            the field uses itself. A button with a double click waits 0.3 s before sending its click; one
            with only a hold sends its click on release; one with neither sends it at
            once. Leave Double click or Hold empty to switch that gesture off. An empty
            Click is not written: the button keeps the click it has.
          </>
        }
      />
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
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setError(null), [combo])

  // The recorder hands over the keys in the order they were pressed; the
  // parser checks them and puts them into the stored form.
  const record = (pressed: string): void => {
    const parsed = parseFree3Combo(pressed)
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    setError(null)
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
      <HotkeyRecorder
        value={combo}
        onChange={record}
        capture={CAPTURE}
        emptyLabel={gesture === 'click' ? 'Not changed' : 'Off'}
        vimItem={`free3:combo:${button}:${gesture}`}
        label={`${label} of button ${button}`}
        align="end"
      />
    </PanelRow>
  )
}
