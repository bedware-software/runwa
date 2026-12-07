import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import {
  runtimePackages,
  missingInNodeModules,
  missingInAsar,
  describe
} from '../scripts/check-packaged-deps.mjs'

const asar = createRequire(import.meta.url)('@electron/asar')

const lock = {
  name: 'fixture',
  lockfileVersion: 3,
  packages: {
    '': { name: 'fixture' },
    'node_modules/serialport': { version: '13.0.0' },
    'node_modules/serialport/node_modules/debug': { version: '4.4.0' },
    'node_modules/@serialport/stream': { version: '13.0.0' },
    'node_modules/vite': { version: '8.4.1', dev: true },
    'node_modules/fsevents': { version: '2.3.3', optional: true },
    'node_modules/esbuild-wasm': { version: '1.0.0', devOptional: true }
  }
}

function fixture(installed: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'packaged-deps-'))
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock))
  writeFileSync(join(dir, 'package.json'), '{"name":"fixture"}')
  for (const [path, version] of Object.entries(installed)) {
    mkdirSync(join(dir, path), { recursive: true })
    writeFileSync(join(dir, path, 'package.json'), JSON.stringify({ version }))
  }
  return dir
}

const all = {
  'node_modules/serialport': '13.0.0',
  'node_modules/serialport/node_modules/debug': '4.4.0',
  'node_modules/@serialport/stream': '13.0.0'
}

test('runtime packages leave out dev and optional ones', () => {
  const dir = fixture({})
  try {
    assert.deepEqual(
      runtimePackages(dir).map((p) => p.path),
      ['node_modules/serialport', 'node_modules/serialport/node_modules/debug', 'node_modules/@serialport/stream']
    )
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('node_modules check names a missing package and a stale version', () => {
  const dir = fixture({ ...all, 'node_modules/serialport': '12.0.0', 'node_modules/@serialport/stream': '' })
  rmSync(join(dir, 'node_modules/@serialport'), { recursive: true })
  try {
    assert.equal(describe(missingInNodeModules(dir)), 'serialport@13.0.0, @serialport/stream@13.0.0')
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('node_modules check passes when everything is installed', () => {
  const dir = fixture(all)
  try {
    assert.deepEqual(missingInNodeModules(dir), [])
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('asar check finds a package wherever electron-builder nested it', async () => {
  const dir = fixture({})
  const app = join(dir, 'app')
  // electron-builder hoisted debug and nested @serialport/stream under serialport.
  for (const [path, version] of Object.entries({
    'node_modules/serialport': '13.0.0',
    'node_modules/debug': '4.4.0',
    'node_modules/serialport/node_modules/@serialport/stream': '13.0.0'
  })) {
    mkdirSync(join(app, path), { recursive: true })
    writeFileSync(join(app, path, 'package.json'), JSON.stringify({ version }))
  }
  try {
    await asar.createPackage(app, join(dir, 'ok.asar'))
    assert.deepEqual(missingInAsar(join(dir, 'ok.asar'), dir), [])

    rmSync(join(app, 'node_modules/serialport'), { recursive: true })
    await asar.createPackage(app, join(dir, 'short.asar'))
    assert.equal(describe(missingInAsar(join(dir, 'short.asar'), dir)), 'serialport@13.0.0, @serialport/stream@13.0.0')
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('serialport is a runtime dependency of the app', () => {
  assert.ok(runtimePackages().some((p) => p.path === 'node_modules/serialport'))
})
