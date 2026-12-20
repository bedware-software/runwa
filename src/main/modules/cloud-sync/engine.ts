// Cloud sync through a user-picked folder that a desktop client (iCloud Drive, Dropbox, OneDrive,
// Google Drive) replicates; no network of our own. Ported from Vimperium's cloud-sync.ts, whose
// comments record why each trap below is handled the way it is. Categories are wired in categories.ts.

import { app } from 'electron'
import Store from 'electron-store'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  CLOUD_SYNC_CATEGORIES,
  CLOUD_SYNC_DECKS_DIR,
  CLOUD_SYNC_ID,
  type CloudSyncCategory,
  type CloudSyncInfo,
  type CloudSyncState
} from '@shared/cloud-sync'
import { settingsStore } from '../../settings-store'

export interface SyncAdapter {
  read: () => unknown
  write: (data: unknown) => void | Promise<void>
  /** Per-OS categories are only exchanged between devices on the same OS:
   *  shell commands and hotkeys of a Mac mean nothing on Windows. */
  perOs: boolean
  /** write() folds an incoming copy into local data by its own rules instead of replacing
   *  it. Every other device's copy is folded in, not only the newest — an older one may still
   *  carry entries we lack — and ours is republished when that changed it. */
  merge?: boolean
  /** The first time this device meets a copy of the category in the folder (just joined it,
   *  or joined another folder), the copies are joined instead of the newest replacing ours:
   *  local and remote are folded into one, which is then published for the others to adopt.
   *  Without it, a second computer joining would lose everything it had — the folder's copy
   *  is always "newer" than a device that has never synced. */
  join?: (local: unknown, remote: unknown) => unknown
}

interface SeenMark {
  hash: string
  updatedAt: number
}

interface SyncEnvelope {
  schema: 1
  /** The file key (see fileKey), not the bare category. */
  category: string
  updatedAt: number
  deviceId: string
  hash: string
  data: unknown
}

/** Machine-local, never synced: the folder and device id differ per machine. The category
 *  switches and the on/off state live in the module's own settings entry, which the
 *  'modules' category leaves out. */
interface SyncConfig {
  folderPath: string
  deviceId: string
  lastSync: number
  /** Persisted so a restart does real last-write-wins instead of adopting the cloud copy
   *  over offline local edits. Keyed by file key. */
  lastSeen: Record<string, SeenMark>
  /** The sync folder whose decks folder already got this machine's decks copied in. */
  decksAdoptedFor: string
}

const OS_TAGS = ['mac', 'windows', 'linux'] as const
const OS_TAG = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux'
const PER_OS_CATEGORIES: ReadonlySet<CloudSyncCategory> = new Set(['userCommands', 'modules'])

function fileKey(cat: CloudSyncCategory): string {
  return PER_OS_CATEGORIES.has(cat) ? `${cat}-${OS_TAG}` : cat
}

// Every key any OS may write, so another OS's files still read as ours (and are never
// mistaken for the user's) when the folder is surveyed.
const ALL_FILE_KEYS = CLOUD_SYNC_CATEGORIES.flatMap((cat) =>
  PER_OS_CATEGORIES.has(cat) ? OS_TAGS.map((os) => `${cat}-${os}`) : [cat]
)

const SYNC_FOLDER_NAME = 'Runwa Sync'

const PUSH_DEBOUNCE_MS = 500
const WATCH_DEBOUNCE_MS = 400
// A cloud placeholder blocks a read until it downloads — or forever with a wedged client.
const READ_TIMEOUT_MS = 20000
const MAX_ENVELOPE_BYTES = 16 * 1024 * 1024
const WATCH_REARM_FIRST_MS = 2000
const WATCH_REARM_MAX_MS = 60000

const log = {
  info: (msg: string, meta?: unknown) => console.log(`[cloud-sync] ${msg}`, meta ?? ''),
  warn: (msg: string, meta?: unknown) => console.warn(`[cloud-sync] ${msg}`, meta ?? '')
}

