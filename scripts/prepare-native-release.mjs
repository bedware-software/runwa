#!/usr/bin/env node

/**
 * Build and validate the native addon immediately before electron-builder
 * packages it. Generated bindings are gitignored, so release scripts must not
 * assume that a checkout already contains a usable or current binary.
 *
 * macOS packages both x64 and arm64 applications. Build both Rust targets and
 * merge them into one universal N-API binary so either package can load the
 * exact same resource.
 */

import { spawnSync } from 'node:child_process'
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkRustVersion } from './check-rust-version.mjs'
import { removeGeneratedBindings } from './clean-native-bindings.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const projectDir = join(scriptDir, '..')
const nativeDir = join(projectDir, 'native')
// @napi-rs/cli 3 is an ES module whose bin is `dist/cli.js`.
const napiCli = join(projectDir, 'node_modules', '@napi-rs', 'cli', 'dist', 'cli.js')

const platformAliases = new Map([
  ['windows', 'win32'],
  ['win', 'win32'],
  ['win32', 'win32'],
  ['mac', 'darwin'],
  ['macos', 'darwin'],
  ['darwin', 'darwin'],
  ['linux', 'linux']
])

const requestedPlatform = platformAliases.get(
  (process.argv[2] ?? process.platform).toLowerCase()
)

if (!requestedPlatform) {
  throw new Error(
    `Unknown release platform ${JSON.stringify(process.argv[2])}; expected win32, darwin, or linux.`
  )
}
if (requestedPlatform !== process.platform) {
  throw new Error(
    `Cannot build ${requestedPlatform} native code on ${process.platform}. ` +
      'Run the matching dist script on that operating system.'
  )
}
if (!existsSync(napiCli)) {
  throw new Error(
    `Missing ${napiCli}. Run \`npm ci\` or \`npm install\` before packaging.`
  )
}

function run(command, args, cwd = projectDir, env = process.env) {
  console.log(`[native-release] ${command} ${args.join(' ')}`)
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: 'inherit'
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(
      `${command} exited with status ${result.status ?? 'unknown'}`
    )
  }
}

function runNapi(args, env = process.env) {
  run(process.execPath, [napiCli, ...args], nativeDir, env)
}

