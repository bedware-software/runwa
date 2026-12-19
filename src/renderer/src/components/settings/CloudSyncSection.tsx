import { useCallback, useEffect, useState } from 'react'
import { Button, InputField, Label, Notice } from '@bedware/ui'
import { CLOUD_SYNC_ID, type CloudSyncInfo } from '@shared/cloud-sync'
import { FolderOpen, FolderPen, RefreshCw } from '@/lib/lucide-icons'
import { useSettingsStore } from '@/store/settings-store'
import { ConfigField } from './ConfigField'
import { useModuleLocked } from './module-lock'

function readableError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function lastSyncText(info: CloudSyncInfo): string {
  if (info.state === 'syncing') return 'Syncing…'
  if (!info.lastSync) return 'Not synced yet.'
  const minutes = Math.floor((Date.now() - info.lastSync) / 60000)
  if (minutes < 1) return 'Synced just now.'
  if (minutes < 60) return `Synced ${minutes} min ago.`
  return `Synced ${new Date(info.lastSync).toLocaleString()}.`
}

/** Folder, status and categories of the Cloud Sync module. Picking a folder and the questions
 * about it are native dialogs owned by main. */
export function CloudSyncSection() {
  const locked = useModuleLocked()
  const [info, setInfo] = useState<CloudSyncInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const module = useSettingsStore((s) => s.modules.find((m) => m.id === CLOUD_SYNC_ID))
  const setConfig = useSettingsStore((s) => s.setModuleConfig)

  useEffect(() => {
    let cancelled = false
    void window.electronAPI
      .cloudSyncGetInfo()
      .then((next) => {
        if (!cancelled) setInfo(next)
      })
      .catch(() => {})
    const off = window.electronAPI.onCloudSyncStatus(setInfo)
    return () => {
      cancelled = true
      off()
    }
  }, [])

  const run = useCallback(async (work: () => Promise<CloudSyncInfo | null>) => {
    setBusy(true)
    setError(null)
    try {
      const next = await work()
      if (next) setInfo(next)
    } catch (err) {
      setError(readableError(err))
    } finally {
      setBusy(false)
    }
  }, [])

  const hasFolder = !!info?.folderPath

  return (
    <div className="flex flex-col gap-3">
      <div>
        <Label description="Runwa writes one small file per computer here and reads the others’. The folder can be shared with other apps.">
          Sync folder
        </Label>
        {hasFolder ? (
          <div className="flex items-center gap-2">
            <InputField
              type="text"
              size="sm"
              mono
              readOnly
              disabled={locked}
              value={info?.folderPath ?? ''}
              title={info?.folderPath}
              aria-label="Sync folder"
              onFocus={(e) => e.currentTarget.select()}
              boxClassName="flex-1 min-w-0"
              className="text-xs truncate"
            />
            <Button data-vim-item="sync:open"
              onClick={() => void window.electronAPI.cloudSyncOpenFolder()}
              title="Open the folder in Finder / Explorer."
              icon={<FolderOpen size={12} />}
              className="shrink-0"
            >
              Open
            </Button>
            <Button data-vim-item="sync:change"
              onClick={() => void run(() => window.electronAPI.cloudSyncChooseFolder())}
              disabled={busy}
              icon={<FolderPen size={12} />}
              className="shrink-0"
            >
              Change…
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            {info?.suggestedFolder && (
              <Button data-vim-item="sync:icloud"
                variant="primary"
                onClick={() => void run(() => window.electronAPI.cloudSyncUseSuggestedFolder())}
                disabled={busy}
                title={info.suggestedFolder}
              >
                Use iCloud Drive
              </Button>
            )}
            <Button data-vim-item="sync:choose"
              onClick={() => void run(() => window.electronAPI.cloudSyncChooseFolder())}
              disabled={busy}
              icon={<FolderPen size={12} />}
            >
              Choose folder…
            </Button>
          </div>
        )}
      </div>

      {info && hasFolder && info.state !== 'disabled' && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="flex-1">{lastSyncText(info)}</span>
          <Button data-vim-item="sync:now"
            onClick={() => void run(() => window.electronAPI.cloudSyncNow())}
            disabled={busy || info.state === 'syncing'}
            icon={<RefreshCw size={12} />}
            className="shrink-0"
          >
            Sync now
          </Button>
        </div>
      )}

      {info?.state === 'needs-folder' && (
        <Notice tone="warning" role="status" title="Choose a folder to start syncing">
          Nothing is synced until Runwa has a folder. Pick the same folder on every computer.
        </Notice>
      )}
      {(error ?? info?.error) && (
        <Notice tone="error" role="alert" title="Sync failed">
          {error ?? info?.error}
        </Notice>
      )}

      <div className="flex flex-col gap-3">
        <Label>What to sync</Label>
        {(module?.configFields ?? []).map((field) => (
          <ConfigField
            key={field.key}
            field={field}
            value={module?.config[field.key]}
            onChange={(value) => void setConfig(CLOUD_SYNC_ID, { [field.key]: value })}
            onAction={() => {}}
          />
        ))}
      </div>
    </div>
  )
}
