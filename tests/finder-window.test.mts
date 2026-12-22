import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  FINDER_APP_PATH,
  pickFinderWindow,
  type WindowVisibility
} from '../src/main/modules/app-search/pure/finder-window.ts'

const win = (id: string, title = 'Downloads', executablePath = FINDER_APP_PATH) => ({
  id,
  title,
  executablePath
})

function pick(
  all: ReturnType<typeof win>[],
  options: {
    current?: string[]
    states?: Record<string, WindowVisibility>
    titlesReadable?: boolean
  } = {}
) {
  const target = pickFinderWindow({
    all,
    currentSpaceIds: options.current ?? [],
    titlesReadable: options.titlesReadable ?? true,
    visibilityOf: (id) => options.states?.[id] ?? 'shown'
  })
  return target && [target.window.id, target.visibility]
}

test('a window on another Space is picked, the most recent one first', () => {
  assert.deepEqual(pick([win('1:12'), win('1:11')], { current: ['7:1'] }), ['1:12', 'shown'])
})

test('a window on the Space in view wins over a more recent one elsewhere', () => {
  assert.deepEqual(pick([win('1:12'), win('1:11')], { current: ['7:1', '1:11'] }), [
    '1:11',
    'shown'
  ])
})

test('of several windows in view the topmost is picked', () => {
  assert.deepEqual(pick([win('1:12'), win('1:11')], { current: ['1:11', '1:12'] }), [
    '1:11',
    'shown'
  ])
})

test('a minimized window is picked only when there is no other', () => {
  const states: Record<string, WindowVisibility> = { '1:12': 'minimized' }
  assert.deepEqual(pick([win('1:12'), win('1:11')], { states }), ['1:11', 'shown'])
  assert.deepEqual(pick([win('1:12')], { states }), ['1:12', 'minimized'])
})

test('a window hidden with Finder goes before a minimized one', () => {
  const states: Record<string, WindowVisibility> = { '1:12': 'minimized', '1:11': 'hidden' }
  assert.deepEqual(pick([win('1:12'), win('1:11')], { states }), ['1:11', 'hidden'])
})

test("Finder's untitled surfaces and other apps' windows are not Finder windows", () => {
  const others = [win('1:139', ''), win('7:1', 'Inbox', '/Applications/Mail.app')]
  assert.equal(pick(others, { current: ['1:139', '7:1'] }), null)
})

test('blank titles count when titles cannot be read', () => {
  assert.deepEqual(pick([win('1:11', '')], { titlesReadable: false }), ['1:11', 'shown'])
})
