import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  session,
  shell,
  type MessageBoxOptions,
  type OpenDialogOptions
} from 'electron'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type {
  FlashcardAnswerRequest,
  FlashcardCardState,
  FlashcardsDeckMastery,
  FlashcardsDecksFolderView,
  FlashcardsLlmPromptView,
  SearchRequest,
  PaletteItem,
  Settings,
  ModuleId,
  ModuleSettings,
  ModuleConfigValue,
  NewFocusedAppCommand,
  NewUserCommand,
  NewWindowIgnoreRule,
  PermissionName,
  PermissionStatus,
  RunningAppSummary,
  WindowIgnoreRule,
  WindowIgnoreScope
} from '@shared/types'
import { COMMAND_PALETTE_ID, userCommandIdFromItemId } from '@shared/command-palette'
import { USER_COMMANDS_ID } from '@shared/user-commands'
import { openPathAsUser } from '../elevation'
import { focusContext } from '../focus-context'
import { settingsStore } from '../settings-store'
import { moduleRegistry } from '../modules/registry'
import { paletteWindow } from '../palette-window'
import { settingsWindow } from '../settings-window'
import { keyboardRemapService } from '../modules/keyboard-remap/service'
import { flashcardsStore } from '../modules/flashcards/store'
import { flashcardsService } from '../modules/flashcards/service'
import { userCommandsStore } from '../modules/user-commands/store'
import { fullscreenBypassStore } from '../modules/keyboard-remap/fullscreen-bypass-store'
import { windowIgnoreStore } from '../modules/window-switcher/ignore-store'
import { qualityFromAnswer } from '../modules/flashcards/srs'
import { free3Status, free3Write } from '../modules/free3-remote/remote'
import { notificationsCliInfo } from '../modules/notifications'
import type { CloudSyncInfo } from '@shared/cloud-sync'
import {
  getSyncInfo,
  isUsableDir,
  onSyncStatus,
  restartSync,
  setSyncFolder,
  syncNow
} from '../modules/cloud-sync/engine'
import { settleSyncFolder } from '../modules/cloud-sync/folder'
import { checkForUpdatesNow, getUpdateStatus, installUpdateNow } from '../auto-update'
import { forceKillSelf, logProcessSnapshot } from '../process-utils'
import {
  closeWindow,
  invalidateCache,
  listWindowsCached,
  isAccessibilityTrusted,
  isScreenRecordingGranted,
  requestAccessibilityPermission,
  requestScreenRecordingPermission,
  setWindowBorderColor
} from '../modules/window-switcher/native'

/**
 * Every BrowserWindow loads the same preload bundle, so capability checks
 * belong in main as well as in the renderer UI. A compromised
 * Desktop Hint renderer must not be able to save an arbitrary shell action
 * and then ask the module registry to execute it.
 */
function assertSenderWindow(
  event: Electron.IpcMainInvokeEvent,
  expected: BrowserWindow | null,
  capability: string
): void {
  if (
    !expected ||
    expected.isDestroyed() ||
    event.sender.id !== expected.webContents.id
  ) {
    throw new Error(`${capability} is not available from this window.`)
  }
}

