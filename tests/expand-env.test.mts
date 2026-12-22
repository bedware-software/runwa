import { test } from 'node:test'
import assert from 'node:assert/strict'
import { expandWindowsEnv } from '../src/main/modules/app-search/expand-env.ts'

const env = { HOMEDRIVE: 'C:', HOMEPATH: String.raw`\Users\me`, SystemRoot: String.raw`C:\WINDOWS` }

test('the PowerShell shortcut "Start in" expands to the home folder', () => {
  assert.equal(expandWindowsEnv('%HOMEDRIVE%%HOMEPATH%', env), String.raw`C:\Users\me`)
})

test('names are case-insensitive, like Windows', () => {
  assert.equal(expandWindowsEnv(String.raw`%systemroot%\System32`, env), String.raw`C:\WINDOWS\System32`)
})

test('an unknown name stays as written', () => {
  assert.equal(expandWindowsEnv(String.raw`%NOPE%\x`, env), String.raw`%NOPE%\x`)
})

test('plain paths and empty strings pass through', () => {
  assert.equal(expandWindowsEnv(String.raw`C:\Tools`, env), String.raw`C:\Tools`)
  assert.equal(expandWindowsEnv('', env), '')
})
