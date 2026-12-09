# Build Runwa, reinstall it over the local prod install and relaunch it (Windows).
# macOS counterpart: scripts/prod-iter.sh.
#
#   scripts\prod-iter.ps1 [commit message]
#
# The order is deliberate. Commit first: the husky pre-commit hook bumps the patch version,
# which is how a new build tells itself apart from the old one. The build also carries the
# commit it was made from (scripts/build-commit.mjs), so a clean tree still rebuilds when the
# installed app shares the version but not the commit, e.g. after a rebase. Build while Runwa
# keeps running (the build only writes to out\ and release\). Stop it only for the few
# seconds the install takes. Push last, once the new build is running.
#
# No tests and no typecheck: this is the fast dogfooding loop, verification is its own pass.
#
# Get-Process Runwa matches only the installed app: an `npm run dev` instance runs as
# electron.exe and is never touched.
#
# -Unattended is how the "Runwa prod-iter" scheduled task runs this script (the task is
# created by scripts\install-prod-iter-task.ps1 and started by scripts\prod-iter-run.ps1, so a
# non-elevated session can ship an elevated Runwa). It asks nothing, writes everything to
# release\prod-iter.log, ends that log with one "RESULT: OK <version>" or
# "RESULT: FAIL <step>: <reason>" line and exits 0 or 1 to match. The commit message, if any,
# comes from release\prod-iter-message.txt, since a task takes no arguments.

param(
  [switch]$Unattended,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Message
)

$ErrorActionPreference = 'Stop'

$repo = Split-Path $PSScriptRoot -Parent
$unattendedLog = Join-Path $repo 'release\prod-iter.log'
$messageFile = Join-Path $repo 'release\prod-iter-message.txt'

# Unattended, outer half: run this same script again with every stream of it and of its
# children (npm, cargo, git, the installer) sent to the log. The redirect is cmd's, not
# PowerShell's: 5.1 turns redirected native stderr into errors, see step 2/7.
if ($Unattended -and -not $env:RUNWA_PROD_ITER_LOGGED) {
  $code = 1
  try {
    New-Item -ItemType Directory -Force -Path (Split-Path $unattendedLog -Parent) | Out-Null
    $env:RUNWA_PROD_ITER_LOGGED = '1'
    $shell = (Get-Process -Id $PID).Path
    $cmdArgs = '/d /s /c ""{0}" -NoProfile -ExecutionPolicy Bypass -File "{1}" -Unattended > "{2}" 2>&1"' -f
      $shell, $PSCommandPath, $unattendedLog
    $child = Start-Process -FilePath $env:ComSpec -ArgumentList $cmdArgs -WindowStyle Hidden -PassThru
    # Not Start-Process -Wait: that also waits for descendants, and the relaunched Runwa is one.
    $child.WaitForExit()
    $code = $child.ExitCode
    $hasResult = (Test-Path -LiteralPath $unattendedLog) -and
      (Select-String -LiteralPath $unattendedLog -Pattern '^RESULT: ' -Quiet)
    if (-not $hasResult) {
      if ($code -eq 0) { $code = 1 }
      Add-Content -LiteralPath $unattendedLog -Encoding UTF8 -Value "RESULT: FAIL launch: the script exited with code $code and no result"
    }
  } catch {
    $reason = ("$($_.Exception.Message)" -replace '\s+', ' ').Trim()
    try {
      Add-Content -LiteralPath $unattendedLog -Encoding UTF8 -Value "RESULT: FAIL launch: $reason"
    } catch {}
    $code = 1
  }
  exit $code
}

if ($Unattended) {
  # npm and cargo write UTF-8; make this process's own redirected output match.
  try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}
  # Nobody can answer a prompt in a hidden console: have git fail instead of waiting.
  $env:GIT_TERMINAL_PROMPT = '0'
  Write-Host "prod-iter unattended, $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $PSCommandPath"
}

$script:CurrentStep = 'preflight'
$exitCode = 0

function Step($Text) {
  $script:CurrentStep = $Text
  Write-Host "`n==> $Text" -ForegroundColor Cyan
}

