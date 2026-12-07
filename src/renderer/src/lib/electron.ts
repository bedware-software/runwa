import type { DesktopHintPayload, ElectronAPI } from '@shared/types'

interface DesktopHintAPI {
  signalReady: () => void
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
