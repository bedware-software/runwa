import { useEffect, useMemo, useState } from 'react'
import { VimFormContext, VimFormLabels } from '@bedware/ui/vim-form'
import { useSettingsStore } from '@/store/settings-store'
import { applyTheme } from '@/lib/theme'
import { syncWindowBorder } from '@/lib/window-border'
import { Sidebar, settingsTabOrder, type SettingsTab } from './Sidebar'
import { SettingsTitleBar } from './SettingsTitleBar'
import { GeneralPanel } from './GeneralPanel'
import { AboutPanel } from './AboutPanel'
import { ModulePanel } from './ModulesPanel'
import { SettingsHintBar, SettingsKeysHelp, useSettingsVim } from './settings-vim'

/**
 * Hash form is `#settings` or `#settings?tab=<id>` — the latter is how
 * main deep-links a freshly-opened window to a specific pane (e.g. the
 * tray's "About" / "Check for updates" entries). We parse it at mount
 * time so the first render already shows the right tab without a flash
 * of "General".
 */
function initialTabFromHash(): SettingsTab {
  const hash = window.location.hash.replace(/^#/, '')
  const q = hash.indexOf('?')
  if (q === -1) return 'general'
  const params = new URLSearchParams(hash.slice(q + 1))
  const tab = params.get('tab')
  if (tab === 'about' || tab === 'general') return tab
  if (tab && tab.startsWith('module:')) return tab as SettingsTab
  return 'general'
}

/** Opened for a section (the tray's About, a module's link) it starts in that section. */
function linkedToSection(): boolean {
  return window.location.hash.includes('?')
}

export function SettingsApp() {
  const [tab, setTab] = useState<SettingsTab>(() => initialTabFromHash())
  const hydrate = useSettingsStore((s) => s.hydrate)
  const applyServerSettings = useSettingsStore((s) => s.applyServerSettings)
  const theme = useSettingsStore((s) => s.settings?.theme ?? 'system')
  const lightBackground = useSettingsStore((s) => s.settings?.lightBackground ?? 'white')
  const isHydrated = useSettingsStore((s) => s.isHydrated)
  const modules = useSettingsStore((s) => s.modules)
  // The page: it holds the form and is what scrolls.
  const [scroller, setScroller] = useState<HTMLElement | null>(null)

  useEffect(() => {
    void hydrate()
  }, [hydrate])

  useEffect(() => {
    applyTheme(theme, lightBackground)
  }, [theme, lightBackground])

  // Windows: DWM's window border in the theme's frame color (no CSS frame
  // here — the window edge is the frame).
  useEffect(() => syncWindowBorder('border border-border bg-card'), [])

  useEffect(() => {
    const unsub = window.electronAPI.onSettingsChanged((settings) => {
      applyServerSettings(settings)
    })
    return unsub
  }, [applyServerSettings])

  const order = useMemo(() => settingsTabOrder(modules), [modules])
  const names = useMemo(
    () =>
      order.map((t) =>
        t === 'general'
          ? 'General'
          : t === 'about'
            ? 'About'
            : (modules.find((m) => `module:${m.id}` === t)?.name ?? t)
      ),
    [order, modules]
  )

  // Vim keys, as in Vimperium's Settings (settings-vim.tsx): the section list
  // first, each section on a letter; in a section the keys scroll it and a
  // cursor walks the settings on screen. The mechanism is the design system's
  // `@bedware/ui/vim-form`.
  const vim = useSettingsVim({
    root: scroller,
    scrollRoot: scroller,
    sections: order,
    sectionNames: names,
    current: tab,
    initialZone: linkedToSection() ? 'section' : 'list',
    onSection: (next) => setTab(next as SettingsTab)
  })

  // Main can deep-link us to a specific tab — the tray's "About" /
  // "Check for updates" entries both route here via `settings:open-tab`.
  const { setZone } = vim
  useEffect(() => {
    const unsub = window.electronAPI.onOpenSettingsTab((next) => {
      setTab(next)
      setZone('section')
    })
    return unsub
  }, [setZone])

  if (!isHydrated) {
    return (
      <div className="h-full bg-card text-muted-foreground flex flex-col">
        <SettingsTitleBar />
        <div className="flex-1 flex items-center justify-center text-sm">Loading…</div>
      </div>
    )
  }

  return (
    <VimFormContext.Provider value={vim.form}>
      <div data-vim-form="" className="relative h-full flex flex-col bg-card text-foreground">
        <SettingsTitleBar />
        <div className="flex-1 min-h-0 flex overflow-hidden">
          <Sidebar
            current={tab}
            onChange={setTab}
            letters={vim.zone === 'list' ? vim.sectionLabels : undefined}
            mode={vim.mode}
            pending={vim.pending}
          />
          {/* `relative`: the labels of the page's controls are drawn inside
              it, so they scroll with them. A click in the page takes the keys
              there. */}
          <main
            ref={setScroller}
            onMouseDownCapture={() => {
              if (vim.zone !== 'section') setZone('section')
            }}
            className="relative flex-1 p-6 overflow-y-auto"
          >
            {tab === 'general' && <GeneralPanel />}
            {tab === 'about' && <AboutPanel />}
            {tab.startsWith('module:') && (
              <ModulePanel moduleId={tab.slice(7)} />
            )}
          </main>
        </div>
        <SettingsHintBar vim={vim} />
        <SettingsKeysHelp vim={vim} />
        <VimFormLabels
          form={vim.form}
          labels={vim.zone === 'section' ? vim.labels : []}
          mode={vim.mode}
          pending={vim.pending}
        />
      </div>
    </VimFormContext.Provider>
  )
}
