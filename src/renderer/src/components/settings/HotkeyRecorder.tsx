import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Button, HotkeyButton, IconButton } from '@bedware/ui'
import { RotateCcw, X } from '@/lib/lucide-icons'
import { keyEventToAccelerator } from '@/lib/hotkey'
import { tokenizeHotkey } from '@/lib/hotkey-display'

/**
 * Recording any keys at all — for a combination a device sends, not a
 * hotkey Runwa listens for. A hotkey must not fire on a bare modifier or
 * while typing; what a device sends may be anything, down to one modifier.
 * Keys are named by `KeyboardEvent.code`, the physical key: that tells the
 * left modifier from the right one and does not depend on the layout.
 */
export interface KeyCapture {
  /** Name of the modifier with this code; null for any other key. */
  modifier: (code: string) => string | null
  /** Name of the key with this code; null when it cannot be used. */
  key: (code: string) => string | null
  /**
   * Keys offered as buttons while recording: the ones a keyboard lacks, and
   * the ones the recorder uses itself (Esc, Backspace, Delete).
   */
  offered?: readonly string[]
  /** What a stored name looks like on a key cap. Default: as stored. */
  cap?: (name: string) => string
}

interface Props {
  value: string
  onChange: (v: string) => void
  /** When provided, a reset icon appears if the current value differs. */
  defaultValue?: string
  /** Record any keys instead of a Runwa hotkey. */
  capture?: KeyCapture
  /** Shown when nothing is set. */
  emptyLabel?: string
  /** Prefix of the names the keyboard navigation knows the controls by. */
  vimItem?: string
  /** Accessible name of the record button. */
  label?: string
  /** Which edge the controls line up on: `end` at the right of a row. */
  align?: 'start' | 'end'
}

/**
 * Click-to-record key input. On focus it listens for keys; Escape cancels,
 * Backspace / Delete clear.
 *
 * As a hotkey (the default) it saves an Electron Accelerator on the first
 * valid chord: modifiers plus a key, or one key that typing cannot produce.
 *
 * With `capture` it saves whatever is pressed: a key with the modifiers
 * held, a key alone, or modifiers alone. A combination ends at its
 * non-modifier key; one made of modifiers only ends when the first of them
 * is released, since until then another key may follow.
 */
export function HotkeyRecorder({
  value,
  onChange,
  defaultValue,
  capture,
  emptyLabel = 'Click to record',
  vimItem = 'hotkey',
  label,
  align = 'start'
}: Props) {
  const [recording, setRecording] = useState(false)
  // Modifiers held so far, in press order (capture only). The ref is what
  // the handlers read: two key events can arrive between two renders.
  const [held, setHeldState] = useState<string[]>([])
  const heldRef = useRef<string[]>([])
  const buttonRef = useRef<HTMLButtonElement>(null)

  const setHeld = (next: string[]): void => {
    heldRef.current = next
    setHeldState(next)
  }

  const startRecording = (): void => {
    setHeld([])
    setRecording(true)
    setTimeout(() => buttonRef.current?.focus(), 0)
  }

  const stopRecording = (): void => {
    setRecording(false)
    setHeld([])
  }

  const finish = (next: string): void => {
    onChange(next)
    stopRecording()
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (!recording) return
    e.preventDefault()
    e.stopPropagation()

    if (capture) {
      if (e.repeat) return
      const modifier = capture.modifier(e.code)
      if (modifier) {
        if (!heldRef.current.includes(modifier)) setHeld([...heldRef.current, modifier])
        return
      }
      // Alone, these three keep their meaning here. To record one of them,
      // hold a modifier or pick it from the offered keys.
      if (heldRef.current.length === 0) {
        if (e.key === 'Escape') return stopRecording()
        if (e.key === 'Backspace' || e.key === 'Delete') return finish('')
      }
      const key = capture.key(e.code)
      if (key) finish([...heldRef.current, key].join('+'))
      // A key that cannot be used: forget the modifiers too, so that
      // releasing them does not record them alone.
      else setHeld([])
      return
    }

    if (e.key === 'Escape') {
      stopRecording()
      return
    }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      finish('')
      return
    }

    const accel = keyEventToAccelerator(e)
    if (accel) finish(accel)
  }

  const onKeyUp = (e: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (!recording || !capture) return
    e.preventDefault()
    e.stopPropagation()
    const modifier = capture.modifier(e.code)
    if (modifier && heldRef.current.includes(modifier)) finish(heldRef.current.join('+'))
  }

  const cap = capture?.cap ?? ((name: string) => name)
  const keys = capture
    ? value
        .split('+')
        .filter((name) => name !== '')
        .map(cap)
    : tokenizeHotkey(value)
  const isCustom = defaultValue !== undefined && value !== defaultValue
  const offered = recording ? capture?.offered : undefined

  return (
    <div className={`flex flex-col gap-1.5 ${align === 'end' ? 'items-end' : 'items-start'}`}>
      <div className="flex items-center gap-1.5">
        {isCustom && (
          <IconButton data-vim-item={`${vimItem}:reset`}
            label="Reset to default"
            size={20}
            onClick={() => onChange(defaultValue)}
          >
            <RotateCcw size={10} />
          </IconButton>
        )}
        <HotkeyButton data-vim-item={`${vimItem}:record`}
          ref={buttonRef}
          keys={keys}
          recording={recording}
          emptyLabel={emptyLabel}
          recordingLabel={held.length > 0 ? `${held.map(cap).join(' + ')} + …` : undefined}
          aria-label={label}
          onBlur={stopRecording}
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onClick={startRecording}
        />
        {value && !recording && (
          <IconButton data-vim-item={`${vimItem}:clear`}
            label={capture ? 'Clear' : 'Clear hotkey'}
            onClick={() => onChange('')}
          >
            <X size={14} />
          </IconButton>
        )}
      </div>
      {offered && offered.length > 0 && (
        <div className={`flex max-w-72 flex-wrap gap-1 ${align === 'end' ? 'justify-end' : ''}`}>
          {offered.map((name) => (
            <Button
              key={name}
              size="sm"
              variant="ghost"
              tabIndex={-1}
              // The recording ends when the record button loses the focus:
              // keep it there while one of these is clicked.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => finish([...heldRef.current, name].join('+'))}
            >
              {cap(name)}
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}