let store: Store<{ config: SyncConfig }> | null = null

function configStore(): Store<{ config: SyncConfig }> {
  if (!store) {
    store = new Store<{ config: SyncConfig }>({
      name: 'runwa-cloud-sync',
      defaults: { config: { folderPath: '', deviceId: '', lastSync: 0, lastSeen: {}, decksAdoptedFor: '' } }
    })
  }
  return store
}

function getConfig(): SyncConfig {
  const cfg = (configStore().get('config') || {}) as Partial<SyncConfig>
  return {
    folderPath: typeof cfg.folderPath === 'string' ? cfg.folderPath : '',
    deviceId: typeof cfg.deviceId === 'string' ? cfg.deviceId : '',
    lastSync: typeof cfg.lastSync === 'number' ? cfg.lastSync : 0,
    lastSeen: cfg.lastSeen && typeof cfg.lastSeen === 'object' ? cfg.lastSeen : {},
    decksAdoptedFor: typeof cfg.decksAdoptedFor === 'string' ? cfg.decksAdoptedFor : ''
  }
}

function setConfig(patch: Partial<SyncConfig>): SyncConfig {
  const next = { ...getConfig(), ...patch }
  configStore().set('config', next)
  return next
}

let cachedDeviceId = ''

function deviceId(): string {
  if (cachedDeviceId) return cachedDeviceId
  const cfg = getConfig()
  cachedDeviceId = cfg.deviceId || randomUUID()
  if (!cfg.deviceId) setConfig({ deviceId: cachedDeviceId })
  return cachedDeviceId
}

function moduleEnabled(): boolean {
  return settingsStore.get().modules[CLOUD_SYNC_ID]?.enabled === true
}

function categoryEnabled(cat: CloudSyncCategory): boolean {
  return settingsStore.get().modules[CLOUD_SYNC_ID]?.config?.[cat] !== false
}

function isRunning(): boolean {
  return moduleEnabled() && isUsableDir(getConfig().folderPath)
}

function activeCategories(): CloudSyncCategory[] {
  return CLOUD_SYNC_CATEGORIES.filter((cat) => categoryEnabled(cat) && adapters.has(cat))
}

