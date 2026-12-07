#!/usr/bin/env node

// electron-builder `afterPack` hook (configured in electron-builder.yml).
//
// On every platform: fails the build when the packed app.asar lacks a runtime
// dependency from package-lock.json. electron-builder packs node_modules as it
// finds it and only warns about a missing package, so a stale node_modules
// shipped a mac build without serialport (scripts/check-packaged-deps.mjs).
//
// On mac it also gives a `--dir` mac build (scripts/prod-iter.sh) its app-update.yml.
// electron-builder writes that file on mac only when a dmg or zip target is
// built; without it every electron-updater check dies with ENOENT before it
// reaches GitHub, so a locally installed build never sees a public release.
//
// Must stay an afterPack hook: a file added after signing breaks the
// bundle's seal.

import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, missingInAsar } from './check-packaged-deps.mjs'

/**
 * @param {import('app-builder-lib').AfterPackContext} context
 */
export default async function afterPack(context) {
  const resources = context.packager.getResourcesDir(context.appOutDir)
  const missing = missingInAsar(join(resources, 'app.asar'))
  if (missing.length) {
    throw new Error(
      `after-pack: app.asar lacks runtime dependencies from package-lock.json: ${describe(missing)}. ` +
        'Run npm install and build again.'
    )
  }
  console.log('[after-pack] app.asar has every runtime dependency')

  if (context.electronPlatformName !== 'darwin') return
  const file = join(resources, 'app-update.yml')
  if (existsSync(file)) return
  const publish = [context.packager.config.publish].flat()[0]
  if (publish?.provider !== 'github') {
    throw new Error('after-pack: expected a github publish config')
  }
  writeFileSync(
    file,
    `owner: ${publish.owner}\nrepo: ${publish.repo}\nprovider: github\n` +
      `updaterCacheDirName: ${context.packager.appInfo.updaterCacheDirName}\n`
  )
}
