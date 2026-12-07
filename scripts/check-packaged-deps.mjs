#!/usr/bin/env node

// Checks that the app's runtime dependencies are really there: in node_modules before a
// build, and in the packed app.asar after it.
//
// electron-builder packs node_modules as it finds it. A dependency that package-lock.json
// lists but node_modules lacks (package.json moved on, `npm install` not run yet) costs only
// a "cannot find path for dependency" line and exit code 0, and the app ships without it.
// On 2026-12-05 the mac build went out without serialport that way, and the Free3 Remote
// module died on import. The runtime set is package-lock.json's packages that are neither
// dev nor dev-optional; an optional one may be missing (a binary for another platform).
//
//   node scripts/check-packaged-deps.mjs                 node_modules against the lockfile
//   node scripts/check-packaged-deps.mjs --asar <file>   a packed app.asar against the lockfile
//
// electron-builder.yml's afterPack hook (scripts/after-pack.mjs) runs the asar check on every
// build; scripts/prod-iter.sh and prod-iter.ps1 run the node_modules one and `npm install`
// when it fails.

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** Runtime packages from package-lock.json: [{ path: 'node_modules/x', version }]. */
export function runtimePackages(dir = root) {
  const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'))
  return Object.entries(lock.packages)
    .filter(([path, p]) => path.startsWith('node_modules/') && !p.dev && !p.devOptional && !p.optional && !p.link)
    .map(([path, p]) => ({ path, version: p.version }))
}

/** Runtime packages that node_modules lacks or holds at another version. */
export function missingInNodeModules(dir = root) {
  return runtimePackages(dir).filter(({ path, version }) => {
    const file = join(dir, path, 'package.json')
    return !existsSync(file) || JSON.parse(readFileSync(file, 'utf8')).version !== version
  })
}

/**
 * Runtime packages that a packed app.asar lacks. electron-builder lays nested packages out
 * its own way (it hoists and nests differently from npm), so a package counts as present
 * when its name and version are anywhere in the asar's node_modules.
 */
export function missingInAsar(asarFile, dir = root) {
  const asar = createRequire(import.meta.url)('@electron/asar')
  const packed = new Set()
  for (const file of asar.listPackage(asarFile, {})) {
    const path = file.replaceAll('\\', '/')
    const m = path.match(/\/node_modules\/((?:@[^/]+\/)?[^/@][^/]*)\/package\.json$/)
    if (!m) continue
    const json = JSON.parse(asar.extractFile(asarFile, file.slice(1)).toString('utf8'))
    packed.add(`${m[1]}@${json.version}`)
  }
  return runtimePackages(dir).filter((p) => !packed.has(`${nameOf(p.path)}@${p.version}`))
}

/** 'node_modules/a/node_modules/@s/b' -> '@s/b' */
function nameOf(path) {
  return path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)
}

export function describe(missing) {
  return missing.map(({ path, version }) => `${nameOf(path)}@${version}`).join(', ')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--asar')
  const missing = i > 0 ? missingInAsar(resolve(process.argv[i + 1])) : missingInNodeModules()
  const where = i > 0 ? process.argv[i + 1] : 'node_modules'
  if (missing.length) {
    console.error(`${where} lacks runtime dependencies from package-lock.json: ${describe(missing)}`)
    process.exit(1)
  }
  console.log(`${where} has all ${runtimePackages().length} runtime dependencies`)
}