export function registerIpcHandlers(): void {
  // Environment snapshot for renderer (gates packaged-only settings, drives
  // the About tab version readout).
  ipcMain.handle('app:info', async () => ({
    isPackaged: app.isPackaged,
    platform: process.platform,
    version: app.getVersion(),
    name: app.getName(),
    userDataPath: app.getPath('userData')
  }))

  // Modules
  ipcMain.handle('modules:list', async () => moduleRegistry.getManifests())

  ipcMain.handle('modules:search', async (event, req: SearchRequest) => {
    assertSenderWindow(event, paletteWindow.getBrowserWindow(), 'Module search')
    return moduleRegistry.search(req)
  })

  ipcMain.handle('modules:cancelSearch', async (event, requestId: number) => {
    assertSenderWindow(event, paletteWindow.getBrowserWindow(), 'Module search')
    moduleRegistry.cancelSearch(requestId)
  })

  ipcMain.handle('modules:execute', async (event, item: PaletteItem) => {
    assertSenderWindow(event, paletteWindow.getBrowserWindow(), 'Module execution')
    const result = await moduleRegistry.execute(item)
    if (result.dismissPalette) {
      paletteWindow.hide()
    }
    return result
  })

  ipcMain.handle('modules:action', async (_e, moduleId: ModuleId, key: string) =>
    moduleRegistry.action(moduleId, key)
  )

  // Settings
  ipcMain.handle('settings:get', async () => settingsStore.get())

  ipcMain.handle('settings:set', async (_e, patch: Partial<Settings>) =>
    settingsStore.patch(patch)
  )

  ipcMain.handle(
    'settings:setModule',
    async (_e, moduleId: ModuleId, patch: Partial<ModuleSettings>) =>
      settingsStore.patchModule(moduleId, patch)
  )

  ipcMain.handle(
    'settings:setModuleConfig',
    async (
      _e,
      moduleId: ModuleId,
      configPatch: Record<string, ModuleConfigValue>
    ) => settingsStore.patchModuleConfig(moduleId, configPatch)
  )

  ipcMain.handle(
    'settings:setModuleAlias',
    async (_e, moduleId: ModuleId, itemId: string, alias: string | null) => {
      // A user command's alias lives on the command itself, wherever its row
      // is listed (Command Palette or the per-app User Commands search), so
      // the store can hold it unique per app. A clash rejects the call and
      // the palette shows the store's message.
      const commandId = userCommandIdFromItemId(itemId)
      if (
        commandId !== null &&
        (moduleId === COMMAND_PALETTE_ID || moduleId === USER_COMMANDS_ID)
      ) {
        userCommandsStore.setAlias(commandId, alias)
        return settingsStore.get()
      }
      return settingsStore.patchModuleAlias(moduleId, itemId, alias)
    }
  )

  ipcMain.handle(
    'settings:setModuleElevated',
    async (_e, moduleId: ModuleId, itemId: string, elevated: boolean) =>
      settingsStore.patchModuleElevated(moduleId, itemId, elevated === true)
  )

  // User Commands — command ids are created in main and writes are validated
  // by the dedicated store. Keeping this separate from generic settings
  // patches prevents arbitrary renderer-shaped data entering the executable
  // command list.
  ipcMain.handle('user-commands:list', async (event) => {
    assertSenderWindow(
      event,
      settingsWindow.getBrowserWindow(),
      'User Commands management'
    )
    return userCommandsStore.list()
  })
  ipcMain.handle(
    'user-commands:add',
    async (event, command: NewUserCommand) => {
      assertSenderWindow(
        event,
        settingsWindow.getBrowserWindow(),
        'User Commands management'
      )
      return userCommandsStore.add(command)
    }
  )
  ipcMain.handle(
    'user-commands:update',
    async (event, commandId: string, command: NewUserCommand) => {
      assertSenderWindow(
        event,
        settingsWindow.getBrowserWindow(),
        'User Commands management'
      )
      return userCommandsStore.update(commandId, command)
    }
  )
  ipcMain.handle(
    'user-commands:remove',
    async (event, commandId: string) => {
      assertSenderWindow(
        event,
        settingsWindow.getBrowserWindow(),
        'User Commands management'
      )
      return userCommandsStore.remove(commandId)
    }
  )

  ipcMain.handle('user-commands:file-path', async (event) => {
    assertSenderWindow(
      event,
      settingsWindow.getBrowserWindow(),
      'User Commands management'
    )
    return userCommandsStore.filePath()
  })

  ipcMain.handle('user-commands:open-file', async (event) => {
    assertSenderWindow(
      event,
      settingsWindow.getBrowserWindow(),
      'User Commands management'
    )
    await openPathAsUser(userCommandsStore.filePath())
  })

  // Palette-side creation for the "Create user command for <app>" entry.
  //
  // Unlike the management calls above this one answers to the palette
  // window, because capturing a command without leaving the app it's for is
  // the entire point of the feature. Two things keep the surface narrow: the
  // usual main-side validation in the store, and the app scope coming from
  // main's own focus snapshot rather than from the payload — the renderer
  // can name the command, not the app it belongs to.
  ipcMain.handle(
    'user-commands:create-for-focused-app',
    async (event, command: NewFocusedAppCommand): Promise<string> => {
      assertSenderWindow(
        event,
        paletteWindow.getBrowserWindow(),
        'User Commands creation'
      )
      const focusedApp = focusContext.get()
      if (!focusedApp?.processName) {
        throw new Error("Runwa couldn't tell which app you were in.")
      }
      const before = new Set(userCommandsStore.list().map((c) => c.id))
      const commands = userCommandsStore.add({
        name: command?.name,
        action: command?.action,
        kind: command?.kind,
        alias: command?.alias,
        appScope: focusedApp.processName
      })
      const created = commands.find((c) => !before.has(c.id))
      if (!created) throw new Error('The command could not be saved.')
      return created.id
    }
  )

  // Distinct apps behind the currently-open windows, so the app-scope picker
  // can offer real, correctly-spelled targets ('idea64.exe' on Windows,
  // 'IntelliJ IDEA' on macOS) instead of asking the user to guess.
  ipcMain.handle('user-commands:running-apps', async (event): Promise<RunningAppSummary[]> => {
    assertSenderWindow(
      event,
      settingsWindow.getBrowserWindow(),
      'User Commands management'
    )
    try {
      const byName = new Map<string, RunningAppSummary>()
      for (const window of listWindowsCached(false, true)) {
        const name = window.processName.trim()
        if (!name || byName.has(name)) continue
        byName.set(name, { name, path: window.executablePath })
      }
      return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
    } catch (err) {
      console.warn('[user-commands] running-app listing failed', err)
      return []
    }
  })

  // Window-switcher: close the OS window behind a palette row (Ctrl/Cmd+D).
  // Validated here rather than in the renderer because `item.action` is an
  // opaque payload on that side of the IPC firewall — main is the layer
  // that knows its shape. Returns whether the close request was delivered
  // so the renderer can drop the row optimistically.
  ipcMain.handle(
    'window-switcher:close-window',
    async (_e, item: PaletteItem): Promise<boolean> => {
      if (item?.moduleId !== 'window-switcher' || item.actionKind !== 'focus-window') {
        return false
      }
      const nativeId = (item.action as { nativeId?: unknown } | null)?.nativeId
      if (typeof nativeId !== 'string') return false
      try {
        const ok = closeWindow(nativeId)
        // The 100ms listing cache still contains the closing window — drop
        // it so the next search re-enumerates instead of resurrecting it.
        invalidateCache()
        return ok
      } catch (err) {
        console.warn('[window-switcher] close failed', err)
        return false
      }
    }
  )

  // Window-switcher ignore list.
  //
  // The palette's Ctrl+K menu only ever hands over the row it's standing on
  // — main derives the rule from it, so the renderer can't author an
  // arbitrary pattern from behind the IPC firewall. Free-form rules (with
  // `*` wildcards) come exclusively from the Settings pane, which is also
  // the only window allowed to read or prune the list.
  ipcMain.handle(
    'window-switcher:ignore-item',
    async (event, item: PaletteItem, scope: WindowIgnoreScope): Promise<boolean> => {
      assertSenderWindow(
        event,
        paletteWindow.getBrowserWindow(),
        'Window Switcher ignore list'
      )
      if (item?.moduleId !== 'window-switcher' || item.actionKind !== 'focus-window') {
        return false
      }
      const title = typeof item.title === 'string' ? item.title : ''
      // window-switcher renders the executable name as the row subtitle.
      const processName = typeof item.subtitle === 'string' ? item.subtitle : ''
      const rule: NewWindowIgnoreRule =
        scope === 'process' ? { title: '', processName } : { title, processName }
      if (!rule.title && !rule.processName) return false
      try {
        windowIgnoreStore.add(rule)
      } catch (err) {
        // The only expected failure is "already in the list", which from the
        // palette's point of view is the desired end state anyway. Anything
        // else (bad payload, quota) is logged and reported as a no-op.
        const list = windowIgnoreStore.list()
        const alreadyThere = list.some(
          (r) =>
            r.title.toLowerCase() === rule.title.toLowerCase() &&
            r.processName.toLowerCase() === rule.processName.toLowerCase()
        )
        if (!alreadyThere) {
          console.warn('[window-switcher] ignore failed', err)
          return false
        }
        return true
      }
      broadcastIgnoreRules(windowIgnoreStore.list())
      return true
    }
  )

  ipcMain.handle('window-switcher:ignore-rules:list', async (event) => {
    assertSenderWindow(
      event,
      settingsWindow.getBrowserWindow(),
      'Window Switcher ignore list'
    )
    return windowIgnoreStore.list()
  })

  ipcMain.handle(
    'window-switcher:ignore-rules:add',
    async (event, rule: NewWindowIgnoreRule) => {
      assertSenderWindow(
        event,
        settingsWindow.getBrowserWindow(),
        'Window Switcher ignore list'
      )
      const rules = windowIgnoreStore.add(rule)
      broadcastIgnoreRules(rules)
      return rules
    }
  )

  ipcMain.handle(
    'window-switcher:ignore-rules:remove',
    async (event, ruleId: string) => {
      assertSenderWindow(
        event,
        settingsWindow.getBrowserWindow(),
        'Window Switcher ignore list'
      )
      const rules = windowIgnoreStore.remove(ruleId)
      broadcastIgnoreRules(rules)
      return rules
    }
  )

  // Keyboard-remap "Disable remapping in fullscreen" list.
  //
  // Same firewall as the ignore list above: the palette may only read and
  // flip the row it's standing on, and only the Settings pane may read the
  // whole list or prune it.
  ipcMain.handle(
    'keyboard-remap:fullscreen-bypass:item-state',
    async (event, item: PaletteItem): Promise<boolean> => {
      assertSenderWindow(
        event,
        paletteWindow.getBrowserWindow(),
        'Fullscreen remap bypass'
      )
      const processName = bypassProcessNameFor(item)
      return processName ? fullscreenBypassStore.has(processName) : false
    }
  )

  ipcMain.handle(
    'keyboard-remap:fullscreen-bypass:toggle-item',
    async (event, item: PaletteItem): Promise<boolean | null> => {
      assertSenderWindow(
        event,
        paletteWindow.getBrowserWindow(),
        'Fullscreen remap bypass'
      )
      const processName = bypassProcessNameFor(item)
      if (!processName) return null
      try {
        const { processes, enabled } = fullscreenBypassStore.toggle(processName)
        broadcastFullscreenBypass(processes)
        return enabled
      } catch (err) {
        console.warn('[keyboard-remap] fullscreen bypass toggle failed', err)
        return null
      }
    }
  )

  ipcMain.handle('keyboard-remap:fullscreen-bypass:list', async (event) => {
    assertSenderWindow(
      event,
      settingsWindow.getBrowserWindow(),
      'Fullscreen remap bypass'
    )
    return fullscreenBypassStore.list()
  })

  ipcMain.handle(
    'keyboard-remap:fullscreen-bypass:remove',
    async (event, processName: string) => {
      assertSenderWindow(
        event,
        settingsWindow.getBrowserWindow(),
        'Fullscreen remap bypass'
      )
      const processes = fullscreenBypassStore.remove(processName)
      broadcastFullscreenBypass(processes)
      return processes
    }
  )

  ipcMain.handle('free3-remote:status', async (event) => {
    assertSenderWindow(event, settingsWindow.getBrowserWindow(), 'Free3 remote status')
    return free3Status()
  })

  ipcMain.handle('free3-remote:write', async (event) => {
    assertSenderWindow(event, settingsWindow.getBrowserWindow(), 'Free3 remote write')
    return free3Write()
  })

  ipcMain.handle('notifications:cli-info', async (event) => {
    assertSenderWindow(event, settingsWindow.getBrowserWindow(), 'Notifications command')
    return notificationsCliInfo()
  })

  // Copy buttons in Settings. Through main because `navigator.clipboard` in a
  // renderer asks for a permission, and the session's permission handler
  // (main/index.ts) refuses every request.
  ipcMain.handle('clipboard:write-text', async (event, text: unknown) => {
    assertSenderWindow(event, settingsWindow.getBrowserWindow(), 'Copy')
    if (typeof text !== 'string' || text.length > 4096) throw new Error('Copy: bad text')
    await clipboard.writeText(text)
  })

  // Palette / settings window control
  ipcMain.handle('palette:hide', async () => {
    paletteWindow.hide(true)
  })

  ipcMain.handle('palette:openSettings', async () => {
    settingsWindow.open()
  })

  // Context-menu helper: reveal an absolute path in the system file
  // manager. `shell.showItemInFolder` is effectively a no-op when the
  // path doesn't exist or isn't absolute, so we don't have to validate
  // defensively — a broken path just fails silently on the user's side.
  ipcMain.handle('app:reveal-in-folder', async (_e, p: string) => {
    if (typeof p === 'string' && p.length > 0) {
      shell.showItemInFolder(p)
    }
  })

  // Auto-update: trigger a manual check (button in Settings / tray) and
  // expose the current status for renderers coming up mid-flight (e.g.
  // user opens Settings while a background download is already running).
  ipcMain.handle('app:checkForUpdates', async () => {
    await checkForUpdatesNow()
  })
  ipcMain.handle('app:getUpdateStatus', async () => getUpdateStatus())
  ipcMain.handle('app:installUpdate', async () => {
    installUpdateNow()
  })

  // Keyboard remap — read-only view + reload for the settings panel.
  ipcMain.handle('keyboard-remap:getRules', async () =>
    keyboardRemapService.getRulesView()
  )
  ipcMain.handle('keyboard-remap:reload', async () =>
    keyboardRemapService.reload()
  )

  // Flashcards — record an answer for one card and return the
  // freshly-computed SRS state so the renderer can show "next review
  // in N days" on the summary screen.
  ipcMain.handle(
    'flashcards:answer',
    async (_e, req: FlashcardAnswerRequest): Promise<FlashcardCardState> => {
      const quality = qualityFromAnswer(req.outcome)
      return flashcardsStore.recordAnswer(req.deckId, req.cardId, quality)
    }
  )

  // Flashcards — read the LLM prompt file (path + current content)
  // for the read-only preview in settings. ensureFile is idempotent
  // so a fresh install resolves to a freshly-seeded file on the
  // first call.
  ipcMain.handle(
    'flashcards:get-llm-prompt',
    async (): Promise<FlashcardsLlmPromptView> => {
      flashcardsService.ensureLlmPromptFile()
      return {
        filePath: flashcardsService.llmPromptPath(),
        content: flashcardsService.readLlmPrompt()
      }
    }
  )

  // Flashcards — current deck mastery (mature / total). Called from
  // the quiz summary screen to show "was X mature → now Y mature".
  ipcMain.handle(
    'flashcards:get-deck-mastery',
    async (_e, deckId: string): Promise<FlashcardsDeckMastery> => {
      return flashcardsService.getDeckMastery(deckId)
    }
  )

  // Flashcards — drop SRS state for the given deck (every card
  // reverts to "new"). Destructive; the renderer confirms with the
  // user before firing.
  ipcMain.handle(
    'flashcards:reset-deck',
    async (_e, deckId: string): Promise<void> => {
      flashcardsStore.clearDeck(deckId)
    }
  )

  // Flashcards — decks folder: show it, pick another one (Dropbox etc.),
  // or go back to the default under userData.
  ipcMain.handle(
    'flashcards:get-decks-folder',
    async (): Promise<FlashcardsDecksFolderView> => flashcardsService.decksFolderView()
  )

  ipcMain.handle(
    'flashcards:choose-decks-folder',
    async (): Promise<FlashcardsDecksFolderView | null> => {
      const current = flashcardsService.decksFolder()
      const win = settingsWindow.getBrowserWindow()
      const options: OpenDialogOptions = {
        title: 'Choose decks folder',
        defaultPath: current,
        properties: ['openDirectory', 'createDirectory']
      }
      const picked = win
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options)
      const target = picked.filePaths[0]
      if (picked.canceled || !target) return null
      if (path.relative(current, target) === '') return flashcardsService.decksFolderView()

      // The new folder has no decks of its own: offer to bring the current
      // ones along. Copy, not move — the old folder stays as it was.
      const existing = flashcardsService.deckFiles(current)
      if (existing.length > 0 && flashcardsService.deckFiles(target).length === 0) {
        const msg: MessageBoxOptions = {
          type: 'question',
          title: 'Decks folder',
          message: `Copy your ${existing.length} ${existing.length === 1 ? 'deck' : 'decks'} to the new folder?`,
          detail: `${target}\n\nThe current folder is left as it is. Review history carries over for decks that keep their file names.`,
          buttons: ['Copy decks', 'Start empty', 'Cancel'],
          defaultId: 0,
          cancelId: 2,
          noLink: true
        }
        const { response } = win
          ? await dialog.showMessageBox(win, msg)
          : await dialog.showMessageBox(msg)
        if (response === 2) return null
        if (response === 0) flashcardsService.copyDecks(current, target)
      }

      flashcardsService.setDecksFolder(target)
      return flashcardsService.decksFolderView()
    }
  )

  ipcMain.handle(
    'flashcards:reset-decks-folder',
    async (): Promise<FlashcardsDecksFolderView> => {
      flashcardsService.setDecksFolder(null)
      return flashcardsService.decksFolderView()
    }
  )

  // Cloud Sync — only the Settings window may point the sync at a folder.
  const settingsSender = (event: Electron.IpcMainInvokeEvent): BrowserWindow => {
    const win = settingsWindow.getBrowserWindow()
    assertSenderWindow(event, win, 'Cloud Sync setup')
    return win!
  }
  const useSyncFolder = async (
    win: BrowserWindow,
    picked: string
  ): Promise<CloudSyncInfo | null> => {
    const folder = await settleSyncFolder(win, picked)
    if (!folder) return null
    setSyncFolder(folder)
    await restartSync()
    return getSyncInfo()
  }

  ipcMain.handle('cloud-sync:get-info', async (): Promise<CloudSyncInfo> => getSyncInfo())

  ipcMain.handle('cloud-sync:choose-folder', async (event): Promise<CloudSyncInfo | null> => {
    const win = settingsSender(event)
    const current = getSyncInfo().folderPath
    const options: OpenDialogOptions = {
      title: 'Choose sync folder',
      message:
        'Pick a folder inside iCloud Drive, Dropbox, OneDrive or Google Drive. Runwa keeps its sync files straight in it.',
      properties: ['openDirectory', 'createDirectory'],
      ...(current ? { defaultPath: current } : {})
    }
    const picked = await dialog.showOpenDialog(win, options)
    const target = picked.filePaths[0]
    if (picked.canceled || !target) return null
    return useSyncFolder(win, target)
  })

  // The iCloud Drive default, without the picker. The path is main's own, never the renderer's.
  ipcMain.handle('cloud-sync:use-suggested-folder', async (event): Promise<CloudSyncInfo | null> => {
    const win = settingsSender(event)
    const suggested = getSyncInfo().suggestedFolder
    return suggested ? useSyncFolder(win, suggested) : null
  })

  ipcMain.handle('cloud-sync:sync-now', async (event): Promise<CloudSyncInfo> => {
    settingsSender(event)
    return syncNow()
  })

  ipcMain.handle('cloud-sync:open-folder', async (event): Promise<void> => {
    settingsSender(event)
    const folder = getSyncInfo().folderPath
    if (isUsableDir(folder)) await shell.openPath(folder)
  })

  onSyncStatus((info) => {
    const win = settingsWindow.getBrowserWindow()
    if (win && !win.isDestroyed()) win.webContents.send('cloud-sync:status', info)
  })

  // A synced list arriving while the User Commands page is open.
  userCommandsStore.onChange((commands) => {
    const win = settingsWindow.getBrowserWindow()
    if (win && !win.isDestroyed()) win.webContents.send('user-commands:changed', commands)
  })

  // macOS permission status surface for the settings UI. Returns null on
  // platforms that don't gate our native calls behind TCC — the renderer
  // uses that to hide the section entirely.
  ipcMain.handle('permissions:get', async (): Promise<PermissionStatus> => {
    if (process.platform !== 'darwin') return null
    return {
      accessibility: isAccessibilityTrusted(),
      screenRecording: isScreenRecordingGranted()
    }
  })

  // Fires the system prompt (no-op if already decided) and returns the
  // current status. The user still has to flip the toggle in System
  // Settings and restart runwa before the AX/CGWindow APIs actually pick
  // up the grant — but the badge updates live off the TCC read.
  ipcMain.handle(
    'permissions:request',
    async (_e, name: PermissionName): Promise<PermissionStatus> => {
      if (process.platform !== 'darwin') return null
      try {
        if (name === 'accessibility') requestAccessibilityPermission()
        else if (name === 'screenRecording') requestScreenRecordingPermission()
      } catch (err) {
        console.warn(`[permissions] request ${name} failed`, err)
      }
      return {
        accessibility: isAccessibilityTrusted(),
        screenRecording: isScreenRecordingGranted()
      }
    }
  )

  // Deep-link into the right System Settings pane. Users who already
  // dismissed the prompt need a path back without digging through menus.
  ipcMain.handle(
    'permissions:openSystemSettings',
    async (_e, name: PermissionName): Promise<void> => {
      if (process.platform !== 'darwin') return
      const anchor =
        name === 'accessibility'
          ? 'Privacy_Accessibility'
          : 'Privacy_ScreenCapture'
      await shell.openExternal(
        `x-apple.systempreferences:com.apple.preference.security?${anchor}`
      )
    }
  )

  // Danger zone — wipe userData and relaunch.
  //
  // We can't delete userData from inside the running process on Windows:
  // Chromium holds file locks on cache / LevelDB until exit. First we
  // clear in-process session data to release most of those locks, then
  // spawn a detached Electron-as-Node helper that waits for our PID to
  // die, rm -rf's userData (with retries), and relaunches a fresh
  // instance. Electron.exe is a GUI subsystem binary, so the helper runs
  // with no console window.
  ipcMain.handle('app:wipe-data', async () => {
    logProcessSnapshot('wipe-data: start')
    const userDataDir = app.getPath('userData')

    // Best-effort: release Chromium's file locks on userData.
    try {
      const sessions = new Set<Electron.Session>([session.defaultSession])
      for (const win of BrowserWindow.getAllWindows()) {
        try {
          sessions.add(win.webContents.session)
        } catch {
          /* ignore */
        }
      }
      await Promise.all(
        Array.from(sessions).map(async (ses) => {
          try {
            await ses.clearStorageData()
            await ses.clearCache()
            await ses.clearAuthCache()
            await ses.clearHostResolverCache()
          } catch (err) {
            console.warn('wipe-data: failed to clear a session', err)
          }
        })
      )
    } catch (err) {
      console.warn('wipe-data: session clear failed', err)
    }

    try {
      const pid = process.pid
      // Lockfile guard: if a previous wipe helper is still running
      // (recent dev testing, repeated clicks, etc.), skip spawning
      // another. Rapid re-invocations otherwise pile up N detached
      // Electron-as-Node processes that all hold locks on userData and
      // confuse NSIS's uninstall step during a later auto-update.
      const lockPath = path.join(app.getPath('temp'), 'runwa-wipe.lock')
      try {
        const existing = readFileSync(lockPath, 'utf8').trim()
        const existingPid = Number.parseInt(existing, 10)
        if (Number.isFinite(existingPid) && isProcessAlive(existingPid)) {
          console.warn(
            `[wipe-data] helper already running (pid=${existingPid}) — skipping duplicate spawn`
          )
          return
        }
      } catch {
        // No lock yet — proceed.
      }

      const scriptPath = path.join(
        app.getPath('temp'),
        `runwa-wipe-${pid}-${Date.now()}.js`
      )
      const relaunchExec = process.execPath
      const relaunchArgs = process.argv.slice(1)
      const relaunchEnv: Record<string, string> = {}
      for (const [key, value] of Object.entries(process.env)) {
        if (key === 'ELECTRON_RUN_AS_NODE') continue
        if (typeof value === 'string') relaunchEnv[key] = value
      }
      // In dev, skip the automatic respawn: electron-vite watches our
      // main process and marks it "stopped" as soon as we die, so any
      // process we spawn directly via `electron.exe .` comes up without
      // electron-vite's HMR / renderer-server routing — result is a
      // running main with permanently-empty windows. Instead, print a
      // hint and leave the user to hit `r` in the vite terminal (or
      // restart `npm run dev`). Packaged installs have no such server
      // dependency, so the direct respawn works there.
      const shouldRelaunch = app.isPackaged

      // Delete children one-by-one instead of rmSync on the whole tree.
      // If an external process (editor, File Explorer) holds a handle on
      // userData itself, rmSync bails with EBUSY on the top-level rmdir
      // and leaves the contents intact. Per-child deletion still wipes
      // the contents — the empty folder is functionally reset.
      //
      // Helper writes its own PID to `lockPath` and removes it on exit
      // so a second wipe click during the 15-second wait can detect
      // "already in flight" and bail instead of stacking helpers.
      const script = `
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const pid = ${pid};
const target = ${JSON.stringify(userDataDir)};
const lockPath = ${JSON.stringify(lockPath)};
const diagPath = ${JSON.stringify(path.join(app.getPath('temp'), 'runwa-diag.log'))};
const ownImage = ${JSON.stringify(path.basename(process.execPath))};
const relaunchExec = ${JSON.stringify(relaunchExec)};
const relaunchArgs = ${JSON.stringify(relaunchArgs)};
const relaunchEnv = ${JSON.stringify(relaunchEnv)};
const shouldRelaunch = ${JSON.stringify(shouldRelaunch)};

function snapshotSiblings() {
  if (process.platform !== 'win32') return '';
  try {
    const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ' + ownImage, '/FO', 'CSV'], { windowsHide: true, timeout: 5000 });
    return r.stdout ? r.stdout.toString() : '';
  } catch (e) { return 'snapshotSiblings: ' + String(e) }
}
function logDiag(label, extra) {
  try {
    const ts = new Date().toISOString();
    const header = '\\n==== ' + ts + ' · wipe-helper ' + label + ' · pid=' + process.pid + ' · image=' + ownImage + ' ====\\n';
    fs.appendFileSync(diagPath, header + (extra || '') + '\\n', 'utf8');
  } catch {}
}

try { fs.writeFileSync(lockPath, String(process.pid)) } catch {}
function removeLock() { try { fs.unlinkSync(lockPath) } catch {} }
process.on('exit', removeLock);
process.on('SIGINT', () => { removeLock(); process.exit(0) });
process.on('SIGTERM', () => { removeLock(); process.exit(0) });

function alive(p) {
  try { process.kill(p, 0); return true } catch { return false }
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

async function wipeContents(dir) {
  for (let pass = 0; pass < 10; pass++) {
    let entries = [];
    try { entries = fs.readdirSync(dir) } catch { return }
    if (entries.length === 0) return
    for (const name of entries) {
      try {
        fs.rmSync(path.join(dir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch {}
    }
    await sleep(500)
  }
}

(async () => {
  logDiag('started (parent still alive)', snapshotSiblings());
  for (let i = 0; i < 150; i++) {
    if (!alive(pid)) break
    await sleep(100)
  }
  await sleep(500)
  logDiag('parent confirmed dead — about to wipe', snapshotSiblings());
  if (fs.existsSync(target)) {
    await wipeContents(target)
    try { fs.rmdirSync(target) } catch {}
  }
  logDiag('wipe done — about to respawn', snapshotSiblings());
  if (shouldRelaunch) {
    try {
      spawn(relaunchExec, relaunchArgs, { detached: true, stdio: 'ignore', env: relaunchEnv }).unref()
    } catch {}
  } else {
    logDiag('skipping respawn (dev mode — electron-vite owns the spawn)');
  }
  try { fs.unlinkSync(__filename) } catch {}
  removeLock();
  logDiag('respawn issued — exiting helper');
  process.exit(0);
})()
`
      writeFileSync(scriptPath, script, 'utf8')
      const helper = spawn(process.execPath, [scriptPath], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      })
      helper.unref()
      console.log('[wipe-data] helper spawned, pid=', helper.pid)
    } catch (err) {
      console.error('wipe-data: failed to spawn helper', err)
      return
    }

    for (const win of BrowserWindow.getAllWindows()) {
      try {
        win.removeAllListeners('close')
        win.destroy()
      } catch {
        /* ignore */
      }
    }
    logProcessSnapshot('wipe-data: pre-exit')
    // Use the nuclear option: `taskkill /F /PID self` goes straight to
    // `TerminateProcess`, bypassing Electron's shutdown (which, per the
    // diag log, gets stuck in dev mode and leaves this process alive
    // while the helper's `process.kill(pid, 0)` liveness probe is
    // fooled into thinking we died). `app.exit(0)` / `process.exit(0)`
    // are kept as fallbacks in case the taskkill call doesn't return
    // immediately or the platform branch of `forceKillSelf` no-ops.
    forceKillSelf()
    app.exit(0)
  })

  // Fire-and-forget channels for the JS-driven drag on the search input.
  // Using `on` (not `handle`) avoids the IPC round-trip per pointermove.
  ipcMain.on('palette:startMove', () => {
    paletteWindow.startMove()
  })
  ipcMain.on('palette:moveBy', (_e, dx: number, dy: number) => {
    paletteWindow.moveBy(dx, dy)
  })
  ipcMain.on('palette:endMove', () => {
    paletteWindow.endMove()
  })

  // A renderer reports its window's frame color (resolved from the theme) so
  // the DWM border can take it — see setWindowBorderColor. Windows only.
  ipcMain.on('window:border-color', (e, hex: unknown) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (win) setWindowBorderColor(win, typeof hex === 'string' ? hex : null)
  })
}

