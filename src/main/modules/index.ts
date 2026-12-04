import { moduleRegistry } from './registry'
import { createWindowSwitcherModule } from './window-switcher'
import { createAppSearchModule } from './app-search'
import { createCommandPaletteModule } from './command-palette'
import { createKeyboardRemapModule } from './keyboard-remap'
import { createGroqSttModule } from './groq-stt'
import { createHotstringsModule } from './hotstrings'
import { createFlashcardsModule } from './flashcards'
import { createUserCommandsModule } from './user-commands'
import { createAutoDarkModeModule } from './auto-dark-mode'
import { createUlanziModule } from './ulanzi'
import { createFree3RemoteModule } from './free3-remote'
import { createNotificationsModule } from './notifications'
import { createRouteCheckModule } from './route-check'

/**
 * Hard-coded module registration. Adding a new module is a one-file change:
 *   1. Create src/main/modules/<id>/index.ts exporting a factory
 *   2. Import it here and call moduleRegistry.register(...)
 *
 * Registration order is what both the palette home-screen picker and the
 * settings sidebar show. User-facing launchers first (app-search,
 * window-switcher, command-palette), then the background services
 * (keyboard-remap, hotstrings), then settings-only / hotkey utilities
 * (user-commands, auto-dark-mode, ulanzi, free3-remote, groq-stt,
 * notifications) in the
 * Other group. Route Check is a palette tool and sits with Flashcards there.
 */
export async function registerModules(): Promise<void> {
  // Instantiate the non-command-palette modules first so we can harvest
  // their manifest identity (id, name, icon) for the Command Palette's
  // per-module "Open <Module> Settings" deep-link commands. The palette
  // adds itself to that list inside its factory.
  const appSearch = createAppSearchModule()
  const windowSwitcher = createWindowSwitcherModule()
  const userCommands = createUserCommandsModule()
  const flashcards = createFlashcardsModule()
  const routeCheck = createRouteCheckModule()
  const keyboardRemap = createKeyboardRemapModule()
  const hotstrings = createHotstringsModule()
  const groqStt = createGroqSttModule()
  const autoDarkMode = createAutoDarkModeModule()
  const ulanzi = createUlanziModule()
  const free3Remote = createFree3RemoteModule()
  const notificationsModule = createNotificationsModule()

  const otherModules = [
    appSearch,
    windowSwitcher,
    userCommands,
    flashcards,
    routeCheck,
    keyboardRemap,
    hotstrings,
    autoDarkMode,
    ulanzi,
    free3Remote,
    groqStt,
    notificationsModule
  ].map((m) => ({
    id: m.manifest.id,
    name: m.manifest.name,
    icon: m.manifest.icon
  }))

  const commandPalette = createCommandPaletteModule(otherModules)

  moduleRegistry.register(appSearch)
  moduleRegistry.register(windowSwitcher)
  moduleRegistry.register(commandPalette)
  moduleRegistry.register(userCommands)
  moduleRegistry.register(flashcards)
  moduleRegistry.register(routeCheck)
  moduleRegistry.register(keyboardRemap)
  moduleRegistry.register(hotstrings)
  moduleRegistry.register(autoDarkMode)
  moduleRegistry.register(ulanzi)
  moduleRegistry.register(free3Remote)
  moduleRegistry.register(groqStt)
  moduleRegistry.register(notificationsModule)
  // Future: files, calculator, clipboard, web search, …
}
