// Turning the folder the user points at into the sync folder: refusals and the "folder already
// holds things" question. Native dialogs, called from the IPC handlers.

import { app, dialog, type BrowserWindow, type MessageBoxOptions } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

const SYNC_FOLDER_NAME = 'Runwa Sync'
const FOLDER_CLUTTER = new Set(['.DS_Store', '.localized', 'Icon\r', 'desktop.ini', 'Thumbs.db'])
const ENVELOPE_LIKE_RE = /^[A-Za-z-]+\.[0-9a-fA-F-]{36}.*\.json$/
// Only a folder tree built to loop nests this deep.
const MAX_FOLDER_NESTING = 8

type FolderRefusal = 'drive' | 'home' | 'appData'

const REFUSAL_DETAIL: Record<FolderRefusal, string> = {
  drive: 'That’s the top of a drive.',
  home: 'That’s your home folder, or a folder that holds it.',
  appData: 'Runwa keeps its own data there.'
}

function comparablePath(p: string): string {
  const resolved = path.resolve(p)
  return process.platform === 'darwin' || process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

// Sync files go straight into the folder, so these would scatter them where they don't belong.
function syncFolderRefusal(dir: string): FolderRefusal | null {
  const p = comparablePath(dir)
  if (path.parse(p).root === p) return 'drive'
  if (process.platform === 'darwin' && path.dirname(p) === '/volumes') return 'drive'
  const home = comparablePath(app.getPath('home'))
  const userData = comparablePath(app.getPath('userData'))
  if (isSameOrInside(p, userData) || isSameOrInside(userData, p)) return 'appData'
  if (isSameOrInside(home, p)) return 'home'
  return null
}

// A symlink must not sneak home or a drive past the refusal.
async function realFolderPath(dir: string): Promise<string> {
  try {
    return await fs.promises.realpath(dir)
  } catch {
    return dir
  }
}

async function countOthers(dir: string): Promise<{ syncFiles: number; others: number }> {
  let names: string[]
  try {
    names = await fs.promises.readdir(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { syncFiles: 0, others: 0 }
    throw err
  }
  let syncFiles = 0
  let others = 0
  for (const name of names) {
    if (FOLDER_CLUTTER.has(name)) continue
    if (ENVELOPE_LIKE_RE.test(name)) syncFiles += 1
    else others += 1
  }
  return { syncFiles, others }
}

async function ask(win: BrowserWindow | null, options: MessageBoxOptions): Promise<number> {
  const full: MessageBoxOptions = { noLink: true, ...options }
  const { response } =
    win && !win.isDestroyed() ? await dialog.showMessageBox(win, full) : await dialog.showMessageBox(full)
  return response
}

async function tell(win: BrowserWindow | null, message: string, detail: string): Promise<void> {
  await ask(win, { type: 'warning', message, detail, buttons: ['OK'] })
}

/** The folder to sync into, created; null when the user backed out or it can't be used
 *  (they were told why). */
export async function settleSyncFolder(
  win: BrowserWindow | null,
  picked: string,
  depth = 0
): Promise<string | null> {
  const dir = path.resolve(picked)
  const refusal = syncFolderRefusal(dir) ?? syncFolderRefusal(await realFolderPath(dir))
  if (refusal) {
    await tell(
      win,
      'Runwa can’t sync into this folder',
      `${REFUSAL_DETAIL[refusal]} Choose or create a folder inside iCloud Drive, Dropbox, OneDrive or Google Drive.`
    )
    return null
  }
  let survey: { syncFiles: number; others: number }
  try {
    survey = await countOthers(dir)
  } catch (err) {
    await tell(win, 'Runwa can’t open this folder', String((err as Error)?.message ?? err))
    return null
  }
  if (survey.syncFiles === 0 && survey.others > 0) {
    const choice = await ask(win, {
      type: 'question',
      message: `This folder already has ${survey.others} ${survey.others === 1 ? 'item' : 'items'} in it`,
      detail:
        'Runwa keeps its sync files straight in the sync folder. It only ever reads, writes and removes ' +
        'files named like “userCommands-mac.<device-id>.json”, but a folder of its own keeps them apart.',
      buttons: [`Create “${SYNC_FOLDER_NAME}” in it`, 'Use this folder', 'Cancel'],
      defaultId: 0,
      cancelId: 2
    })
    if (choice === 2) return null
    if (choice === 0) {
      if (depth >= MAX_FOLDER_NESTING) return null
      return settleSyncFolder(win, path.join(dir, SYNC_FOLDER_NAME), depth + 1)
    }
  }
  try {
    await fs.promises.mkdir(dir, { recursive: true })
    return dir
  } catch (err) {
    await tell(win, 'Couldn’t create the sync folder', String((err as Error)?.message ?? err))
    return null
  }
}