/**
 * Push the current ignore list at the settings window. The palette can edit
 * the list too (Ctrl+K → "Ignore this window"), and the pane is very often
 * already open behind it — without this it would keep showing a stale list
 * until the user navigated away and back.
 */
function broadcastIgnoreRules(rules: WindowIgnoreRule[]): void {
  const win = settingsWindow.getBrowserWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send('window-switcher:ignore-rules-changed', rules)
  }
}

/**
 * The executable a palette row belongs to, or null when the row isn't a
 * window the bypass can be keyed on. window-switcher renders the executable
 * name as the row subtitle — the same field the ignore list matches against.
 */
function bypassProcessNameFor(item: PaletteItem): string | null {
  if (item?.moduleId !== 'window-switcher' || item.actionKind !== 'focus-window') {
    return null
  }
  const processName = typeof item.subtitle === 'string' ? item.subtitle.trim() : ''
  return processName || null
}

/** Keep an open Settings pane in step with a toggle made from the palette —
 * same reasoning as `broadcastIgnoreRules`. */
function broadcastFullscreenBypass(processes: string[]): void {
  const win = settingsWindow.getBrowserWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send('keyboard-remap:fullscreen-bypass-changed', processes)
  }
}

/**
 * Cheap liveness check — `process.kill(pid, 0)` throws when the target
 * is gone. Used by the wipe-data lockfile guard to distinguish a stale
 * lockfile from one belonging to an in-flight helper.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Broadcast settings changes to every open renderer. */
export function wireSettingsBroadcast(): void {
  settingsStore.on('change', (settings: Settings) => {
    for (const win of [
      paletteWindow.getBrowserWindow(),
      settingsWindow.getBrowserWindow()
    ]) {
      if (win && !win.isDestroyed()) {
        win.webContents.send('settings:changed', settings)
      }
    }
  })
}
