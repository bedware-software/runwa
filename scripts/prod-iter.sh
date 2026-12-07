#!/bin/zsh
# Build Runwa, reinstall it over the local prod install and relaunch it (macOS).
# Windows counterpart: scripts/prod-iter.ps1.
#
#   scripts/prod-iter.sh [commit message]
#
# The order is deliberate. Commit first: the husky pre-commit hook bumps the patch version,
# which is how a new build tells itself apart from the old one. The build also carries the
# commit it was made from (scripts/build-commit.mjs), so a clean tree still rebuilds when the
# installed app shares the version but not the commit, e.g. after a rebase. Build while Runwa
# keeps running (the build only writes to out/ and release/). Stop it only for the few
# seconds the install takes. Push last, once the new build is running.
#
# No tests and no typecheck: this is the fast dogfooding loop, verification is its own pass.

set -euo pipefail

cd "${0:A:h:h}"

step() { print "\n\e[1m==> $*\e[0m" }
die()  { print -u2 "\e[31mprod-iter: $*\e[0m"; exit 1 }
pkg_version() { node -p "require('./package.json').version" }
bundle_version() { /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$1/Contents/Info.plist" }
bundle_commit() { node scripts/build-commit.mjs "$1/Contents/Resources/app.asar" }
runwa_running() { pgrep -x Runwa >/dev/null }

# pgrep -x Runwa matches only the app's main process: helpers are "Runwa Helper ...",
# and an `npm run dev` instance runs as "Electron".

app=/Applications/Runwa.app
log=~/Library/Logs/Runwa/main.log

case $(uname -m) in
  arm64)  arch=arm64; built=release/mac-arm64/Runwa.app ;;
  x86_64) arch=x64;   built=release/mac/Runwa.app ;;
  *)      die "unsupported architecture $(uname -m)" ;;
esac

# A rustc older than native/Cargo.toml's rust-version would fail step 2/8 only after a commit,
# and after the build has deleted the addon's generated bindings. Refuse it now.
node scripts/check-rust-version.mjs || die "the Rust toolchain cannot build native/, see above"

# electron-builder packs node_modules as it finds it: a dependency package-lock.json has and
# node_modules lacks (a pull that added one, no npm install since) ships missing, with only a
# warning. That is how 0.1.209 reached /Applications without serialport (2026-12-05). Bring
# node_modules up to the lockfile first; scripts/after-pack.mjs still fails the build if
# app.asar comes out short.
if ! node scripts/check-packaged-deps.mjs; then
  print "Running npm install"
  npm install --no-audit --no-fund || die "npm install failed"
fi

step "1/8 Commit"
old_version=$(pkg_version)
if [[ -z $(git status --porcelain) ]]; then
  installed=$([[ -d $app ]] && bundle_version $app || print none)
  installed_commit=$(bundle_commit $app)
  head=$(git rev-parse HEAD)
  # A clean tree still has something to ship when the last commit never made it into
  # /Applications: either its version bump didn't, or the commit itself didn't (a rebase onto
  # a commit that made the same bump elsewhere leaves the version as it was).
  if [[ $installed == $old_version && $installed_commit == $head ]]; then
    print "Working tree is clean and $app is already $old_version (${head[1,7]})."
    [[ -t 0 ]] && read -q "?Rebuild and reinstall $old_version anyway? [y/N] " || { print; exit 0 }
    print
  elif [[ $installed == $old_version ]]; then
    print "Working tree is clean, $app is $old_version but built from" \
      "${${installed_commit[1,7]}:-an unrecorded commit}, shipping ${head[1,7]}."
  else
    print "Working tree is clean, shipping $old_version over the installed $installed."
  fi
  version=$old_version
