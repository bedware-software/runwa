// Run with `npm test`. Which desktop background each theme asks for.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  backgroundFor,
  readAutoDarkModeConfig,
  sameWindowsBackground
} from '../src/shared/auto-dark-mode.ts'

const read = (values: Record<string, unknown>) => readAutoDarkModeConfig(values).config

test('without a picture a theme uses its color', () => {
  const config = read({ lightBackgroundColor: '#ffffff' })
  assert.deepEqual(backgroundFor(config, 'light'), { color: '#FFFFFF' })
  assert.deepEqual(backgroundFor(config, 'dark'), { color: '#000000' })
})

test('each theme has a picture of its own', () => {
  const config = read({ darkBackgroundPicture: 'C:\\dark.png' })
  assert.deepEqual(backgroundFor(config, 'dark'), { picture: 'C:\\dark.png' })
  assert.deepEqual(backgroundFor(config, 'light'), { color: '#FFFFFF' })
})

test('a malformed picture value counts as none', () => {
  assert.deepEqual(backgroundFor(read({ darkBackgroundPicture: 5 }), 'dark'), {
    color: '#000000'
  })
})

test('choosing a picture counts as a background change', () => {
  const before = read({})
  assert.equal(sameWindowsBackground(before, read({})), true)
  assert.equal(
    sameWindowsBackground(before, read({ lightBackgroundPicture: 'C:\\light.png' })),
    false
  )
})