# Native commands don't throw on a non-zero exit code, so check it explicitly.
function Invoke-Checked([scriptblock]$Command) {
  & $Command
  if ($LASTEXITCODE -ne 0) { throw "exit code ${LASTEXITCODE}: $Command" }
}

function Get-PkgVersion { (Get-Content package.json -Raw | ConvertFrom-Json).version }

# electron-builder stamps the exe as "1.2.3" or "1.2.3.0" depending on the field.
function Get-ExeVersion($Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return 'none' }
  (Get-Item -LiteralPath $Path).VersionInfo.ProductVersion -replace '^(\d+\.\d+\.\d+)\.0$', '$1'
}

# The commit prod-iter stamped into the app next to $Exe, or '' for none (see build-commit.mjs).
function Get-ExeCommit($Exe) {
  $archive = Join-Path (Split-Path $Exe -Parent) 'resources\app.asar'
  $commit = node scripts/build-commit.mjs $archive
  if ($LASTEXITCODE -ne 0) { throw "reading the build commit from $archive failed" }
  "$commit".Trim()
}

# Always this folder, passed to the installer as /D. Without /D, /S reuses the InstallLocation
# recorded under HKCU\Software\<nsis guid>, and an MSIX shell reads that from a private registry
# copy that can differ from the real one. With /D the installer still runs the old uninstaller
# on the registry's folder, so an install found elsewhere moves here.
$installDir = Join-Path $env:LOCALAPPDATA 'Programs\Runwa'

