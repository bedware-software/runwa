# Runwa

A keyboard launcher for switching windows, finding apps and running commands on Windows and macOS. Inspired by [PowerToys Command Palette](https://learn.microsoft.com/en-us/windows/powertoys/command-palette/overview), Runwa gives each module its own global hotkey, settings page and on/off switch.

## Highlights

- Press a dedicated shortcut to open the tool you need, wherever you are on the desktop.
- Type an alias to launch an app or run a command as soon as the name matches.
- Keep shortcuts consistent across Windows and macOS, with separate overrides for each platform.

## Feature tour

### Window Switcher

Jump to a window by title or app name. Press the shortcut twice to return to the previous window, even when both belong to the same app.

![Window Switcher showing recent windows and their number keys](docs/screenshots/palette-window-switcher.png)

### App Search

Type part of an app name or its initials and press Enter to launch it. Give an app a short alias to open it directly.

![App Search listing installed Mac apps that match the letter r](docs/screenshots/palette-app-search.png)

### Keyboard Remap

Tap Caps Lock for Escape or hold it for Control. The same rules file can turn Space into a layer for arrows, window actions and module shortcuts.

![Keyboard Remap settings with tap and hold rules for Caps Lock and Space](docs/screenshots/settings-keyboard-remap.png)

### Command Palette

Look up built-in commands and your own actions in one list. Maximize the active window, change the theme or jump straight to a module’s settings.

![Command Palette with system commands and actions](docs/screenshots/palette-command-palette.png)

### User Commands

Bind a shell action or a sequence of keystrokes to a name. Limit a command to one app so the palette offers it when that app has focus.

![User Commands settings with named shell and keystroke actions and their app scopes](docs/screenshots/settings-user-commands.png)

### Flashcards

Keep multiple-choice decks in Markdown. Open a deck in the palette to review due cards with spaced repetition, or practise the entire deck.

![Flashcards settings for Markdown decks and review preferences](docs/screenshots/settings-flashcards.png)

## Command palette

The palette is one small window that opens on a single module at a time: App Search, Window Switcher, Command Palette, User Commands, Flashcards or Route Check. There is no combined "search everything" screen and no shared "open palette" hotkey; every module has its own.

- **Direct-launch hotkeys.** Each module with a palette view has a global hotkey, rebindable or clearable in Settings. Defaults: `Ctrl+Alt+Super+A` App Search, `Ctrl+Alt+Super+W` Window Switcher, `Ctrl+Alt+Super+P` Command Palette, `Ctrl+Alt+Super+U` User Commands, `Ctrl+Alt+Super+F` Flashcards. Route Check has none by default and opens from Command Palette. A hotkey must include a regular key; modifier-only chords are not accepted.
- **Second press.** Pressing the hotkey again closes the palette. In Window Switcher it switches to the previous window instead.
- **Opening from Keyboard Remap.** An `open_module` rule opens a module exactly as its hotkey would. The module's settings page shows which remap chords open it.
- **Search.** App Search, Window Switcher and User Commands rank matches by where the typed characters land (word starts first, so acronyms work). App Search and Window Switcher fall back to a typo-tolerant search when nothing matches. Command Palette and Flashcards match by substring.
- **Keys.** `Up` / `Down` move, `Enter` runs, `Esc` closes. The first nine results are numbered: a digit runs that result and `Alt`+digit types the digit (a setting swaps the two).
- **Input language.** By default the palette switches the system input language to English when it opens (the layout must already be installed).
- **Window.** The palette can be dragged and resized; its position and size are remembered.

### Aliases

An alias is a short string attached to one result. Typing it exactly runs that result without pressing Enter.

- Available on App Search, Command Palette and User Commands rows.
- Set with `Ctrl+K` → *Set alias…* (or *Change alias…*). Saving an empty alias removes it.
- Shown as a chip on the row. Aliases are stored lowercase.
- App Search has a setting for what an exact alias match does: run the app, or only move it to the top.
- `,` is the default alias for *Open settings*.

### Action menu

`Ctrl+K` (or a right-click) opens a menu of actions for the highlighted row. The entries depend on the row.

- *Set alias…* — rows that support aliases.
- *Show in file explorer* — rows backed by a file: apps, windows, flashcard decks.
- *Always run as administrator* / *Stop running as administrator* — App Search rows with a file path, Windows only.
- *Ignore this window* and *Ignore all <process> windows* — Window Switcher rows.
- *Disable remapping in fullscreen* / *Re-enable remapping in fullscreen* — Window Switcher rows, Windows only.
- *Reset deck data…* — Flashcards deck rows, after a confirmation.

## Modules

Modules are switched on and off in Settings. On a fresh install App Search, Window Switcher, Command Palette, User Commands, Flashcards, Route Check, Keyboard Remap, Auto Dark Mode and Notifications are on; Hotstrings, Free3 Remote and Cloud Sync are off.

### App Search

Launches installed applications. The app list and its icons are built in the background at startup.

- Sources: Start Menu shortcuts on Windows; `.app` bundles in `/Applications`, `/System/Applications` and `~/Applications` on macOS.
- Windows: optional Store / UWP apps (on by default) and Desktop shortcuts (off by default).
- macOS: helper apps whose name starts with a dot are hidden by default.
- Additional folders, one per line, scanned up to three levels deep.
- On Windows, `Enter` on an app that is already running focuses its window; `Alt+Enter` starts a new instance.
- On macOS, Finder goes to its open window, switching to the desktop it is on, brings a minimized one out of the Dock, or opens the home folder when there is none.
- `Ctrl+R` rescans the app list.

### Window Switcher

Lists open windows and focuses the selected one. Windows are matched by title and by process name.

- The list is ordered most recent first, so the second row is the previously focused window; pressing the hotkey twice switches to it, including between two windows of the same app.
- `Tab` switches between windows of the current virtual desktop and windows of all desktops.
- `Ctrl+D` (`Cmd+D` on macOS) closes the highlighted window without leaving the list.
- Rows show the window's own icon, falling back to the executable's icon.
- Ignore list: hide a window, or every window of a process, from the action menu. Rules are reviewed, added (with `*` wildcards) and removed in the module's settings.
- Options: hide Windows system surfaces (on by default); focus a window immediately when the search narrows to one match (off by default).
- macOS needs Screen Recording permission to read window titles; without it rows show the process name.

### Command Palette

Built-in system commands and the user's own commands in one list. Every built-in command except *Open settings* has a checkbox in the module's settings to hide it.

- Settings: *Open settings*, *About runwa*, and one *Open <Module> settings* entry per module.
- Window control: *Maximize window*, *Minimize window*, *Restore window*, applied to the window that was focused before the palette opened.
- Power: *Shut down* and *Restart* (both ask for confirmation), *Sleep*, *Hibernate* (not offered on macOS).
- Themes: *Themes on schedule* and *Toggle theme*, listed while Auto Dark Mode is on.
- Keyboard Remap: *Edit Keyboard Remap rules* and *Reload Keyboard Remap rules*, listed while Keyboard Remap is on.
- Network: *Check site route* opens Route Check, listed while Route Check is on.
- User Commands: the user's commands, then *Create user command for <app>* and *Edit user commands*, listed while User Commands is on.

### User Commands

Named actions created by the user. They appear in Command Palette and in the module's own search, which lists the commands of the app in front.

- **Shell commands** take a command line in the platform shell's syntax. They run detached from the home folder through `cmd.exe` on Windows or `/bin/sh` on macOS. Output is not captured. They run with Runwa's permissions, including elevation when *Run as administrator* is on.
- **Keystroke commands** press a shortcut in the window that was focused before the palette opened. Steps are separated by commas, up to eight: `Ctrl+Alt+L`, `Alt+Space, R`, `CmdOrCtrl+Shift+P`. The syntax is checked when the command is saved.
- **Scope.** A command with an empty *Applies to* field is global. Otherwise it is listed only while the named app is the one in front. The field is matched, case-insensitively and with `*` wildcards, against the focused app's identity, for example `idea64.exe` on Windows, `IntelliJ IDEA` on macOS, or `*idea*`. The field suggests the apps that are currently open.
- **Module hotkey.** Opens a search over the commands scoped to the app in front; `Tab` adds the global ones. If the app has none, it opens on the global commands. If there are no commands at all, a notification says so.
- **Creating from the palette.** *Create user command for <app>* opens a form in the palette with the app scope already filled in. The new command is selected in the list afterwards.
- **Aliases.** Set in Settings or with `Ctrl+K` on the row. An alias must be unique within one app scope, and different apps can reuse the same one. An app-scoped command wins over a global command with the same alias.
- **Settings.** Add, edit in place and remove commands; the list is grouped by app. Editing keeps the command's identity and alias. Names must be unique within one app scope.
- **Storage.** Commands live in a JSON file that the *Edit* button (or *Edit user commands*) opens in the system editor. Malformed entries are skipped.
- A fresh install includes three removable example commands for the current platform.
- Limits: 200 commands; name 100 characters, action 4096, scope 512, alias 64.

### Flashcards

Multiple-choice quizzes over Markdown decks, with spaced repetition. Selecting a deck turns the palette window into the quiz.

- One `.md` file per deck. `# Title` is optional, `## Question` starts a card, `- [ ]` / `- [x]` lines are the options, and `> text` is an optional explanation. If the file contains `###` headings, `##` becomes a topic and `###` a question.
- A card needs at least two options and exactly one correct option. Other cards are reported as warnings and skipped.
- SuperMemo-2 scheduling per card. `Enter` on a deck reviews the cards that are due; `Ctrl+Enter` crams the whole deck.
- Card order and option order are shuffled for each session.
- Quiz keys: `1`–`9` answer, `Enter` reveals the answer, `Space` / `Right` / `W` go to the next card, `Left` / `Backspace` go back, `Esc` returns to the deck list.
- Deck rows show the number of due cards and how many cards are mature (review interval of 21 days or more).
- Settings: open the decks folder, reload decks. The folder is `decks` in the settings folder, or `decks` in the sync folder while Cloud Sync syncs Flashcards.
- Settings also keep an editable prompt file for generating decks with an LLM, with Copy, Edit and Reset buttons.

### Route Check

Shows whether traffic to a site goes through the VPN or directly. Made for split tunnelling by site list (AmneziaVPN and similar), where a site that loads strangely often has only some of its addresses in the list.

- Type a domain, a URL, an IP address, or a short intranet name such as `jira`, which the resolver completes with the DNS search suffixes. The check runs once typing pauses.
- Rows follow the request's path. DNS and address rows carry a *VPN* or *Direct* mark:
  - **Result.** *through VPN*, *direct*, or *mixed* when only some addresses go through the VPN. It names the VPNs that are connected but not used, or says that none is connected. When a system proxy or a proxy auto-config script is set, a second row says so: browsers that follow it reach sites through the proxy, not along the path shown.
  - **Step 1 · DNS.** The name and the addresses the system resolver returned, then the DNS servers set on each connected interface in the order the system asks them: the first set is asked first, the next only if it doesn't answer. Each set shows whether its queries go through a VPN. Which server answered a given lookup is not shown.
  - The system resolver's IPv4 and IPv6 answers are taken as soon as one family has answered; a DNS that never answers the IPv6 query doesn't hold the IPv4 answer back.
  - When the system resolver has no answer after 1.5 seconds, each DNS server is asked directly, in the same order, until one answers: a name only the corporate VPN's DNS knows still resolves, and the lookup row names the server that answered. If no server knows the name, each one's reason is shown: no such name, no answer in time, refused.
  - **Step 2 · Route.** Every IPv4 and IPv6 address with the interface it leaves through and why: *In AmneziaVPN's route list: 142.250.0.0/15*, or *Not in any VPN list → default route → router 10.50.50.1*. Addresses with no route (IPv6 on a computer without IPv6) are listed but not counted.
- For an IP address there is no lookup: its route comes first and the DNS servers follow for reference.
- A VPN interface is recognised by its type and names, not by one fixed name: Wintun / WireGuard / AmneziaWG, TAP, PPP and the adapters of common VPN clients on Windows; `utun`, `ipsec`, `ppp`, `tun` interfaces on macOS. Adapters Windows calls `Ethernet 3` and the like get their client's name, such as *Check Point VPN*.
- `Enter` copies the highlighted row: the address, the DNS servers, or the whole report from the verdict row.
- It shows the system's path. Split tunnelling by application, and a browser's own Secure DNS, are not visible to it.
- Read-only: it changes no routes, adapters, proxy or VPN settings. Windows reads the routing table through the native addon and the search suffixes and proxy from the registry; macOS uses `route -n get`, `ifconfig`, `scutil --dns` and `scutil --proxy`.

### Keyboard Remap

A system-wide tap/hold remapping layer driven by a YAML rules file, implemented in the Rust native addon for Windows and macOS. The default rules include CapsLock as Escape on tap and Ctrl on hold, and Space as a layer key.

- Each top-level key in the file is a trigger with `on_tap` and `on_hold`. `on_hold` is either a modifier (a transparent layer) or a list of per-key rules. Rules can be limited to one OS with `os:`.
- Rule actions: `to_hotkey`, `switch_to_workspace`, `move_to_workspace`, `alternate_workspace`, `change_language`, `close_window`, `open_module`, `shell`, `toggle_capslock`.
- A `keys: [any]` rule sets the modifier used for keys of a layer that have no rule of their own.
- Settings show the file path, *Edit* and *Reload* buttons, and the parsed triggers. Reloading needs no restart, and a notification reports the result. A file that fails to parse leaves the previous rules active.
- The tray icon can show the current virtual desktop number (on by default; on macOS the number stays at 1).
- Option: a `switch_to_workspace` rule for the desktop you are already on jumps back to the previous desktop.
- Windows: individual apps can be excluded from remapping while they are fullscreen, from the Window Switcher action menu. The list is managed in settings.
- macOS needs Accessibility permission.
- macOS: while secure input is on, the system keeps every key press from Runwa, so remapping and desktop switching stop. Password fields turn it on for a moment. When it stays on for a few seconds, a notification names the process that holds it, and the log has a `[keyboard-remap] secure input on` line. To check it by hand, run `swift scripts/mac-keys-check.swift $(pgrep -x Runwa)`. If an app holds it, quit that app. If `loginwindow` holds it, lock and unlock the screen (Ctrl+Cmd+Q), and if that does not help, log out or reboot. Restarting or reinstalling Runwa does not help.

### Hotstrings

Expands typed abbreviations into longer text in any application. Rules are edited as plain text in the module's settings, one per line.

- `trigger -> replacement` erases the trigger and pastes the replacement, then restores the previous clipboard text.
- `trigger => replacement` erases the trigger, puts the replacement on the clipboard and shows a "Press Ctrl+V to paste" notification (⌘V on macOS), for fields that ignore synthetic input.
- Triggers are case-sensitive. A trigger that starts with a letter or digit does not fire inside a longer word.
- Lines starting with `#` are comments.
- Typed keys are read with a US QWERTY mapping.
- Rule changes apply immediately.

### Auto Dark Mode

Switches the Windows or macOS system appearance between light and dark, manually or at two local times each day.

- Modes: *Manual* (the default) and *Scheduled*. Default times are 07:00 for light and 19:00 for dark.
- *Toggle theme* in Command Palette switches the appearance and sets the mode to Manual; *Themes on schedule* sets it back to Scheduled and applies the theme for the current time.
- Windows: optionally sets a desktop picture or a solid colour for each theme, on every virtual desktop. The picture paths stay on this computer when Cloud Sync is on. This also works when [WinRust](https://github.com/HuhDept/WinRust) draws the desktop instead of Explorer.

### Free3 Remote

Sets up the three buttons of a HanLinYue Free3 Bluetooth remote: the key or combination each one sends on a click, a double click and a hold. The remote stores the layout and sends it as a keyboard, so the keys work in any app and can be bound to anything in Runwa.

- Combinations are recorded: click a field and press the keys. Any key works, also a modifier on its own, and the left modifier is told from the right one (`LCtrl`, `RCtrl`). F13–F24 exist on no keyboard, so only the remote triggers what is bound to them; a field that is recording offers them as buttons.
- *Write to device* sends the layout over a USB cable, where Runwa finds the remote's port itself, or over Bluetooth when no cable is in. Bluetooth works on Windows and macOS: the remote has to be paired with the computer and awake, and on macOS Runwa asks for Bluetooth access the first time. An empty double click or hold switches that gesture off, so a button with only a click sends it at once; an empty click is not written, and the button keeps the click it has.
- The page has two parts: *Device* shows whether the remote is connected by cable or over Bluetooth and holds *Write to device*, which says which way the layout will go; *Buttons* is the layout itself. While the remote is connected, *Device* also shows what it says about itself: model, firmware version, battery charge and Bluetooth address. With our firmware patch v4 (`tools/free3/fw`) it also reports its layout, over the cable and over Bluetooth, and the table takes it; with other firmware the table shows what this computer wrote last.
- The layout applies over Bluetooth; one written over Bluetooth applies from the next press. While the cable is in, the remote sends Ctrl+C, Ctrl+V and Ctrl+X.
- Double click, hold and F13–F24 need the patched firmware in `tools/free3/fw`; stock firmware V0.14 runs only the click settings. Notes on the remote and its protocol: `docs/free3-remote.md`.

### Notifications

A strip at the edge of the screen that every module reports through: a reloaded config, a hotstring waiting on the clipboard, a theme switched on schedule. Scripts can show a message in it with the `runwa-notify` command.

- Four looks: *Plate* (the default, a coloured plate), *Bar*, *Tag* and *Line*.
- Six positions: bottom (the default), top and the four corners. The strip appears on the display the pointer is on.
- Default duration for notifications that do not set their own: 2, 3, 4 (the default), 6 or 10 seconds.
- The strip shows one notification at a time, the newest. When it expires, an earlier one that is still active returns.
- Errors and update notices ("update ready") go to the system notification centre by default, or to the strip.
- Notifications sent from the console go to the strip (the default), the system notification centre, or both.
- Turning the module off silences the strip, including ongoing statuses, and stops reading console notifications. Errors and update notices routed to the system notification centre still appear.
- A *Test* button in settings shows a sample notification.

**`runwa-notify`**

```text
runwa-notify --text "Finished in 74 s" [--title "Build"] [--duration 4000]
             [--tone neutral|error|success] [--source build]
             [--to runwa|system|both]
             [--open URL] [--button TEXT[=URL]]...
```

- `--text` is required. `--duration` is in milliseconds.
- A later notification with the same `--source` replaces the earlier one.
- `--to` overrides the module's console setting for one call.
- `--open URL`: a click on the notification opens the link. Only `https`, `http`, `mailto` and `claude://` links are opened; others are dropped.
- `--button`, up to three times, adds a button: `"Text"` opens the `--open` link, `"Text=URL"` opens its own link, `"Text="` only closes the notification. In the strip the buttons sit under the text; while the pointer is on a note with a link or buttons it stays on screen.
- macOS: buttons in the system notification centre show only when Runwa's notification style is *Alerts* (System Settings → Notifications → Runwa); the first button is shown and the rest are listed under it. Windows: the toast's clicks are opened by Windows itself, not by Runwa.
- `--help` lists all options.
- The command only writes a small JSON file into the `notify-inbox` folder inside Runwa's settings folder, which Runwa watches. Nothing is launched, so it works from a non-elevated shell while Runwa runs as administrator.
- Runwa must be running with the Notifications module on.
- It ships as `runwa-notify.cmd` on Windows and a `runwa-notify` shell script on macOS. It is not added to `PATH`; the module's settings show the full path and a ready-to-paste example, each with a Copy button.
- Limits: title 80 characters and text 300 (longer ones are cut), button text 24, a link 2048, duration between 1 and 30 seconds, source up to 40 characters from `A-Z a-z 0-9 _ . -`, at most 10 notifications per 10 seconds. A request file over 8 KB, one that does not parse, or one over the rate limit is dropped silently.

### Cloud Sync

Keeps user commands, module settings, hotstrings and flashcards the same on every computer, through a folder that iCloud Drive, Dropbox, OneDrive or Google Drive already syncs. Runwa never talks to the cloud itself.

- **Folder.** *Use iCloud Drive* (when it is installed) picks `Runwa Sync` at its root; *Choose folder…* takes any other. Pick the same folder on every computer. A drive's top, the home folder and Runwa's own data folder are refused; a folder that already holds other files gets the offer of a `Runwa Sync` folder inside it.
- **What syncs.** Each kind has its own checkbox. User commands and module settings (which modules are on, hotkeys, aliases, options) are shared only between computers on the same system, Mac with Mac and Windows with Windows, since shell commands and hotkeys differ between them. Hotstring rules and flashcards are shared by all. Cloud Sync's own settings stay on each computer.
- **How.** Each computer writes its own file per kind into the folder and reads the others'. The newest copy wins; a computer that joins takes the copy already in the folder. Changes go out half a second after they are made and come in as soon as the cloud client delivers them. Copies a cloud client forks on a conflict are read and cleaned up.
- **Flashcards.** Decks live in `decks` inside the sync folder and the cloud client carries them as ordinary files; edit them there. The first time, this computer's decks are copied in, never over a deck already there. Review progress is merged card by card: the later answer wins, so reviewing on two computers loses nothing, and *Reset progress* on one resets the deck on all.
- Edits made by hand in the user commands JSON file go out with the next change or *Sync now*.

## Settings

A separate window with a sidebar: General, the modules grouped as Searches, Keyboard and Other, and About. It opens from the tray menu, from *Open settings* in Command Palette, or by launching Runwa while it is already running.

- **General.** Theme (System, Dark, Light) and, for the light theme, its background: White (the default), Paper, Paper soft, Steel or Stone; palette options (`Alt`+digit to run a result, switch to English on open); *Start at login*; *Run as administrator* (Windows); *Wipe all data*, which deletes all Runwa data and relaunches the app.
- **Module pages.** Each module has an on/off switch in the sidebar and a page with its direct-launch hotkey (record, clear, reset to default) and its options.
- **Switched-off modules.** The page of a module that is off is shown locked: a notice with a *Turn on* button, and the settings below readable but not editable.
- **About.** App version, bedware UI version, a link to the settings folder, and the update status with a *Check for updates* / *Install now* button.
- macOS permission status is shown on the pages of the modules that need it.

### Themes

Runwa has a dark and a light theme from the bedware design system and can follow the OS.

- *System* follows the OS appearance, *Dark* and *Light* pin it. The notification strip always follows the OS.
- The light theme is white. Its background can be changed to warm paper (two shades), cool steel or grey stone; the choice applies to the palette, Settings and the notification strip whenever the theme on screen is light, including *System* on a light OS.
- Selected and active elements are yellow plates with black text in both themes.

### Vim keys

The Settings window can be driven entirely from the keyboard, using the form keys of `@bedware/ui/vim-form`, the same way as in Vimperium's Settings. A hint bar at the bottom shows the current mode. The keys work in two places: the section list and the section itself.

- **Section list** (where Settings opens): each section has a letter from its name, shown over its icon; typing it opens that section. `Down` / `Up` (also `J` / `K`) step through the sections, `Enter` (also `Right`, `Tab`, `Space`) goes into the one shown. `Esc` closes the window.
- **In a section** (also where Settings opens when a link names one, such as the tray's About): `j` / `k` scroll the page, `Ctrl+D` / `Ctrl+U` by half a page, `gg` / `G` to the top and bottom. `Down` / `Up` (also `Tab` / `Shift+Tab`) move the cursor between the settings; `J` / `K` (also `gt` / `gT`) go to the next and previous section. A click in the page brings the keys here too.
- The settings on screen have letter labels; typing a label jumps to that setting.
- `h` / `l` (also `Left` / `Right`) change a value; `Enter` activates a control; `Space` toggles it.
- `i` starts typing in a text field (INSERT mode). `Esc` leaves the field; the next `Esc` goes back to the section list.
- In list rows, `e` edits the row and `dd` removes it.
- `?` shows the key table for the current place.
- While a shortcut is being recorded or a dialog is open, keys go to it instead.

## Running elevated on Windows

Runwa can run as administrator so that its global hotkeys and keyboard remap keep working while an elevated window is in front. Apps started from Runwa do not inherit that elevation.

- *Run as administrator* is a toggle in Settings → General, off by default. Manual launches then show a UAC prompt.
- Combined with *Start at login*, Runwa registers a scheduled task that starts it elevated at login without a prompt.
- While Runwa is elevated, App Search starts apps as the regular desktop user, and files and folders (rules file, decks folder, commands file) open through Explorer.
- A single app can be marked *Always run as administrator* from the action menu; marked rows carry a shield badge.
- User Commands shell commands are the exception: they run with Runwa's own permissions.

## Tray

Runwa keeps running in the background with a tray icon and has no main window.

- Menu: Settings, Check for updates, About, Quit.
- macOS adds *Reset CapsLock HID remap*, a recovery item for a CapsLock mapping left behind by a crash.
- The icon can show the current virtual desktop number (see Keyboard Remap).

## Updates

Packaged builds update themselves from the project's GitHub releases.

- Checks run at launch and every four hours; *Check for updates* in the tray menu or on the About page runs one on demand.
- The update downloads in the background. A notice says when it is ready.
- It installs on the next quit on Windows, or immediately with *Install now* on the About page.
- macOS builds are ad-hoc signed; there the update is downloaded as a zip and swapped in when you choose *Install now*.
- Updates are disabled in development runs.

## Tech stack

Electron 41 · React 19 · TypeScript 5 (strict) · electron-vite 5 / Vite 7 · Tailwind CSS v4 · Zustand 5 · Fuse.js 7 · Rust native addon (napi-rs) · uiohook-napi · electron-store · electron-updater

UI components come from the bedware design system, the `@bedware/ui` package.

## Getting started

```bash
npm install
npm run build:native   # compile the Rust native addon
npm run dev
```

- Requires Rust 1.88 or newer for the `native/` crate (`rust-version` in `native/Cargo.toml`); `rustup update stable` keeps it current. The native build checks the version before it touches `native/` and stops with that hint when rustc is older.
- `npm run typecheck` runs the TypeScript check.
- `npm run screenshots` builds the renderer and takes pictures of the palette, Settings and the notification strip into `release/screenshots-preview/`. It opens the built renderer in headless Chromium (Playwright) with sample data in place of the app's backend; Runwa itself is not started and no window appears. After a successful run, the script also refreshes the frames linked under Feature tour in `docs/screenshots/` (dark) and their light-theme twins in `docs/screenshots/light/`. Commit those images with this README. bedware.software reads the introduction, Highlights bullets and Feature tour entries on its next build.
- A development run is named "Runwa Dev" and keeps its data in a separate folder, so it can run next to an installed copy.

## Building

```bash
npm run dist:win    # Windows NSIS installer (x64)
npm run dist:mac    # macOS dmg and zip (x64 and arm64)
npm run dist:linux  # Linux AppImage
```

Output goes to `release/`. The native addon (window list, keyboard remap, elevation) is implemented for Windows and macOS only.

## Releasing

A release is a `v<version>` tag on `main`; GitHub Actions builds the installers from the tag and publishes the GitHub release that installed copies update from.

```bash
npm run release              # tag the pushed tip of main and push the tag
npm run release -- --dry-run # show what would be tagged, change nothing
```

- The version is not chosen by hand: a pre-commit hook bumps the patch version on every commit.
- The commit must already be pushed to `origin/main`, and its tag must not exist yet.
- Before tagging, the script runs `npm run screenshots`. If the Feature tour images in `docs/screenshots/` (either theme) changed, it commits only those files, pushes `main` and tags that commit. A dry run takes no screenshots.

### Local install loop

`scripts/prod-iter.sh` (macOS) and `scripts/prod-iter.ps1` (Windows) commit, build while the installed app keeps running, reinstall it, relaunch it and push. They run no tests and no typecheck.

- Both take an optional commit message.
- On Windows, where the installed app runs elevated, `scripts/install-prod-iter-task.ps1` creates a scheduled task once (from an elevated shell), and `scripts/prod-iter-run.ps1` starts it from a normal shell and reports the result.
- On Windows it always installs into `%LOCALAPPDATA%\Programs\Runwa` and refuses to run inside an MSIX container (such as Claude Desktop's Bash), whose private copy of HKCU and AppData the install would land in.
