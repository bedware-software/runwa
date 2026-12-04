import AlertTriangle from 'lucide-react/icons/triangle-alert'
import AppWindow from 'lucide-react/icons/app-window'
import ArrowUpDown from 'lucide-react/icons/arrow-up-down'
import Bell from 'lucide-react/icons/bell'
import Book from 'lucide-react/icons/book'
import BookOpen from 'lucide-react/icons/book-open'
import Check from 'lucide-react/icons/check'
import CheckCircle2 from 'lucide-react/icons/circle-check'
import CircleX from 'lucide-react/icons/circle-x'
import Circle from 'lucide-react/icons/circle'
import Clipboard from 'lucide-react/icons/clipboard'
import Clock from 'lucide-react/icons/clock'
import CornerDownLeft from 'lucide-react/icons/corner-down-left'
import Download from 'lucide-react/icons/download'
import EyeOff from 'lucide-react/icons/eye-off'
import FolderOpen from 'lucide-react/icons/folder-open'
import FolderPen from 'lucide-react/icons/folder-pen'
import Gamepad2 from 'lucide-react/icons/gamepad-2'
import Globe from 'lucide-react/icons/globe'
import GraduationCap from 'lucide-react/icons/graduation-cap'
import HardDriveDownload from 'lucide-react/icons/hard-drive-download'
import Hash from 'lucide-react/icons/hash'
import Info from 'lucide-react/icons/info'
import Keyboard from 'lucide-react/icons/keyboard'
import KeyboardOff from 'lucide-react/icons/keyboard-off'
import Layers from 'lucide-react/icons/layers'
import Library from 'lucide-react/icons/library'
import Loader2 from 'lucide-react/icons/loader-circle'
import Maximize2 from 'lucide-react/icons/maximize-2'
import Mic from 'lucide-react/icons/mic'
import Minimize2 from 'lucide-react/icons/minimize-2'
import Moon from 'lucide-react/icons/moon'
import Package from 'lucide-react/icons/package'
import Pencil from 'lucide-react/icons/pencil'
import Plus from 'lucide-react/icons/plus'
import Power from 'lucide-react/icons/power'
import RefreshCw from 'lucide-react/icons/refresh-cw'
import Replace from 'lucide-react/icons/replace'
import Rocket from 'lucide-react/icons/rocket'
import RouteIcon from 'lucide-react/icons/route'
import RotateCcw from 'lucide-react/icons/rotate-ccw'
import RotateCw from 'lucide-react/icons/rotate-cw'
import Server from 'lucide-react/icons/server'
import Settings from 'lucide-react/icons/settings'
import Shield from 'lucide-react/icons/shield'
import ShieldCheck from 'lucide-react/icons/shield-check'
import SlidersHorizontal from 'lucide-react/icons/sliders-horizontal'
import Square from 'lucide-react/icons/square'
import SunMoon from 'lucide-react/icons/sun-moon'
import Tag from 'lucide-react/icons/tag'
import Terminal from 'lucide-react/icons/terminal'
import Trash2 from 'lucide-react/icons/trash-2'
import Upload from 'lucide-react/icons/upload'
import X from 'lucide-react/icons/x'
import XCircle from 'lucide-react/icons/circle-x'
import type { LucideIcon } from 'lucide-react'

const ICONS_BY_HINT = {
  'app-window': AppWindow,
  bell: Bell,
  book: Book,
  'book-open': BookOpen,
  'check-circle-2': CheckCircle2,
  'circle-x': CircleX,
  clock: Clock,
  'folder-open': FolderOpen,
  'gamepad-2': Gamepad2,
  globe: Globe,
  'graduation-cap': GraduationCap,
  'hard-drive-download': HardDriveDownload,
  info: Info,
  keyboard: Keyboard,
  'keyboard-off': KeyboardOff,
  layers: Layers,
  library: Library,
  'maximize-2': Maximize2,
  mic: Mic,
  'minimize-2': Minimize2,
  moon: Moon,
  package: Package,
  pencil: Pencil,
  plus: Plus,
  power: Power,
  'refresh-cw': RefreshCw,
  replace: Replace,
  rocket: Rocket,
  route: RouteIcon,
  'rotate-cw': RotateCw,
  server: Server,
  settings: Settings,
  shield: Shield,
  'shield-check': ShieldCheck,
  square: Square,
  'sun-moon': SunMoon,
  terminal: Terminal,
  'triangle-alert': AlertTriangle
} satisfies Record<string, LucideIcon>

export function lucideIconFromHint(
  hint: string | undefined,
  fallback: LucideIcon
): LucideIcon {
  if (!hint) return fallback
  return ICONS_BY_HINT[hint as keyof typeof ICONS_BY_HINT] ?? fallback
}

export function optionalLucideIconFromHint(
  hint: string | undefined
): LucideIcon | null {
  if (!hint) return null
  return ICONS_BY_HINT[hint as keyof typeof ICONS_BY_HINT] ?? null
}

export {
  AlertTriangle,
  AppWindow,
  ArrowUpDown,
  Check,
  CheckCircle2,
  Circle,
  Clipboard,
  Clock,
  CornerDownLeft,
  Download,
  EyeOff,
  FolderOpen,
  FolderPen,
  Globe,
  GraduationCap,
  Hash,
  Info,
  Keyboard,
  Loader2,
  Mic,
  Package,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Shield,
  SlidersHorizontal,
  Square,
  SunMoon,
  Tag,
  Terminal,
  Trash2,
  Upload,
  X,
  XCircle
}
export type { LucideIcon }