function rustupWhich(tool) {
  console.log(`[native-release] rustup which ${tool}`)
  const result = spawnSync('rustup', ['which', tool], {
    cwd: projectDir,
    env: process.env,
    encoding: 'utf8'
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    process.stdout.write(result.stdout)
    process.stderr.write(result.stderr)
    throw new Error(
      `rustup which ${tool} exited with status ${result.status ?? 'unknown'}`
    )
  }

  const toolPath = result.stdout.trim()
  assertFile(toolPath)
  return toolPath
}

function assertFile(filePath, hint) {
  if (!existsSync(filePath) || statSync(filePath).size === 0) {
    throw new Error(
      `Expected native build output is missing or empty: ${filePath}` +
        (hint ? `\n${hint}` : '')
    )
  }
}

/**
 * Every build below may hit cargo's cache (`Finished in 0.05s`) and still
 * emit a loader generated from the source being shipped: @napi-rs/cli 3
 * keeps the `#[napi]` type definitions in `native/target/napi-rs/`, keyed on
 * the crate's build inputs, and when that folder is missing it forces the
 * crate to recompile (`NAPI_FORCE_BUILD_<CRATE>`, which napi-build watches)
 * so the proc-macro writes them again. CLI 2 kept them in a file in the OS
 * temp directory and skipped the loader without a word once that was purged,
 * which is why this script used to `cargo clean --package` before each build.
 */

function buildCurrentPlatform() {
  if (process.platform === 'win32' && process.arch !== 'x64') {
    throw new Error(
      `electron-builder.yml currently ships Windows x64 only; this host is ${process.arch}.`
    )
  }
  runNapi(['build', '--platform', '--release'])
}

function buildUniversalMacAddon() {
  const x64Target = 'x86_64-apple-darwin'
  const arm64Target = 'aarch64-apple-darwin'
  const x64Binary = join(nativeDir, 'runwa-native.darwin-x64.node')
  const arm64Binary = join(nativeDir, 'runwa-native.darwin-arm64.node')
  const universalBinary = join(
    nativeDir,
    'runwa-native.darwin-universal.node'
  )

  run('rustup', ['target', 'add', x64Target, arm64Target])
  const cargoPath = rustupWhich('cargo')
  const rustcPath = rustupWhich('rustc')
  const rustupToolchainEnv = {
    ...process.env,
    PATH: [dirname(cargoPath), process.env.PATH].filter(Boolean).join(delimiter),
    CARGO: cargoPath,
    RUSTC: rustcPath,
    // rustc strips on Apple targets with the rust-objcopy it bundles, and the
    // one in rustc 1.100.1 is linked against @rpath/libLLVM.dylib with an
    // rpath that misses the toolchain's lib/ (1.96 shipped it static). It
    // aborts, rustc only warns, once per crate and build script, and the
    // addon ships unstripped (3.0 MB instead of 2.2). So rustc strips nothing
    // here: the universal binary goes through Xcode's strip below, which
    // works whatever rustup installed. Windows keeps Cargo.toml's
    // strip = "symbols".
    CARGO_PROFILE_RELEASE_STRIP: 'false',
    CARGO_PROFILE_RELEASE_BUILD_OVERRIDE_STRIP: 'false'
  }

  runNapi(
    ['build', '--platform', '--release', '--target', x64Target],
    rustupToolchainEnv
  )
  runNapi(
    ['build', '--platform', '--release', '--target', arm64Target],
    rustupToolchainEnv
  )
  assertFile(x64Binary)
  assertFile(arm64Binary)

  // `napi universalize` (CLI 2's `napi universal`) runs `lipo -create` on
  // the two thin binaries and fails when lipo does.
  runNapi(['universalize', '--output-dir', '.'])
  assertFile(universalBinary)
  // Cargo.toml's strip = "symbols", done by Xcode's strip (see the env above):
  // -x drops the local symbols and keeps the global ones, the napi_register
  // entry point among them. validateGeneratedPackage() loads the result.
  run('strip', ['-x', universalBinary], nativeDir)
  // Check both slices anyway before electron-builder runs: this is the one
  // binary both macOS packages load. One arch per call: newer lipo reads any
  // extra argument after the first arch as a second input file and refuses
  // the whole check.
  for (const arch of ['x86_64', 'arm64']) {
    run('lipo', [universalBinary, '-verify_arch', arch], nativeDir)
  }

  // The universal binary is the release artifact. Removing thin binaries
  // makes it impossible for a package to accidentally select a host-only
  // fallback if the generated loader changes ordering later.
  rmSync(x64Binary)
  rmSync(arm64Binary)
}

function validateGeneratedPackage() {
  const wrapperPath = join(nativeDir, 'index.js')
  const typesPath = join(nativeDir, 'index.d.ts')
  // napi regenerates these on every build (see the note above
  // buildCurrentPlatform). Reaching here means codegen itself failed.
  const loaderHint =
    'napi emitted no JS loader. Check that napi-derive is version 3 with its ' +
    '`type-def` feature (CLI 3 cannot read the type definitions napi-derive 2 ' +
    'writes) and that the `#[napi]` macros still expand.'
  assertFile(wrapperPath, loaderHint)
  assertFile(typesPath, loaderHint)

  const binaries = readdirSync(nativeDir).filter((name) =>
    /^runwa-native\..+\.node$/.test(name)
  )
  if (binaries.length !== 1) {
    throw new Error(
      `Expected exactly one packaged native binary, found: ${JSON.stringify(binaries)}`
    )
  }

  if (
    process.platform === 'darwin' &&
    binaries[0] !== 'runwa-native.darwin-universal.node'
  ) {
    throw new Error(
      `macOS release is not using a universal addon: ${binaries[0]}`
    )
  }

  // Loading the generated package catches stale loader code, an incompatible
  // host slice, and missing exports before electron-builder creates artifacts.
  const require = createRequire(import.meta.url)
  const binding = require(nativeDir)
  const requiredExports = [
    'listWindows',
    'focusWindow',
    'startKeyboardRemap',
    'getSystemTheme',
    'setSystemTheme',
    'setDesktopBackgroundColor',
    'setDesktopBackgroundPicture',
    // The launcher degrades silently without these — apps would go back to
    // inheriting runwa's elevated token, which is exactly the bug the
    // de-elevated launch path exists to prevent. Fail the build instead.
    'isProcessElevated',
    'launchAsShellUser'
  ]
  const missingExports = requiredExports.filter(
    (name) => typeof binding[name] !== 'function'
  )
  if (missingExports.length > 0) {
    throw new Error(
      `Native addon is missing release exports: ${missingExports.join(', ')}`
    )
  }

  // Guard against a generated wrapper that happened to resolve a separately
  // installed optional package instead of the binary being packaged.
  const wrapper = readFileSync(wrapperPath, 'utf8')
  if (!wrapper.includes(`require('./${binaries[0]}')`)) {
    throw new Error(
      `Generated native loader does not reference packaged binary ${binaries[0]}.`
    )
  }

  console.log(
    `[native-release] validated ${binaries[0]} and ${requiredExports.length} required exports`
  )
}

// Before anything is deleted: an old rustc would otherwise fail the build
// below only after the checkout's bindings are gone. The reason alone, not a
// stack trace: it is the user's toolchain, not this script, that is wrong.
try {
  checkRustVersion(nativeDir, 'native-release')
} catch (error) {
  console.error(`[native-release] ${error.message}`)
  process.exit(1)
}
removeGeneratedBindings(nativeDir, 'native-release')
if (process.platform === 'darwin') {
  buildUniversalMacAddon()
} else {
  buildCurrentPlatform()
}
validateGeneratedPackage()
