import { useEffect, useState } from 'react'
import { Button, Checkbox, Notice, PageHeader, Panel, SectionTitle } from '@bedware/ui'
import type { ModuleConfigField, ModuleConfigValue } from '@shared/types'
import { KEYBOARD_REMAP_ID } from '@shared/keyboard-remap'
import { useSettingsStore } from '@/store/settings-store'
import { CURRENT_OS } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { HotkeyRow } from './HotkeyRow'
import { settingsPageNumber } from './Sidebar'
import { ConfigField } from './ConfigField'
import { KeyboardRemapSection } from './KeyboardRemapSection'
import { FlashcardsLlmPromptSection } from './FlashcardsLlmPromptSection'
import { PermissionSection } from './PermissionSection'
import { UserCommandsSection } from './UserCommandsSection'
import { AutoDarkModeSection } from './AutoDarkModeSection'
import { Free3RemoteSection } from './Free3RemoteSection'
import { WindowSwitcherIgnoreSection } from './WindowSwitcherIgnoreSection'
import { ModuleLockContext } from './module-lock'
import { NotificationsSection } from './NotificationsSection'
import { CloudSyncSection } from './CloudSyncSection'
import { CLOUD_SYNC_ID } from '@shared/cloud-sync'
import { NOTIFICATIONS_ID } from '@shared/notifications'
import { FREE3_ID } from '@shared/free3-remote'

interface Props {
  moduleId: string
}

/**
 * Modules whose config fields are edited by a purpose-built section below
 * instead of the generic field list.
 */
const CUSTOM_CONFIG_MODULE_IDS = new Set(['auto-dark-mode', FREE3_ID, CLOUD_SYNC_ID])

/**
 * Chords from keyboard-rules.yaml whose `open_module` rule opens `moduleId`
 * on this OS. Read when the module's page opens, so an edit + Reload in the
 * Keyboard Remap page shows up the next time this page is visited. Empty
 * while the remap module is off — its rules aren't running then.
 */
function useRemapTriggers(moduleId: string): string[] {
  const remapEnabled = useSettingsStore(
    (s) => s.modules.find((m) => m.id === KEYBOARD_REMAP_ID)?.enabled === true
  )
  const [triggers, setTriggers] = useState<string[]>([])

  useEffect(() => {
    if (!remapEnabled) {
      setTriggers([])
      return
    }
    let cancelled = false
    void window.electronAPI
      .keyboardRemapGetRules()
      .then((view) => {
        if (cancelled) return
        const found = view.triggers.flatMap((t) => [
          ...(t.onTapOpenModule === moduleId ? [`${t.name} (tap)`] : []),
          ...(t.combos ?? [])
            .filter((c) => c.openModule === moduleId && (!c.os || osMatches(c.os)))
            .map((c) => c.trigger)
        ])
        setTriggers(found)
      })
      .catch(() => {
        if (!cancelled) setTriggers([])
      })
    return () => {
      cancelled = true
    }
  }, [moduleId, remapEnabled])

  return triggers
}

/** Same aliases the native parser accepts for a rule's `os:` filter. */
function osMatches(os: string): boolean {
  const o = os.trim().toLowerCase()
  if (CURRENT_OS === 'macos') return o === 'macos' || o === 'mac' || o === 'darwin'
  if (CURRENT_OS === 'windows') return o === 'windows' || o === 'win' || o === 'win32'
  return o === 'linux'
}

/**
 * Right-pane content for a single module: the page header (its number in
 * the sidebar, name and description from the manifest), then hotkeys,
 * config and per-module sections.
 *
 * A module that is switched off shows the same page, locked: a notice with
 * a "Turn on" button on top, and everything below it readable but not
 * editable (see module-lock.ts). The sections only read on mount — lists,
 * file paths, parsed rules — so showing them starts nothing in the module.
 */
