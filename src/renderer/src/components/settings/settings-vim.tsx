import { useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { Hint, HintBar, RowKey } from '@bedware/ui'
import {
  KeysHelp,
  VimFormHintBar,
  VimFormKeysHelp,
  createVimKeymap,
  hintAlphabet,
  hintIndex,
  hintLabels,
  useVimForm,
  useVimFormHints,
  useVimFormLabelCount,
  useVimFormMode,
  useVimFormSnapshot,
  vimFormCommandsInOrder,
  vimFormKeymap,
  vimKeyCaps,
  vimKeyCapsAll,
  withHints,
  type VimFormController,
  type VimKeymap,
  type VimMode
} from '@bedware/ui/vim-form'

// Settings' Vim keys in two places, as in Vimperium's Settings.
//
// The section list first: each section wears a letter from its name
// (General g, App Search a…), typing it goes into that section; ↓/↑ (and
// J/K) step through the sections, Enter goes into the one shown. Esc there
// closes the window.
//
// In a section: j/k, Ctrl+D/U and gg/G scroll it as a page scrolls; ↓/↑ and
// Tab walk a cursor through the settings on screen, which wear labels (only
// those on screen, so one letter each); h/l change the one under it. Esc goes
// back to the list; from a text field the first Esc only leaves the field.

/** A section's keys: the form's, with j/k and the page keys scrolling. */
export const SECTION_KEYMAP: VimKeymap = vimFormKeymap({
  // No search over the settings, no row with something to copy.
  omit: ['filter', 'row-copy'],
  // First, so j/k, gg/G and Ctrl+D/U are theirs and not the cursor's.
  extra: [
    { keys: 'j', command: 'scroll-down' },
    { keys: 'k', command: 'scroll-up' },
    { keys: '<C-d>', command: 'scroll-half-down' },
    { keys: '<C-u>', command: 'scroll-half-up' },
    { keys: 'gg', command: 'scroll-top' },
    { keys: 'G', command: 'scroll-bottom' }
  ]
})

/** The section list's keys take no lowercase letter: the letters are the sections'. */
export const LIST_KEYMAP: VimKeymap = createVimKeymap([
  { keys: '<Down>', command: 'section-next' },
  { keys: '<Up>', command: 'section-prev' },
  { keys: 'J', command: 'section-next' },
  { keys: 'K', command: 'section-prev' },
  { keys: '<CR>', command: 'section-open' },
  { keys: '<Right>', command: 'section-open' },
  { keys: '<Tab>', command: 'section-open' },
  { keys: '<Space>', command: 'section-open' },
  { keys: '?', command: 'help' }
])

const LIST_COMMAND_LABELS: Record<string, string> = {
  'section-next': 'Next section',
  'section-prev': 'Previous section',
  'section-open': 'Into the section',
  help: "Settings' keys"
}

export type SettingsZone = 'list' | 'section'

export interface SettingsVim {
  form: VimFormController
  mode: VimMode | null
  pending: string
  zone: SettingsZone
  setZone: (zone: SettingsZone) => void
  /** The settings' labels in a section (VimFormLabels). */
  labels: string[]
  /** Each section's letter, in `sections` order. */
  sectionLabels: string[]
  helpOpen: boolean
  setHelpOpen: (open: boolean) => void
}

export function useSettingsVim({
  root,
  scrollRoot,
  sections,
  sectionNames,
  current,
  initialZone,
  onSection
}: {
  root: HTMLElement | null
  scrollRoot: HTMLElement | null
  /** Every section in the sidebar's order, top to bottom. */
  sections: readonly string[]
  /** Their names, for their letters. */
  sectionNames: readonly string[]
  current: string
  initialZone: SettingsZone
  onSection: (section: string) => void
}): SettingsVim {
  const [zone, setZone] = useState<SettingsZone>(initialZone)
  const [helpOpen, setHelpOpen] = useState(false)
  const helpOpenRef = useRef(helpOpen)
  helpOpenRef.current = helpOpen
  const inList = zone === 'list'

  const form = useVimForm({
    enabled: !inList,
    root,
    scrollRoot,
    resetKey: current,
    labels: 'visible'
  })
  const labelCount = useVimFormLabelCount(form)
  const hints = useVimFormHints(SECTION_KEYMAP, labelCount)
  const sectionLabels = useMemo(
    () => hintLabels(sectionNames, hintAlphabet(LIST_KEYMAP)),
    [sectionNames]
  )
  const listKeymap = useMemo(() => withHints(LIST_KEYMAP, sectionLabels), [sectionLabels])

  const step = (delta: 1 | -1): void => {
    const at = Math.max(0, sections.indexOf(current))
    onSection(sections[(at + delta + sections.length) % sections.length])
  }

  const run = (command: string): void => {
    const hinted = hintIndex(command)
    if (hinted !== null) {
      if (inList) {
        const section = sections[hinted]
        if (section) {
          onSection(section)
          setZone('section')
        }
        return
      }
      if (!form.getSnapshot().overlayOpen) form.pickLabel(hinted)
      return
    }
    if (command === 'help') {
      setHelpOpen((shown) => !shown)
      return
    }
    // While the keys' table is up, nothing under it moves: ? or Esc closes it.
    if (helpOpenRef.current) return
    switch (command) {
      case 'section-next':
        step(1)
        return
      case 'section-prev':
        step(-1)
        return
      case 'section-open':
        setZone('section')
        return
    }
    // An open list steps with j / k as with the arrows.
    if (form.getSnapshot().overlayOpen && (command === 'scroll-down' || command === 'scroll-up')) {
      form.run(command === 'scroll-down' ? 'cursor-down' : 'cursor-up')
      return
    }
    form.run(command)
  }

  const escape = (from: 'insert' | 'command'): void => {
    // From a text field the first Esc only leaves it.
    if (from === 'insert') return
    if (form.escapeOverlay()) return
    if (helpOpenRef.current) {
      setHelpOpen(false)
      return
    }
    if (!inList) {
      setZone('list')
      return
    }
    window.close()
  }

  const vim = useVimFormMode({
    keymap: inList ? listKeymap : hints.keymap,
    popup: window,
    anyField: true,
    // A dialog in the same document and a shortcut being recorded keep every key.
    passThrough: () => document.querySelector('[aria-modal="true"], [data-recording]') != null,
    onCommand: run,
    onEscape: escape
  })

  return {
    form,
    mode: vim.mode,
    pending: vim.pending,
    zone,
    // The form on before anything asks it for a cursor.
    setZone: (next) => flushSync(() => setZone(next)),
    labels: hints.labels,
    sectionLabels,
    helpOpen,
    setHelpOpen
  }
}

/** A section's letter over its icon's top-left corner, where a setting's label sits. */
export function SectionLetter({ label, mode, pending }: { label?: string; mode: VimMode | null; pending: string }) {
  if (mode !== 'command' || !label) return null
  const typed = pending && label.startsWith(pending) ? pending.length : 0
  const faded = !!pending && !typed
  return (
    <span aria-hidden="true" className="absolute pointer-events-none" style={{ left: -6, top: -7 }}>
      <RowKey className={`bw-vimlabel z-10 transition-opacity${faded ? ' opacity-30' : ''}`}>
        {typed > 0 && <span className="bw-vimlabel__typed">{label.slice(0, typed)}</span>}
        {label.slice(typed)}
      </RowKey>
    </span>
  )
}

/** The hint bar: the list's keys, or the section's. */
export function SettingsHintBar({ vim }: { vim: SettingsVim }) {
  const { overlayOpen } = useVimFormSnapshot(vim.form)
  if (!vim.mode) return null
  if (vim.zone === 'list' && vim.mode === 'command') {
    const caps = (...commands: string[]): string[] => vimKeyCaps(LIST_KEYMAP, ...commands)
    return (
      <HintBar wrap>
        <Hint label="Section" keys={caps('section-next', 'section-prev')} />
        <Hint label="Into it" keys={caps('section-open')} />
        {vim.sectionLabels[0] && <Hint label="Go to" keys={[vim.sectionLabels[0]]} />}
        <Hint label="Close" keys={['Esc']} />
        <Hint label="Keys" keys={caps('help')} />
      </HintBar>
    )
  }
  return (
    <VimFormHintBar
      form={vim.form}
      keymap={SECTION_KEYMAP}
      mode={vim.mode}
      firstLabel={vim.labels[0]}
      escapeLeavesField
      // Esc out of a section goes back to the list; out of an open list it closes the list.
      texts={overlayOpen ? undefined : { close: 'Sections' }}
    >
      <Hint label="Scroll" keys={vimKeyCaps(SECTION_KEYMAP, 'scroll-down', 'scroll-up')} />
    </VimFormHintBar>
  )
}

/** ?'s table: the list's keys, or the section's. */
export function SettingsKeysHelp({ vim }: { vim: SettingsVim }) {
  if (!vim.helpOpen) return null
  const close = (): void => vim.setHelpOpen(false)
  if (vim.zone === 'list') {
    return (
      <KeysHelp
        rows={[
          ...Object.keys(LIST_COMMAND_LABELS).map((command) => ({
            keys: vimKeyCapsAll(LIST_KEYMAP, command).join('  '),
            what: LIST_COMMAND_LABELS[command]
          })),
          { keys: vim.sectionLabels.join(' '), what: 'Into a section by its letter' },
          { keys: 'Esc', what: 'Close' }
        ]}
        onClose={close}
      />
    )
  }
  return (
    <VimFormKeysHelp
      keymap={SECTION_KEYMAP}
      commands={vimFormCommandsInOrder({ scroll: true })}
      firstLabel={vim.labels[0]}
      onClose={close}
    >
      <p className="text-xs text-muted-foreground mt-2">Esc — back to the sections.</p>
    </VimFormKeysHelp>
  )
}
