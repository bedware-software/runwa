import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  joinHotstrings,
  joinModules,
  joinUserCommands
} from '../src/main/modules/cloud-sync/join.ts'

const cmd = (id: string, name: string, appScope = '') => ({ id, name, kind: 'shell', action: 'x', appScope })

test('a computer joining keeps its own commands and gains the others', () => {
  const air = [cmd('example:downloads', 'Open Downloads'), cmd('b1', 'Backlight on'), cmd('b2', 'Backlight off')]
  const pro = [cmd('example:downloads', 'Open Downloads'), cmd('example:calculator', 'Open Calculator')]
  const joined = joinUserCommands(air, pro) as { id: string }[]
  assert.deepEqual(
    joined.map((c) => c.id),
    ['example:downloads', 'b1', 'b2', 'example:calculator']
  )
})

test('the same name for the same app counts as one command; another app keeps its own', () => {
  const joined = joinUserCommands([cmd('a', 'Build', 'IntelliJ IDEA')], [
    cmd('b', 'build', 'IntelliJ IDEA'),
    cmd('c', 'Build', 'Code')
  ]) as { id: string }[]
  assert.deepEqual(joined.map((c) => c.id), ['a', 'c'])
})

test('hotstrings: rule lines only the other copy has are appended once', () => {
  const joined = joinHotstrings('# mine\nTY -> thank you\n', '# theirs\nTY -> thank you\nBRB -> be right back\nBRB -> be right back\n')
  assert.equal(
    joined,
    '# mine\nTY -> thank you\n\n# Added from another computer when Cloud Sync joined them:\nBRB -> be right back\n'
  )
  assert.equal(joinHotstrings('A -> b\n', '# only comments\n'), 'A -> b\n')
  assert.equal(joinHotstrings(null, 'A -> b'), 'A -> b')
})

test('modules: ours win, theirs fill in what we lack', () => {
  const joined = joinModules(
    { 'app-search': { enabled: true, aliases: { 'app:x': 'x' } } },
    { 'app-search': { enabled: false, aliases: { 'app:x': 'other', 'app:y': 'y' } }, flashcards: { enabled: true } }
  )
  assert.deepEqual(joined, {
    'app-search': { enabled: true, aliases: { 'app:x': 'x', 'app:y': 'y' } },
    flashcards: { enabled: true }
  })
})