# Claude Desktop is an MSIX app: what its Bash starts sees a private copy of HKCU and writes new
# files under AppData into Packages\<package>\LocalCache. An install from there lands half in the
# private copy (Uninstall entry, InstallLocation) and half on disk. Its new files show up in
# LocalCache, which is how this tells. The PowerShell tool's pwsh and the scheduled task are not
# in the package.
function Assert-NotVirtualized {
  $name = "runwa-prod-iter-probe-$([guid]::NewGuid())"
  $probe = Join-Path $env:LOCALAPPDATA $name
  Set-Content -LiteralPath $probe -Value '' -NoNewline
  try {
    $leaked = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA "Packages\*\LocalCache\Local\$name") -ErrorAction SilentlyContinue
  } finally {
    Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
  }
  if ($leaked) {
    $package = $leaked[0].FullName.Substring((Join-Path $env:LOCALAPPDATA 'Packages\').Length).Split('\')[0]
    throw "this shell runs inside the MSIX package $package, which virtualizes HKCU and AppData, so the install would land in its private copy. Run prod-iter from a normal PowerShell (for Claude: the PowerShell tool, not Bash)."
  }
}

function Test-Elevated {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  ([Security.Principal.WindowsPrincipal]$identity).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
}

Push-Location $repo
try {
  Assert-NotVirtualized

  if ($Unattended -and -not $Message -and (Test-Path -LiteralPath $messageFile)) {
    $text = "$(Get-Content -LiteralPath $messageFile -Raw -Encoding UTF8)".Trim()
    Remove-Item -LiteralPath $messageFile -Force
    if ($text) { $Message = @($text) }
  }

  $exe = Join-Path $installDir 'Runwa.exe'
  $running = Get-Process Runwa -ErrorAction SilentlyContinue | Select-Object -First 1
  $log = Join-Path $env:APPDATA 'Runwa\logs\main.log'

  # "Run as administrator" makes Runwa elevated, and a non-elevated shell can't terminate an
  # elevated process. Find that out now rather than after a commit and a multi-minute build.
  $settingsPath = Join-Path $env:APPDATA 'Runwa\runwa-settings.json'
  $runAsAdmin = (Test-Path -LiteralPath $settingsPath) -and
    ((Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json).runAsAdmin -eq $true)
  if ($running -and $runAsAdmin -and -not (Test-Elevated)) {
    throw 'Runwa runs as administrator, so this shell cannot stop it. Rerun from an elevated PowerShell.'
  }

  # Same for a rustc older than native/Cargo.toml's rust-version: at step 2/7 it would fail
  # after a commit, and after the build has deleted the addon's generated bindings.
  # 2>&1 brings the reason into the RESULT line; 'Continue' as in step 2/7.
  $rustCheck = & { $ErrorActionPreference = 'Continue'; node scripts/check-rust-version.mjs 2>&1 }
  $rustCheck = ($rustCheck | ForEach-Object { "$_" }) -join ' '
  if ($LASTEXITCODE -ne 0) { throw $rustCheck }
  Write-Host $rustCheck

  # electron-builder packs node_modules as it finds it: a dependency package-lock.json has
  # and node_modules lacks (a pull that added one, no npm install since) ships missing, with
  # only a warning. Bring node_modules up to the lockfile first; scripts/after-pack.mjs
  # still fails the build if app.asar comes out short.
  $depsCheck = & { $ErrorActionPreference = 'Continue'; node scripts/check-packaged-deps.mjs 2>&1 }
  if ($LASTEXITCODE -ne 0) {
    Write-Host (($depsCheck | ForEach-Object { "$_" }) -join ' ')
    Write-Host 'Running npm install'
    & { $ErrorActionPreference = 'Continue'; npm install --no-audit --no-fund 2>&1 } | ForEach-Object { Write-Host "$_" }
    if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }
  }

  Step '1/7 Commit'
  $oldVersion = Get-PkgVersion
  $status = git status --porcelain
  if ($LASTEXITCODE -ne 0) { throw 'git status failed' }
  if (-not $status) {
    $installed = Get-ExeVersion $exe
    $installedCommit = Get-ExeCommit $exe
    $head = (git rev-parse HEAD).Trim()
    # A clean tree still has something to ship when the last commit never made it into the
    # install: either its version bump didn't, or the commit itself didn't (a rebase onto a
    # commit that made the same bump elsewhere leaves the version as it was).
    if ($installed -eq $oldVersion -and $installedCommit -eq $head) {
      Write-Host "Working tree is clean and $exe is already $oldVersion ($($head.Substring(0, 7)))."
      if ($Unattended) {
        Write-Host "RESULT: OK $oldVersion (already installed, nothing to ship)"
        return
      }
      if ([Console]::IsInputRedirected) { return }
      $answer = Read-Host "Rebuild and reinstall $oldVersion anyway? [y/N]"
      if ($answer -notmatch '^[yY]') { return }
    } elseif ($installed -eq $oldVersion) {
      $from = if ($installedCommit) { $installedCommit.Substring(0, 7) } else { 'an unrecorded commit' }
      Write-Host "Working tree is clean, $exe is $oldVersion but built from $from, shipping $($head.Substring(0, 7))."
    } else {
      Write-Host "Working tree is clean, shipping $oldVersion over the installed $installed."
    }
    $version = $oldVersion
  } else {
    Invoke-Checked { git add -A }
    if ($Message) {
      Invoke-Checked { git commit -m ($Message -join ' ') }
    } else {
      $files = (git diff --cached --name-status) -join "`n"
      Invoke-Checked { git commit -m 'Prod iter checkpoint' -m $files }
    }
    $version = Get-PkgVersion
    if ($version -eq $oldVersion) {
      throw "the pre-commit hook did not bump the version (still $version). Is husky installed? Run npm install."
    }
    Write-Host "$oldVersion -> $version"
  }
  $commit = (git rev-parse HEAD).Trim()

  Step "2/7 Build $version (Runwa keeps running)"
  # dist:win rebuilds the Rust addon from scratch, so there is no separate build:native step.
  # electron-builder logs "signing with signtool.exe" for every exe even with no certificate
  # configured, then skips the signing silently. Those lines sit in front of the ~10 s NSIS
  # pack and read as if signing were the slow part, so drop them and say what is running.
  $signing = $env:CSC_LINK -or $env:WIN_CSC_LINK
  Invoke-Checked {
    # Windows PowerShell 5.1 turns each line a native command writes to a redirected stderr
    # into an error record, and under 'Stop' the first one (cargo's "Removed N files") aborts
    # the build. Scoped to this block; a failed build still throws on its exit code.
    $ErrorActionPreference = 'Continue'
    # Quoted '--': PowerShell drops a bare one when npm resolves to the npm.ps1 shim.
    npm run dist:win '--' "-c.extraMetadata.gitCommit=$commit" 2>&1 | ForEach-Object {
      $line = "$_"
      if (-not $signing -and $line -match 'signing with signtool\.exe') { return }
      Write-Host $line
      if ($line -match 'building\s+target=nsis') {
        # [char] keeps this file ASCII: 5.1 reads a BOM-less script in the ANSI code page.
        Write-Host "  $([char]0x2022) compressing the app into the installer (~10 s); unsigned, no certificate configured"
      }
    }
  }

  Step '3/7 Check build output'
  # electron-builder.yml: artifactName ${productName}-${version}-setup.${ext}
  $installer = Join-Path $repo "release\Runwa-$version-setup.exe"
  if (-not (Test-Path -LiteralPath $installer)) { throw "$installer not found, did the build fail?" }
  # The installer packs release\win-unpacked, so its stamp is the installer's.
  $builtCommit = Get-ExeCommit (Join-Path $repo 'release\win-unpacked\Runwa.exe')
  if ($builtCommit -ne $commit) {
    throw "the build is stamped $(if ($builtCommit) { $builtCommit } else { 'with no commit' }), expected $commit"
  }
  Write-Host "$installer ($($commit.Substring(0, 7)))"

  Step '4/7 Stop Runwa'
  if (Get-Process Runwa -ErrorAction SilentlyContinue) {
    Write-Host "Stopping $exe"
    # The Chromium helpers are Runwa.exe too and die with the main process, so "process not
    # found" for some of them is expected. Killed helpers stay in the process list for ~100ms
    # after they have exited, and Wait-Process doesn't wait for exited ones, so poll until the
    # list is actually empty. Killing again each round also catches a helper the main process
    # respawned just before it died.
    $deadline = (Get-Date).AddSeconds(15)
    while (Get-Process Runwa -ErrorAction SilentlyContinue) {
      if ((Get-Date) -gt $deadline) {
        throw 'Runwa is still running after 15s. If it runs as administrator, rerun from an elevated PowerShell.'
      }
      Stop-Process -Name Runwa -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 100
    }
  } else {
    Write-Host 'Runwa is not running'
  }

  Step '5/7 Install silently'
  # NSIS is oneClick: false, per-user; /S installs unattended and doesn't launch the app. /D must
  # be the last argument and unquoted, even with spaces in the path.
  $setup = Start-Process -FilePath $installer -ArgumentList "/S /D=$installDir" -Wait -PassThru
  if ($setup.ExitCode -ne 0) { throw "installer exited with code $($setup.ExitCode)" }

  Step '6/7 Relaunch'
  if (-not (Test-Path -LiteralPath $exe)) { throw "$exe not found after install" }
  $installed = Get-ExeVersion $exe
  if ($installed -ne $version) { throw "the installed app reports $installed, expected $version" }
  if ((Get-ExeCommit $exe) -ne $commit) { throw "the installed app is not stamped with $commit" }
  # Inherits this shell's token: elevated here means elevated Runwa, and a non-elevated shell
  # gets the usual UAC prompt when "Run as administrator" is on.
  Start-Process -FilePath $exe

  Step '7/7 Push'
  # Last on purpose: the new build is already running, so a failed push (offline, remote moved
  # on) costs nothing but a retry. -u origin HEAD also covers a branch with no upstream yet.
  git push -u origin HEAD
  if ($LASTEXITCODE -ne 0) { throw "$version is installed, but the push failed" }

  Write-Host "`nShipped $version to $exe (log: $log)" -ForegroundColor Green
  if ($Unattended) { Write-Host "RESULT: OK $version" }
}
catch {
  # Interactive runs fail exactly as before; unattended ones end the log with the verdict.
  if (-not $Unattended) { throw }
  $reason = ("$($_.Exception.Message)" -replace '\s+', ' ').Trim()
  Write-Host "`nFAILED at $($script:CurrentStep)"
  Write-Host ($_ | Out-String)
  Write-Host "RESULT: FAIL $($script:CurrentStep): $reason"
  $exitCode = 1
}
finally {
  Pop-Location
}

if ($Unattended) { exit $exitCode }
