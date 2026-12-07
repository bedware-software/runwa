# Show a notification in a running Runwa (Windows).
#
#   runwa-notify --text "Finished" [--title "Build"] [--duration 4000]
#                [--tone neutral|error|success] [--source build]
#                [--to runwa|system|both]
#                [--open URL] [--button TEXT[=URL]]...
#
# --text is required. --duration is in milliseconds. A later notification with
# the same --source replaces the earlier one. --to picks the Runwa strip, the
# system notification centre or both for this call; without it the setting in
# the Notifications module decides.
#
# --open: a click on the notification opens URL (https, http, mailto or
# claude://). --button, up to 3 times, adds a button: "TEXT" opens the --open
# URL, "TEXT=URL" opens its own URL, "TEXT=" only closes the notification.
# In the system notification centre the toast's clicks are opened by Windows
# itself, not by Runwa.
#
# It only writes a small JSON file into %APPDATA%\Runwa\notify-inbox, which
# Runwa watches (the Notifications module must be on). Nothing is launched, so
# it works from a normal shell while Runwa itself runs as administrator.
# Arguments are parsed by hand to accept the same --name value form as the
# macOS script.

$ErrorActionPreference = 'Stop'

$known = @('title', 'text', 'duration', 'tone', 'source', 'to', 'open', 'button')
$values = @{}
$buttons = New-Object System.Collections.Generic.List[string]
for ($i = 0; $i -lt $args.Count; $i++) {
  $arg = [string]$args[$i]
  if ($arg -eq '--help' -or $arg -eq '-h') {
    Write-Host 'usage: runwa-notify --text "..." [--title "..."] [--duration ms] [--tone neutral|error|success] [--source name] [--to runwa|system|both] [--open URL] [--button TEXT[=URL]]...'
    Write-Host ''
    Write-Host '  --open URL           a click on the notification opens URL (https, http, mailto, claude)'
    Write-Host '  --button TEXT        a button that opens the --open URL (up to 3)'
    Write-Host '  --button TEXT=URL    a button that opens its own URL'
    Write-Host '  --button TEXT=       a button that only closes the notification'
    exit 0
  }
  $name = $arg -replace '^--?', ''
  if ($arg -notmatch '^--?[a-z]+$' -or $known -notcontains $name) {
    Write-Host "runwa-notify: unknown option $arg"
    exit 2
  }
  if ($i + 1 -ge $args.Count) {
    Write-Host "runwa-notify: $arg needs a value"
    exit 2
  }
  $i++
  if ($name -eq 'button') { $buttons.Add([string]$args[$i]) }
  else { $values[$name] = [string]$args[$i] }
}

if (-not $values.ContainsKey('text') -or -not $values['text'].Trim()) {
  Write-Host 'runwa-notify: --text is required'
  exit 2
}

$request = [ordered]@{ text = $values['text'] }
if ($values.ContainsKey('title')) { $request['title'] = $values['title'] }
if ($values.ContainsKey('tone')) { $request['tone'] = $values['tone'] }
if ($values.ContainsKey('source')) { $request['source'] = $values['source'] }
if ($values.ContainsKey('to')) {
  if (@('runwa', 'system', 'both') -cnotcontains $values['to']) {
    Write-Host 'runwa-notify: --to is runwa, system or both'
    exit 2
  }
  $request['to'] = $values['to']
}
if ($values.ContainsKey('duration')) {
  $duration = 0
  if (-not [int]::TryParse($values['duration'], [ref]$duration) -or $duration -le 0) {
    Write-Host 'runwa-notify: --duration is a number of milliseconds'
    exit 2
  }
  $request['duration'] = $duration
}

if ($values.ContainsKey('open')) { $request['open'] = $values['open'] }
if ($buttons.Count -gt 0) { $request['buttons'] = @($buttons.ToArray()) }

$inbox = Join-Path $env:APPDATA 'Runwa\notify-inbox'
if (-not (Test-Path -LiteralPath $inbox)) {
  Write-Host "runwa-notify: $inbox does not exist. Is Runwa running with the Notifications module on?"
  exit 1
}

# Written under a temporary name and renamed, so Runwa never reads half a file.
$name = '{0:yyyyMMddHHmmssfff}-{1}' -f (Get-Date), [guid]::NewGuid().ToString('N')
$temp = Join-Path $inbox "$name.tmp"
$json = $request | ConvertTo-Json -Compress
[IO.File]::WriteAllText($temp, $json, (New-Object System.Text.UTF8Encoding $false))
Rename-Item -LiteralPath $temp -NewName "$name.json"