else
  git add -A
  if (( $# )); then
    git commit -m "$*"
  else
    git commit -m "Prod iter checkpoint" -m "$(git diff --cached --name-status)"
  fi
  version=$(pkg_version)
  [[ $version != $old_version ]] ||
    die "the pre-commit hook did not bump the version (still $version). Is husky installed? Run npm install."
  print "$old_version -> $version"
fi
commit=$(git rev-parse HEAD)

step "2/8 Build $version for $arch (Runwa keeps running)"
# Only this Mac's .app: without --<arch> --dir electron-builder also packs a dmg and a zip for
# both architectures. The Rust addon is built universal either way, and dist:mac rebuilds it
# from scratch, so there is no separate build:native step.
npm run dist:mac -- --$arch --dir -c.extraMetadata.gitCommit=$commit

step "3/8 Check build output"
[[ -d $built ]] || die "$built not found, did the build fail?"
built_version=$(bundle_version $built)
[[ $built_version == $version ]] || die "$built is $built_version, expected $version"
built_commit=$(bundle_commit $built)
[[ $built_commit == $commit ]] || die "$built is stamped ${built_commit:-with no commit}, expected $commit"
# The Accessibility / Input Monitoring grants survive the swap only because
# scripts/mac-after-sign.mjs pins the designated requirement to the bundle id. A
# cdhash-bound one would quietly cost every grant, so refuse it while the old app still runs.
codesign -d -r- $built 2>/dev/null | grep -q '^designated => identifier "dev.dmitr.runwa"' ||
  die "$built lacks the identifier-based designated requirement, did scripts/mac-after-sign.mjs run?"
print "$built is $built_version (${commit[1,7]})"

step "4/8 Stop Runwa"
if runwa_running; then
  # SIGTERM is a graceful app.quit() (see the signal handlers in src/main/index.ts), and
  # Runwa force-kills itself if that takes over 2s. The -9 is for a truly wedged process.
  pkill -x Runwa
  for i in {1..50}; do runwa_running || break; sleep 0.1; done
  if runwa_running; then
    print "Still running after 5s, force-killing"
    pkill -9 -x Runwa
    sleep 0.5
    ! runwa_running || die "Runwa survived pkill -9"
  fi
else
  print "Runwa is not running"
fi

step "5/8 Install to $app"
# Replace the whole bundle: files the new version dropped would otherwise linger inside it and
# break the code-signature seal. ditto keeps the framework symlinks and xattrs intact. The old
# bundle is parked, not deleted, until the copy lands, so a failed copy can't leave the
# machine without a Runwa.
parked=$(mktemp -d)/Runwa.app
[[ -d $app ]] && mv $app $parked
if ! ditto $built $app; then
  rm -rf $app
  [[ -d $parked ]] && mv $parked $app && open $app
  die "ditto failed, the previous Runwa is back in place"
fi
rm -rf ${parked:h}

step "6/8 Relaunch"
installed=$(bundle_version $app)
[[ $installed == $version ]] || die "the installed app reports $installed, expected $version"
[[ $(bundle_commit $app) == $commit ]] || die "the installed app is not stamped with $commit"
open $app
for i in {1..50}; do runwa_running && break; sleep 0.1; done
runwa_running || die "Runwa did not start, check $log"

step "7/8 Check the keys reach Runwa"
# A build that starts but hears no keys looks fine from here and dead to the owner
# (2026-12-04). Read-only: the log for the grant and the hook, the window server for the tap
# and for secure input. Nothing is pressed. Before the push, so a dead build does not ship.
pid=$(pgrep -x Runwa)
for i in {1..100}; do
  grep -q "pid=$pid,.*" $log && grep -A40 "pid=$pid," $log | grep -q '\[keyboard-remap\] started' && break
  sleep 0.1
done
started=$(grep -A40 "pid=$pid," $log)
print -r -- $started | grep -q 'accessibility=true' ||
  die "Runwa $version runs without Accessibility. System Settings > Privacy & Security > Accessibility: remove Runwa, add /Applications/Runwa.app again, then rerun"
print -r -- $started | grep -q '\[keyboard-remap\] started' ||
  die "the keyboard-remap hook did not start in 10s, check $log"
keys_rc=0
swift scripts/mac-keys-check.swift $pid || keys_rc=$?
case $keys_rc in
  0) ;;
  2) die "$version is installed, but macOS secure input is on, so no keys reach Runwa. Lock and unlock the screen (Ctrl+Cmd+Q), check with: swift scripts/mac-keys-check.swift \$(pgrep -x Runwa), then push" ;;
  *) die "$version is installed, but Runwa has no working keyboard tap (see above). Not pushing" ;;
esac

step "8/8 Push"
# Last on purpose: the new build is already running, so a failed push (offline, remote moved
# on) costs nothing but a retry. -u origin HEAD also covers a branch with no upstream yet.
git push -u origin HEAD || die "$version is installed, but the push failed"

print "\n\e[32mShipped $version to $app\e[0m (log: $log)"
