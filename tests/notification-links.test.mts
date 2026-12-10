import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanNotificationLink,
  readNotificationButtons
} from '../src/shared/notifications.ts'
import { windowsToastXml } from '../src/main/modules/notifications/pure/toast-xml.ts'

const CLAUDE = 'claude://claude.ai/epitaxy/local_abc'

test('links: web, mail and claude:// pass, the rest is dropped', () => {
  assert.equal(cleanNotificationLink(CLAUDE), CLAUDE)
  assert.equal(cleanNotificationLink(' https://x.y/a?b=c '), 'https://x.y/a?b=c')
  assert.equal(cleanNotificationLink('mailto:a@b.c'), 'mailto:a@b.c')
  for (const bad of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'ms-msdt:/id PCWDiagnostic',
    'search-ms:query=x',
    'C:\\Windows\\System32\\calc.exe',
    '/Applications/Calculator.app',
    'https://x.y/a b',
    'https://x.y/\nfile:///x',
    '',
    42,
    undefined,
    `https://x.y/${'a'.repeat(3000)}`
  ]) {
    assert.equal(cleanNotificationLink(bad), undefined, String(bad))
  }
})

test('buttons: TEXT opens --open, TEXT=URL its own, TEXT= only closes', () => {
  assert.deepEqual(
    readNotificationButtons(['Добро', 'Позже=', 'Сайт=https://x.y/?q=a=b'], CLAUDE),
    [
      { text: 'Добро', open: CLAUDE },
      { text: 'Позже' },
      { text: 'Сайт', open: 'https://x.y/?q=a=b' }
    ]
  )
})

test('buttons: without --open a plain button only closes', () => {
  assert.deepEqual(readNotificationButtons(['OK'], undefined), [{ text: 'OK' }])
})

test('buttons: bad links, empty text and extras are dropped, long text is cut', () => {
  assert.deepEqual(
    readNotificationButtons(
      ['Run=file:///bin/sh', '=https://x.y', '  ', 7, 'A', 'B', 'C', 'D'],
      undefined
    ),
    [{ text: 'A' }, { text: 'B' }, { text: 'C' }]
  )
  const [long] = readNotificationButtons(['x'.repeat(40)], undefined)
  assert.equal(long.text.length, 24)
  assert.ok(long.text.endsWith('…'))
  assert.deepEqual(readNotificationButtons('Добро', CLAUDE), [])
})

test('Windows toast: protocol links, dismiss button, escaped text', () => {
  const xml = windowsToastXml({
    title: 'Воевода <Mac>',
    body: 'a & "b"',
    silent: true,
    open: `${CLAUDE}?a=1&b=2`,
    buttons: [{ text: 'Добро', open: CLAUDE }, { text: 'Позже' }]
  })
  assert.match(xml, /^<toast activationType="protocol" launch="claude:\/\/claude\.ai\/epitaxy\/local_abc\?a=1&amp;b=2">/)
  assert.match(xml, /<text>Воевода &lt;Mac&gt;<\/text><text>a &amp; &quot;b&quot;<\/text>/)
  assert.match(xml, /<action content="Добро" activationType="protocol" arguments="claude:\/\/claude\.ai\/epitaxy\/local_abc"\/>/)
  assert.match(xml, /<action content="Позже" activationType="system" arguments="dismiss"\/>/)
  assert.match(xml, /<audio silent="true"\/><\/toast>$/)
})

test('Windows toast: no link, no launch attribute', () => {
  const xml = windowsToastXml({ title: 't', body: 'b', silent: false, buttons: [{ text: 'OK' }] })
  assert.match(xml, /^<toast>/)
  assert.doesNotMatch(xml, /audio/)
})