export function ModulePanel({ moduleId }: Props) {
  const modules = useSettingsStore((s) => s.modules)
  const module = modules.find((m) => m.id === moduleId)
  const setHotkey = useSettingsStore((s) => s.setModuleHotkey)
  const setConfig = useSettingsStore((s) => s.setModuleConfig)
  const setEnabled = useSettingsStore((s) => s.setModuleEnabled)
  const remapTriggers = useRemapTriggers(moduleId)

  if (!module) return null

  const locked = !module.enabled

  return (
    <div className="flex flex-col gap-4 max-w-2xl">
      <PageHeader
        number={settingsPageNumber(`module:${module.id}`, modules)}
        title={module.name}
        description={module.description}
      />

      {locked && (
        <Notice
          tone="neutral"
          title={`${module.name} is turned off`}
          side={
            <Button data-vim-item="module:turn-on" size="sm" onClick={() => void setEnabled(module.id, true)}>
              Turn on
            </Button>
          }
        >
          Its settings are shown below, but they can’t be changed until the
          module is on.
        </Notice>
      )}

      <ModuleLockContext.Provider value={locked}>
        <fieldset
          disabled={locked}
          inert={locked}
          aria-label={`${module.name} settings`}
          className="flex flex-col gap-4 min-w-0"
        >
      {module.supportsDirectLaunch && (
        <Panel>
          <HotkeyRow
            title="Direct-launch hotkey"
            scope="Global"
            description={`Triggers ${module.name} from anywhere.`}
            value={module.directLaunchHotkey ?? ''}
            defaultValue={module.defaultDirectLaunchHotkey}
            onChange={(v) => void setHotkey(module.id, v || undefined)}
            moduleId={module.id}
            remapTriggers={remapTriggers}
          />
        </Panel>
      )}

      {!CUSTOM_CONFIG_MODULE_IDS.has(module.id) && module.configFields && (() => {
        // Drop fields gated to other operating systems — e.g. App
        // Search's "Store / UWP apps" and "Desktop shortcuts" are
        // Windows-only enumeration sources and would just confuse a mac
        // user with toggles that do nothing.
        const visible = module.configFields.filter(
          (f) => !f.os || f.os === CURRENT_OS
        )
        if (visible.length === 0) return null
        // Walk the visible list in declaration order, peeling off
        // contiguous runs of fields that share the same `group` value.
        // Anything without a group renders as a standalone row. Order is
        // preserved so module authors get predictable layout from the
        // schema — no surprise re-sorts when they add a grouped field.
        const blocks: Array<
          | { kind: 'single'; field: ModuleConfigField }
          | { kind: 'group'; label: string; fields: ModuleConfigField[] }
        > = []
        for (const f of visible) {
          if (!f.group) {
            blocks.push({ kind: 'single', field: f })
            continue
          }
          const last = blocks[blocks.length - 1]
          if (last && last.kind === 'group' && last.label === f.group) {
            last.fields.push(f)
          } else {
            blocks.push({ kind: 'group', label: f.group, fields: [f] })
          }
        }
        return (
          <div className="flex flex-col gap-3">
            {blocks.map((block, i) =>
              block.kind === 'single' ? (
                <ConfigField
                  key={block.field.key}
                  field={block.field}
                  value={module.config[block.field.key]}
                  onChange={(value) =>
                    void setConfig(module.id, { [block.field.key]: value })
                  }
                  onAction={(key) =>
                    void window.electronAPI.modulesAction(module.id, key)
                  }
                />
              ) : (
                <ConfigGroup
                  key={`group:${block.label}:${i}`}
                  label={block.label}
                  fields={block.fields}
                  values={module.config}
                  onPatch={(patch) => void setConfig(module.id, patch)}
                  onAction={(key) =>
                    void window.electronAPI.modulesAction(module.id, key)
                  }
                />
              )
            )}
          </div>
        )
      })()}

      {module.id === 'keyboard-remap' && <KeyboardRemapSection />}

      {module.id === 'auto-dark-mode' && <AutoDarkModeSection />}

      {module.id === FREE3_ID && <Free3RemoteSection />}

      {module.id === NOTIFICATIONS_ID && <NotificationsSection />}

      {module.id === CLOUD_SYNC_ID && <CloudSyncSection />}

      {module.id === 'flashcards' && <FlashcardsLlmPromptSection />}

      {module.id === 'user-commands' && <UserCommandsSection />}

      {module.id === 'window-switcher' && (
        <WindowSwitcherIgnoreSection />
      )}

      {module.id === 'window-switcher' && (
        <PermissionSection
          heading="Permissions"
          description="macOS Screen Recording access is needed to read window titles. Relaunch runwa after granting."
          rows={[
            {
              name: 'screenRecording',
              title: 'Screen recording',
              description:
                'Required for CGWindowList to return window titles — without it, entries fall back to the process name.'
            }
          ]}
        />
      )}
        </fieldset>
      </ModuleLockContext.Provider>
    </div>
  )
}