/** Best-effort iCloud Drive root. Windows: %USERPROFILE%\iCloudDrive; macOS: Mobile Documents. */
function detectICloudDrive(): string | null {
  const home = app.getPath('home')
  const candidates =
    process.platform === 'darwin'
      ? [path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs')]
      : [path.join(home, 'iCloudDrive'), path.join(home, 'iCloud Drive')]
  return candidates.find(isDirectory) ?? null
}

export function suggestedSyncFolder(): string | null {
  const icloud = detectICloudDrive()
  return icloud ? path.join(icloud, SYNC_FOLDER_NAME) : null
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

// An empty folderPath would make every joined path relative to the working directory.
function isUsableDir(dir: string): boolean {
  return !!dir && path.isAbsolute(dir)
}

// Canonical JSON (sorted keys) so identical payloads hash the same on every device.
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const obj = value as Record<string, unknown>
  const parts = Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
  return `{${parts.join(',')}}`
}

function hashOf(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex')
}

// ── Envelope names ──
// Only files named `<key>.<uuid>.json` (or a cloud client's fork of one) are ever read, written
// or deleted; the UUID makes a clash with a user's file practically impossible, which is what
// makes a shared folder safe.
const UUID_PATTERN = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
const UUID_RE = new RegExp(`^${UUID_PATTERN}$`)
// iCloud's " 2", Dropbox's " (… conflicted copy …)" / Google Drive's " (1)", OneDrive's "-HOST".
const FORK_SUFFIX_PATTERN = '(?: \\d{1,4}| \\([^()\\\\/]{1,160}\\)|-[A-Za-z0-9][A-Za-z0-9_-]{0,62})'
const ENVELOPE_NAME_RE = new RegExp(
  `^(${ALL_FILE_KEYS.join('|')})\\.(${UUID_PATTERN})(${FORK_SUFFIX_PATTERN}{0,3})\\.json$`
)
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

interface EnvelopeName {
  key: string
  deviceId: string
  fork: boolean
}

function parseEnvelopeName(name: string): EnvelopeName | null {
  const m = ENVELOPE_NAME_RE.exec(name)
  if (!m) return null
  return { key: m[1], deviceId: m[2].toLowerCase(), fork: m[3] !== '' }
}

function isOwnFileName(name: string, cat: CloudSyncCategory): boolean {
  const parsed = parseEnvelopeName(name)
  return !!parsed && parsed.key === fileKey(cat) && parsed.deviceId === deviceId().toLowerCase()
}

/** Stricter than what reading accepts: name and content must agree it is a whole envelope. */
function isDeletableEnvelope(name: string, env: SyncEnvelope, cat: CloudSyncCategory, ownerId?: string): boolean {
  const parsed = parseEnvelopeName(name)
  const key = fileKey(cat)
  if (!parsed || parsed.key !== key) return false
  if (env.schema !== 1 || env.category !== key) return false
  if (typeof env.updatedAt !== 'number' || !Number.isFinite(env.updatedAt)) return false
  if (typeof env.hash !== 'string' || !SHA256_HEX_RE.test(env.hash)) return false
  if (typeof env.deviceId !== 'string' || !UUID_RE.test(env.deviceId)) return false
  const id = env.deviceId.toLowerCase()
  if (parsed.deviceId !== id) return false
  return ownerId === undefined || id === ownerId.toLowerCase()
}

// Each device writes only its own file, so two devices never write the same one — a shared file
// is what makes iCloud/OneDrive spawn "name 2.json" conflict copies.
function selfFileName(cat: CloudSyncCategory): string {
  return `${fileKey(cat)}.${deviceId()}.json`
}

function ownFileNames(cat: CloudSyncCategory, dir: string): string[] {
  if (!isUsableDir(dir)) return []
  try {
    return fs.readdirSync(dir).filter((n) => isOwnFileName(n, cat))
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') log.warn('readdir failed', { dir, err: String(err) })
    return []
  }
}

// Must count forks too: if a renamed upload ("<id> 2.json") read as "our file is gone", we'd
// rewrite it, the client would rename it again, and forks would pile up without end.
function selfFileExists(cat: CloudSyncCategory, dir: string): boolean {
  return ownFileNames(cat, dir).length > 0
}

async function removeSyncFile(dir: string, name: string, what: string): Promise<void> {
  try {
    await fs.promises.unlink(path.join(dir, name))
    log.info(what, { name })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') log.warn('unlink failed', { name, err: String(err) })
  }
}

// Copies left alone this run, so a broken one isn't re-read on every push.
const keptOwnCopies = new Set<string>()

/** Async and not awaited on the push path: a fork may still be a cloud placeholder. */
async function pruneOwnFiles(cat: CloudSyncCategory, keepName: string, dir: string): Promise<void> {
  const ownId = deviceId()
  for (const name of ownFileNames(cat, dir)) {
    if (name === keepName) continue
    const file = path.join(dir, name)
    if (keptOwnCopies.has(file)) continue
    const env = await readEnvelopeFromFile(file, cat)
    if (!env || !isDeletableEnvelope(name, env, cat, ownId)) {
      keptOwnCopies.add(file)
      continue
    }
    await removeSyncFile(dir, name, 'pruned own copy')
  }
}

function ensureSyncDir(dir: string): boolean {
  if (!isUsableDir(dir)) return false
  try {
    fs.mkdirSync(dir, { recursive: true })
    return true
  } catch (err) {
    log.warn('cannot create sync dir', { dir, err: String(err) })
    return false
  }
}

async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms (file not downloaded yet?)`)), ms)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function readEnvelopeFromFile(file: string, cat: CloudSyncCategory): Promise<SyncEnvelope | null> {
  try {
    // stat answers from metadata without making the cloud client download anything.
    const stat = await withTimeout(fs.promises.stat(file), READ_TIMEOUT_MS, 'stat')
    if (!stat.isFile() || stat.size > MAX_ENVELOPE_BYTES) return null
    const raw = await withTimeout(fs.promises.readFile(file, 'utf-8'), READ_TIMEOUT_MS, 'read')
    const env = JSON.parse(raw) as SyncEnvelope
    if (!env || env.category !== fileKey(cat) || typeof env.updatedAt !== 'number' || typeof env.hash !== 'string') {
      return null
    }
    return env
  } catch (err) {
    // Half-written (the client mid-flight) or not downloaded yet: the watcher fires again later.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') log.warn('read envelope failed', { file, err: String(err) })
    return null
  }
}

async function listEnvelopes(cat: CloudSyncCategory, dir: string): Promise<SyncEnvelope[]> {
  if (!isUsableDir(dir)) return []
  let names: string[]
  try {
    names = await fs.promises.readdir(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') log.warn('readdir failed', { dir, err: String(err) })
    return []
  }
  const key = fileKey(cat)
  const envs: SyncEnvelope[] = []
  for (const name of names) {
    if (parseEnvelopeName(name)?.key !== key) continue
    const env = await readEnvelopeFromFile(path.join(dir, name), cat)
    if (env) envs.push(env)
  }
  return envs
}

/** Collapse our own copies to the newest, and drop other devices' forks older than what we
 *  hold. Other devices' own files are never touched. */
async function cleanupSupersededFiles(cat: CloudSyncCategory, generation: number): Promise<void> {
  const dir = getConfig().folderPath
  if (!isRunCurrent(generation) || !isUsableDir(dir)) return
  let names: string[]
  try {
    names = await fs.promises.readdir(dir)
  } catch {
    return
  }
  const ownId = deviceId()
  const own = names.filter((n) => isOwnFileName(n, cat))
  if (own.length > 1) {
    const whole: string[] = []
    let best: { name: string; ts: number } | null = null
    for (const name of own) {
      const env = await readEnvelopeFromFile(path.join(dir, name), cat)
      if (!isRunCurrent(generation)) return
      if (!env || !isDeletableEnvelope(name, env, cat, ownId)) continue
      whole.push(name)
      if (!best || env.updatedAt > best.ts) best = { name, ts: env.updatedAt }
    }
    for (const name of whole) {
      if (best && name !== best.name) await removeSyncFile(dir, name, 'pruned own copy')
    }
  }

  const newest = lastSeen.get(fileKey(cat))?.updatedAt ?? 0
  if (!newest) return
  for (const name of names) {
    const parsed = parseEnvelopeName(name)
    if (!parsed || parsed.key !== fileKey(cat) || !parsed.fork || isOwnFileName(name, cat)) continue
    const env = await readEnvelopeFromFile(path.join(dir, name), cat)
    if (!isRunCurrent(generation)) return
    if (!env || env.updatedAt >= newest || !isDeletableEnvelope(name, env, cat)) continue
    await removeSyncFile(dir, name, 'removed superseded copy')
  }
}

// In place, not temp-then-rename: iCloud for Windows sees a rename as delete + create and forks
// the version it was uploading. One writer per file, and readers skip a half-written one.
function writeEnvelopeSelf(cat: CloudSyncCategory, dir: string, data: unknown, hash: string, updatedAt: number): boolean {
  if (!ensureSyncDir(dir)) return false
  const env: SyncEnvelope = { schema: 1, category: fileKey(cat), updatedAt, deviceId: deviceId(), hash, data }
  try {
    fs.writeFileSync(path.join(dir, selfFileName(cat)), JSON.stringify(env), 'utf-8')
    return true
  } catch (err) {
    log.warn('write envelope failed', { cat, err: String(err) })
    return false
  }
}

// ── Runtime state ──
const adapters = new Map<CloudSyncCategory, SyncAdapter>()
const lastSeen = new Map<string, SeenMark>()
const pushTimers = new Map<CloudSyncCategory, ReturnType<typeof setTimeout>>()
let watcher: fs.FSWatcher | null = null
let watchDebounce: ReturnType<typeof setTimeout> | null = null
let watchRearm: ReturnType<typeof setTimeout> | null = null
let watchRearmDelay = WATCH_REARM_FIRST_MS
let runtimeState: 'idle' | 'syncing' | 'error' = 'idle'
let runtimeError: string | null = null
// Set while an incoming payload is applied, so the store's change event doesn't bounce back as a push.
let applying = false
// Bumped when setup changes; async folder reads outlive a click and must not apply stale data.
let syncGeneration = 0
let statusListener: ((info: CloudSyncInfo) => void) | null = null
const startedListeners: Array<() => void> = []

function isRunCurrent(generation: number): boolean {
  return generation === syncGeneration
}

function setSeen(cat: CloudSyncCategory, hash: string, updatedAt: number): void {
  lastSeen.set(fileKey(cat), { hash, updatedAt })
  setConfig({ lastSeen: Object.fromEntries(lastSeen) })
}

function touchLastSync(): void {
  setConfig({ lastSync: Date.now() })
}

export function getSyncInfo(): CloudSyncInfo {
  const cfg = getConfig()
  let state: CloudSyncState
  if (!moduleEnabled()) state = 'disabled'
  else if (!isUsableDir(cfg.folderPath)) state = 'needs-folder'
  else state = runtimeState
  return {
    folderPath: cfg.folderPath,
    suggestedFolder: suggestedSyncFolder(),
    state,
    lastSync: cfg.lastSync,
    error: state === 'error' ? runtimeError : null
  }
}

export function onSyncStatus(listener: (info: CloudSyncInfo) => void): void {
  statusListener = listener
}

function broadcastStatus(): void {
  try {
    statusListener?.(getSyncInfo())
  } catch (err) {
    log.warn('status broadcast failed', String(err))
  }
}

function setRuntimeState(state: 'idle' | 'syncing' | 'error', error: string | null = null): void {
  runtimeState = state
  runtimeError = error
  broadcastStatus()
}

export function registerSyncCategory(cat: CloudSyncCategory, adapter: SyncAdapter): void {
  if (adapter.perOs !== PER_OS_CATEGORIES.has(cat)) {
    throw new Error(`cloud-sync: ${cat} perOs flag disagrees with PER_OS_CATEGORIES`)
  }
  adapters.set(cat, adapter)
}

function isActive(cat: CloudSyncCategory): boolean {
  return isRunning() && categoryEnabled(cat) && adapters.has(cat)
}

// ── Push ──
/** A store calls this when its data changed; pushes after a short debounce. */
export function notifyCloudChange(cat: CloudSyncCategory): void {
  if (applying || !isActive(cat)) return
  const existing = pushTimers.get(cat)
  if (existing) clearTimeout(existing)
  pushTimers.set(
    cat,
    setTimeout(() => {
      pushTimers.delete(cat)
      pushIfChanged(cat)
    }, PUSH_DEBOUNCE_MS)
  )
}

/** `supersedes`: updatedAt of the copy this one follows, honoured even when that device's
 *  clock runs ahead of ours. */
function pushIfChanged(cat: CloudSyncCategory, supersedes = 0): void {
  if (!isActive(cat)) return
  let data: unknown
  try {
    data = adapters.get(cat)!.read()
  } catch (err) {
    log.warn('read failed', { cat, err: String(err) })
    return
  }
  const dir = getConfig().folderPath
  const h = hashOf(data)
  const seen = lastSeen.get(fileKey(cat))
  if (seen && seen.hash === h && selfFileExists(cat, dir)) return
  const updatedAt = Math.max(Date.now(), supersedes + 1, (seen?.updatedAt ?? 0) + 1)
  if (!writeEnvelopeSelf(cat, dir, data, h, updatedAt)) return
  setSeen(cat, h, updatedAt)
  touchLastSync()
  void pruneOwnFiles(cat, selfFileName(cat), dir).catch((err: unknown) =>
    log.warn('pruning own copies failed', { cat, err: String(err) })
  )
  log.info('pushed', { cat })
  broadcastStatus()
}

// ── Backups ──
const BACKUPS_KEPT = 20

/** Keep what this machine holds before an incoming copy replaces or joins it, in
 *  `<userData>/cloud-sync-backups`: the last BACKUPS_KEPT per category. */
function backupLocal(cat: CloudSyncCategory, data: unknown): void {
  try {
    const dir = path.join(app.getPath('userData'), 'cloud-sync-backups')
    fs.mkdirSync(dir, { recursive: true })
    const key = fileKey(cat)
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    fs.writeFileSync(path.join(dir, `${key}.${stamp}.json`), JSON.stringify(data, null, 2), 'utf-8')
    const old = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(`${key}.`) && name.endsWith('.json'))
      .sort()
    for (const name of old.slice(0, Math.max(0, old.length - BACKUPS_KEPT))) {
      fs.rmSync(path.join(dir, name), { force: true })
    }
  } catch (err) {
    log.warn('backup failed', { cat, err: String(err) })
  }
}

/** First contact with the folder's copies of a category: fold every other device's copy into
 *  ours (oldest first, so the newest has the last word on a clash), then publish the result
 *  as superseding them all. */
async function joinCategory(
  cat: CloudSyncCategory,
  adapter: SyncAdapter & { join: NonNullable<SyncAdapter['join']> },
  others: SyncEnvelope[],
  local: unknown,
  generation: number
): Promise<void> {
  let joined = local
  for (const env of [...others].sort((a, b) => a.updatedAt - b.updatedAt)) {
    joined = adapter.join(joined, env.data)
  }
  const newest = others.reduce((max, env) => Math.max(max, env.updatedAt), 0)
  if (hashOf(joined) !== hashOf(local)) {
    backupLocal(cat, local)
    applying = true
    try {
      await adapter.write(joined)
    } catch (err) {
      log.warn('join failed', { cat, err: String(err) })
      return
    } finally {
      applying = false
    }
  }
  if (!isRunCurrent(generation)) return
  log.info('joined', { cat, copies: others.length })
  pushIfChanged(cat, newest)
}

// ── Pull ──
async function pullCategory(cat: CloudSyncCategory, generation: number): Promise<void> {
  if (!isRunCurrent(generation) || !isActive(cat)) return
  const adapter = adapters.get(cat)!
  const ownId = deviceId()
  const envs = await listEnvelopes(cat, getConfig().folderPath)
  if (!isRunCurrent(generation) || !isActive(cat)) return
  if (adapter.merge) {
    await mergeCategory(cat, adapter, envs, ownId, generation)
    return
  }

  // Newest across the OTHER devices; our own file never overrides local state.
  const others = envs.filter((env) => env.deviceId.toLowerCase() !== ownId.toLowerCase())
  let winner: SyncEnvelope | null = null
  for (const env of others) {
    if (!winner || env.updatedAt > winner.updatedAt) winner = env
  }
  if (!winner) return

  let local: unknown
  let localHash: string
  try {
    local = adapter.read()
    localHash = hashOf(local)
  } catch (err) {
    log.warn('read failed', { cat, err: String(err) })
    return
  }
  const join = adapter.join
  if (!lastSeen.has(fileKey(cat)) && join && winner.hash !== localHash) {
    await joinCategory(cat, { ...adapter, join }, others, local, generation)
    return
  }
  if (winner.hash === localHash) {
    setSeen(cat, winner.hash, Math.max(winner.updatedAt, lastSeen.get(fileKey(cat))?.updatedAt ?? 0))
    return
  }
  // A local edit newer than the remote copy wins; the push that follows publishes it.
  if (winner.updatedAt <= (lastSeen.get(fileKey(cat))?.updatedAt ?? 0)) return

  backupLocal(cat, local)
  applying = true
  try {
    await adapter.write(winner.data)
    if (!isRunCurrent(generation)) return
    // The adapter may normalise what came in (sanitising, keeping local-only keys). Record what
    // we hold now, dated as the winner, so the next push doesn't republish it as news.
    setSeen(cat, hashOf(adapter.read()), winner.updatedAt)
    touchLastSync()
    log.info('adopted', { cat, from: winner.deviceId })
  } catch (err) {
    log.warn('apply failed', { cat, err: String(err) })
  } finally {
    applying = false
  }
}

// Hashes of copies already folded in this run; merging is idempotent, this only skips work.
const mergedHashes = new Map<CloudSyncCategory, Set<string>>()

async function mergeCategory(
  cat: CloudSyncCategory,
  adapter: SyncAdapter,
  envs: SyncEnvelope[],
  ownId: string,
  generation: number
): Promise<void> {
  const merged = mergedHashes.get(cat) ?? new Set<string>()
  mergedHashes.set(cat, merged)
  const others = envs
    .filter((env) => env.deviceId.toLowerCase() !== ownId.toLowerCase() && !merged.has(env.hash))
    .sort((a, b) => a.updatedAt - b.updatedAt)
  if (others.length === 0) return
  applying = true
  try {
    for (const env of others) {
      if (!isRunCurrent(generation) || !isActive(cat)) return
      await adapter.write(env.data)
      merged.add(env.hash)
      log.info('merged', { cat, from: env.deviceId })
    }
  } catch (err) {
    log.warn('merge failed', { cat, err: String(err) })
  } finally {
    applying = false
  }
  touchLastSync()
  pushIfChanged(cat)
}

async function pullAll(): Promise<void> {
  if (!isRunning()) return
  const generation = syncGeneration
  for (const cat of activeCategories()) {
    if (!isRunCurrent(generation)) return
    await pullCategory(cat, generation)
  }
  if (isRunCurrent(generation)) broadcastStatus()
}

// ── Watcher ──
function startWatcher(): void {
  stopWatcher()
  if (!ensureSyncDir(getConfig().folderPath)) return
  if (!armWatcher()) scheduleWatcherRearm()
}

function armWatcher(): boolean {
  const dir = getConfig().folderPath
  if (!isUsableDir(dir)) return false
  let w: fs.FSWatcher
  try {
    w = fs.watch(dir, { persistent: false }, (_event, filename) => {
      if (watcher !== w) return
      // The folder may hold the user's files and .DS_Store churn; only envelopes trigger a pull.
      if (filename && !parseEnvelopeName(filename)) {
        if (!fs.existsSync(dir)) {
          log.warn('sync folder disappeared', { dir })
          scheduleWatcherRearm()
        }
        return
      }
      if (watchDebounce) clearTimeout(watchDebounce)
      watchDebounce = setTimeout(() => {
        watchDebounce = null
        void pullAll()
      }, WATCH_DEBOUNCE_MS)
    })
  } catch (err) {
    log.warn('watch failed', { dir, err: String(err) })
    return false
  }
  // Without a listener, Windows' EPERM on a deleted folder is an uncaught exception.
  w.on('error', (err) => {
    log.warn('watcher error', { dir, err: String(err) })
    if (watcher === w) scheduleWatcherRearm()
  })
  watcher = w
  watchRearmDelay = WATCH_REARM_FIRST_MS
  log.info('watching', dir)
  return true
}

function scheduleWatcherRearm(): void {
  closeWatcher()
  if (watchRearm) return
  const delay = Math.max(watchRearmDelay, WATCH_REARM_FIRST_MS)
  watchRearmDelay = Math.min(delay * 2, WATCH_REARM_MAX_MS)
  watchRearm = setTimeout(() => {
    watchRearm = null
    if (!isRunning()) return
    if (fs.existsSync(getConfig().folderPath) && armWatcher()) {
      void pullAll()
      return
    }
    scheduleWatcherRearm()
  }, delay)
}

function stopWatcher(): void {
  if (watchDebounce) clearTimeout(watchDebounce)
  if (watchRearm) clearTimeout(watchRearm)
  watchDebounce = null
  watchRearm = null
  watchRearmDelay = WATCH_REARM_FIRST_MS
  closeWatcher()
}

function closeWatcher(): void {
  const w = watcher
  watcher = null
  try {
    w?.close()
  } catch (err) {
    log.warn('closing the watcher failed', String(err))
  }
}

function clearPushTimers(): void {
  for (const timer of pushTimers.values()) clearTimeout(timer)
  pushTimers.clear()
}

// ── Public operations ──
/** Pull each enabled category (adopting newer remote copies), then publish ours where it is
 *  newer or missing. */
export async function syncNow(): Promise<CloudSyncInfo> {
  if (!isRunning()) return getSyncInfo()
  const generation = syncGeneration
  setRuntimeState('syncing')
  try {
    for (const cat of activeCategories()) {
      if (!isRunCurrent(generation)) break
      await pullCategory(cat, generation)
      if (!isRunCurrent(generation)) break
      pushIfChanged(cat)
      await cleanupSupersededFiles(cat, generation)
    }
    if (isRunCurrent(generation) && isRunning()) {
      touchLastSync()
      setRuntimeState('idle')
    }
  } catch (err) {
    if (isRunCurrent(generation)) {
      setRuntimeState('error', String((err as Error)?.message ?? err))
      log.warn('sync failed', String(err))
    }
  }
  return getSyncInfo()
}

/** (Re)start from the current settings: stop whatever runs, then reconcile and watch if on. */
export async function restartSync(): Promise<void> {
  syncGeneration += 1
  const generation = syncGeneration
  clearPushTimers()
  stopWatcher()
  runtimeState = 'idle'
  runtimeError = null
  if (!isRunning()) {
    broadcastStatus()
    return
  }
  lastSeen.clear()
  mergedHashes.clear()
  for (const [key, mark] of Object.entries(getConfig().lastSeen)) lastSeen.set(key, mark)
  await syncNow()
  if (!isRunCurrent(generation) || !isRunning()) return
  startWatcher()
  for (const listener of startedListeners) {
    try {
      listener()
    } catch (err) {
      log.warn('started listener failed', String(err))
    }
  }
}

/** After each (re)start that left sync running: folder, switch or categories changed. */
export function onSyncStarted(listener: () => void): void {
  startedListeners.push(listener)
}

/** `<sync folder>/decks` while decks sync; null when Flashcards don't sync on this machine. */
export function syncedDecksFolder(): string | null {
  return isActive('flashcards') ? path.join(getConfig().folderPath, CLOUD_SYNC_DECKS_DIR) : null
}

export function decksAdoptedFor(): string {
  return getConfig().decksAdoptedFor
}

export function markDecksAdopted(folderPath: string): void {
  setConfig({ decksAdoptedFor: folderPath })
}

export function stopSync(): void {
  syncGeneration += 1
  clearPushTimers()
  stopWatcher()
}

/** Synchronous best-effort flush for quit, where async work may never finish. */
export function flushPushSync(): void {
  if (!isRunning()) return
  for (const cat of activeCategories()) {
    const t = pushTimers.get(cat)
    if (!t) continue
    clearTimeout(t)
    pushTimers.delete(cat)
    pushIfChanged(cat)
  }
}

export function setSyncFolder(folderPath: string): void {
  // Another folder holds other copies: meeting them is a first contact again, which joins
  // them with ours rather than letting the newest replace what this machine has.
  if (folderPath !== getConfig().folderPath) {
    lastSeen.clear()
    setConfig({ folderPath, lastSeen: {} })
  } else {
    setConfig({ folderPath })
  }
  log.info('sync folder set', { folderPath })
}

export { isUsableDir }
