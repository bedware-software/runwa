import type { DesktopHintPayload, ElectronAPI } from '@shared/types'

interface DesktopHintAPI {
  signalReady: () => void
  setPointerInside: (inside: boolean) => void
  activate: (source: string, button: number | null) => void
  onPayload: (
    cb: (payload: DesktopHintPayload | null) => void
  ) => () => void
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
    desktopHint?: DesktopHintAPI
  }
}

export {}
