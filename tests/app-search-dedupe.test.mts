import { test } from 'node:test'
import assert from 'node:assert/strict'
import { aliasFor, dedupeByName, type DedupeEntry } from '../src/main/modules/app-search/pure/dedupe.ts'

const LNK_DIR = 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\'

const claudeLnk: DedupeEntry = {
  id: `start-menu:${LNK_DIR}Claude.lnk`,
  name: 'Claude',
  filePath: `${LNK_DIR}Claude.lnk`
}
const claudeUwp: DedupeEntry = {
  id: 'uwp:Claude_pzs8sxrjxfjjc!Claude',
  name: 'Claude',
  uwpAppId: 'Claude_pzs8sxrjxfjjc!Claude'
}
const pwaLnk: DedupeEntry = {
  id: `start-menu:${LNK_DIR}Draw+.lnk`,
  name: 'Draw+',
  filePath: `${LNK_DIR}Draw+.lnk`
}
const pwaUwp: DedupeEntry = {
  id: 'uwp:app.excalidraw.com!App',
  name: 'draw+',
  uwpAppId: 'app.excalidraw.com!App'
}

const packaged = new Set([claudeLnk.filePath])
const isPackaged = (p: string): boolean => packaged.has(p)

test('a packaged-app shortcut yields to the Store entry, in either order', () => {
  for (const order of [
    [claudeLnk, claudeUwp],
    [claudeUwp, claudeLnk]
  ]) {
    const [kept] = dedupeByName(order, isPackaged)
    assert.equal(kept.id, claudeUwp.id)
    assert.deepEqual(kept.mergedIds, [claudeLnk.id])
  }
})

test('a shortcut with a real target still wins over the Store entry', () => {
  for (const order of [
    [pwaLnk, pwaUwp],
    [pwaUwp, pwaLnk]
  ]) {
    const [kept] = dedupeByName(order, isPackaged)
    assert.equal(kept.id, pwaLnk.id)
    assert.deepEqual(kept.mergedIds, [pwaUwp.id])
  }
})

test('an alias saved against either merged id stays on the app', () => {
  const [claude] = dedupeByName([claudeLnk, claudeUwp], isPackaged)
  assert.equal(aliasFor(claude, { [claudeUwp.id]: 'clod' }), 'clod')
  assert.equal(aliasFor(claude, { [claudeLnk.id]: 'clod' }), 'clod')

  const [draw] = dedupeByName([pwaUwp, pwaLnk], isPackaged)
  assert.equal(aliasFor(draw, { [pwaUwp.id]: 'draw' }), 'draw')
  // The kept entry's own alias wins over a merged one.
  assert.equal(aliasFor(draw, { [pwaUwp.id]: 'old', [pwaLnk.id]: 'new' }), 'new')
})

test('distinct names are untouched', () => {
  const out = dedupeByName([claudeLnk, pwaLnk], isPackaged)
  assert.deepEqual(
    out.map((e) => e.id),
    [claudeLnk.id, pwaLnk.id]
  )
  assert.equal(out[0].mergedIds, undefined)
})