/**
 * Renders a labeled cluster of related fields with a master "toggle all"
 * checkbox in the header. The master is:
 *   - checked  → every checkbox in the group is on
 *   - unchecked → every checkbox in the group is off
 *   - mixed (rendered as a dash) → some on, some off
 * Clicking the master in any state flips the whole group on (when all
 * are off OR mixed) or off (when all are on). One IPC round-trip
 * regardless of how many fields are in the group — the patch object
 * batches them.
 *
 * Non-checkbox fields inside a group are still rendered and edited
 * individually; the master only governs checkboxes (the only field
 * type where "all on / all off" has a meaning today).
 */
interface ConfigGroupProps {
  label: string
  fields: ModuleConfigField[]
  values: Record<string, ModuleConfigValue>
  onPatch: (patch: Record<string, ModuleConfigValue>) => void
  onAction: (key: string) => void
}

function ConfigGroup({ label, fields, values, onPatch, onAction }: ConfigGroupProps) {
  const checkboxFields = fields.filter(
    (f): f is Extract<ModuleConfigField, { type: 'checkbox' }> =>
      f.type === 'checkbox'
  )
  const checkedFlags = checkboxFields.map((f) => {
    if (f.readOnly === true) return Boolean(f.defaultValue)
    const v = values[f.key]
    return typeof v === 'boolean' ? v : f.defaultValue
  })
  const allOn = checkedFlags.length > 0 && checkedFlags.every(Boolean)
  const noneOn = checkedFlags.every((v) => !v)
  const mixed = !allOn && !noneOn
  // The master only governs editable checkboxes. When every checkbox in
  // the group is read-only (e.g. command-palette's Settings group),
  // the master is locked too — there's nothing for it to flip.
  const editableFields = checkboxFields.filter((f) => f.readOnly !== true)
  const masterReadOnly = editableFields.length === 0
  // Mixed and all-off both flip to all-on; only all-on flips to all-off.
  // Matches the "click to fully enable, click again to fully disable"
  // intuition users have from system Settings panes.
  const toggleAll = (): void => {
    if (masterReadOnly) return
    const next = !allOn
    const patch: Record<string, ModuleConfigValue> = {}
    for (const f of editableFields) patch[f.key] = next
    onPatch(patch)
  }

  // If the group has no checkboxes at all (e.g. action-only group like
  // flashcards' "Decks" cluster), there's no meaningful "toggle all"
  // operation — render the label as a plain section header instead of
  // a fake disabled-looking checkbox row.
  const hasCheckboxes = checkboxFields.length > 0

  return (
    <Panel className="flex flex-col gap-3 p-3">
      {hasCheckboxes ? (
        <Checkbox data-vim-item={`group:${label}`}
          checked={mixed ? 'mixed' : allOn}
          disabled={masterReadOnly}
          onChange={toggleAll}
          label={<SectionTitle level={2} flush title={label} />}
          title={masterReadOnly ? 'Built-in — always on.' : undefined}
        />
      ) : (
        <SectionTitle level={2} title={label} />
      )}
      <div className={cn('flex flex-col gap-3', hasCheckboxes && 'pl-7')}>
        {fields.map((field) => (
          <ConfigField
            key={field.key}
            field={field}
            value={values[field.key]}
            onChange={(value) => onPatch({ [field.key]: value })}
            onAction={onAction}
          />
        ))}
      </div>
    </Panel>
  )
}
