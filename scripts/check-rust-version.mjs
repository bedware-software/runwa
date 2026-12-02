#!/usr/bin/env node

/**
 * Refuse to build the native addon with a rustc older than the crate's
 * `rust-version` (native/Cargo.toml, the one place the Rust version is set).
 *
 * cargo makes the same check, but only once the build has started, and both
 * `npm run build:native` and `prepare-native-release.mjs` delete the
 * generated bindings first (clean-native-bindings.mjs). An old toolchain
 * then costs the checkout its working addon as well as the build. That
 * happened on 2026-12-02 with rustc 1.87 against the napi 3 crates, so every
 * build path runs this before anything destructive, and prod-iter runs it
 * before it commits.
 *
 * rustc is resolved the way cargo resolves it: $RUSTC if set, else `rustc`
 * from PATH, run in native/ so rustup applies any directory override there.
 *
 * Both an importable function and a CLI entry point
 * (`node scripts/check-rust-version.mjs`), which exits 1 with the reason on
 * stderr.
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const defaultNativeDir = join(scriptDir, '..', 'native')

/** "1.88" or "1.88.0" -> [1, 88, 0]; null when it is not a version. */
function parseVersion(text) {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(text)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null
}

function isOlder(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i]
  }
  return false
}

/** `rust-version` from the [package] table of native/Cargo.toml. */
export function requiredRustVersion(nativeDir = defaultNativeDir) {
  const manifest = readFileSync(join(nativeDir, 'Cargo.toml'), 'utf8')
  const match = /^rust-version\s*=\s*"([^"]+)"/m.exec(manifest)
  if (!match) {
    throw new Error(`native/Cargo.toml has no rust-version in [package].`)
  }
  return match[1]
}

/**
 * Throw unless rustc is at least the crate's rust-version. Returns the
 * version found. `label` prefixes the success line, as in the other build
 * scripts.
 */
export function checkRustVersion(nativeDir = defaultNativeDir, label = 'rust-check') {
  const required = requiredRustVersion(nativeDir)
  const rustc = process.env.RUSTC || 'rustc'
  const result = spawnSync(rustc, ['--version'], { cwd: nativeDir, encoding: 'utf8' })
  if (result.error || result.status !== 0) {
    const reason = result.error?.message ?? (result.stderr || '').trim()
    throw new Error(
      `Building native/ needs Rust ${required} or newer, and \`${rustc} --version\` failed` +
        (reason ? ` (${reason})` : '') +
        '. Install Rust from https://rustup.rs.'
    )
  }

  const output = result.stdout.trim()
  const found = /^rustc\s+(\S+)/.exec(output)?.[1]
  const foundVersion = found && parseVersion(found)
  if (!foundVersion) {
    throw new Error(`Cannot read a rustc version from \`${rustc} --version\`: ${output}`)
  }
  if (isOlder(foundVersion, parseVersion(required))) {
    throw new Error(
      `Building native/ needs rustc ${required} or newer (rust-version in native/Cargo.toml), ` +
        `this machine has ${found}. Update it with \`rustup update stable\`. ` +
        'Nothing was deleted or built.'
    )
  }

  console.log(`[${label}] rustc ${found} (native/ needs ${required} or newer)`)
  return found
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    checkRustVersion()
  } catch (error) {
    console.error(`[rust-check] ${error.message}`)
    process.exit(1)
  }
}
