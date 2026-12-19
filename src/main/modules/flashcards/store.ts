import Store from 'electron-store'
import { applyAnswer, type CardState } from './srs'

/**
 * Persistence layer for per-card SRS state. Lives in its own
 * `runwa-flashcards.json` file (separate from the main settings file)
 * so the schema can grow without polluting `settings:get` responses
 * and so the file size doesn't bloat the settings IPC payload that
 * goes to every renderer on every change.
 *
 * Structure:
 *   { decks: { [deckId]: { [cardId]: CardState } }, resets: { [deckId]: epochMs } }
 */

type DeckStates = Record<string, Record<string, CardState>>

interface PersistedShape {
  decks: DeckStates
  /** When each deck's progress was last reset. Kept so Cloud Sync can tell a reset apart from
   * cards this machine simply hasn't seen: another machine's older answers must not bring the
   * deck back. */
  resets?: Record<string, number>
}

/** What Cloud Sync carries between machines. */
export interface FlashcardsProgress {
  decks: DeckStates
  resets: Record<string, number>
}

const DEFAULTS: PersistedShape = { decks: {}, resets: {} }

/** When a state was answered; for states from before `answeredAt`, the start of its day. */
function answeredAt(state: CardState): number {
  if (typeof state.answeredAt === 'number') return state.answeredAt
  const t = Date.parse(`${state.lastReview}T00:00:00Z`)
  return Number.isFinite(t) ? t : 0
}

/** The later answer wins; a tie goes to the state with more reps, then the later next review,
 * so every machine picks the same one. */
function newerState(a: CardState, b: CardState): CardState {
  const ta = answeredAt(a)
  const tb = answeredAt(b)
  if (ta !== tb) return ta > tb ? a : b
  if (a.reps !== b.reps) return a.reps > b.reps ? a : b
  return a.nextReview >= b.nextReview ? a : b
}

function parseCardState(value: unknown): CardState | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Partial<CardState>
  if (
    typeof v.ef !== 'number' ||
    typeof v.interval !== 'number' ||
    typeof v.reps !== 'number' ||
    typeof v.lastReview !== 'string' ||
    typeof v.nextReview !== 'string'
  ) {
    return null
  }
  const out: CardState = {
    ef: v.ef,
    interval: v.interval,
    reps: v.reps,
    lastReview: v.lastReview,
    nextReview: v.nextReview
  }
  if (typeof v.answeredAt === 'number' && Number.isFinite(v.answeredAt)) out.answeredAt = v.answeredAt
  return out
}

class FlashcardsStore {
  private store: Store<PersistedShape> | null = null
  private listeners = new Set<() => void>()

  init(): void {
    if (this.store) return
    this.store = new Store<PersistedShape>({
      name: 'runwa-flashcards',
      defaults: { ...DEFAULTS }
    })
  }

  private ensureInit(): Store<PersistedShape> {
    if (!this.store) throw new Error('FlashcardsStore used before init()')
    return this.store
  }

  onChange(listener: () => void): void {
    this.listeners.add(listener)
  }

  private save(next: FlashcardsProgress): void {
    this.ensureInit().store = next
    for (const listener of this.listeners) {
      try {
        listener()
      } catch (err) {
        console.warn('[flashcards] change listener failed', err)
      }
    }
  }

  progress(): FlashcardsProgress {
    const s = this.ensureInit().store
    return { decks: s.decks ?? {}, resets: s.resets ?? {} }
  }

  /** Get all SRS state for a single deck. Empty object if the deck has
   * never been reviewed. */
  getDeckState(deckId: string): Record<string, CardState> {
    return this.progress().decks[deckId] ?? {}
  }

  /** Get a single card's SRS state, or undefined for new cards. */
  getCardState(deckId: string, cardId: string): CardState | undefined {
    return this.getDeckState(deckId)[cardId]
  }

  /**
   * Apply a quality rating to a card and persist the new state.
   * Returns the freshly-computed state so the caller can show
   * "next review in X days" in the post-card UI.
   */
  recordAnswer(deckId: string, cardId: string, quality: number): CardState {
    const { decks, resets } = this.progress()
    const prev = decks[deckId]?.[cardId]
    const next: CardState = { ...applyAnswer(prev, quality), answeredAt: Date.now() }
    this.save({ decks: { ...decks, [deckId]: { ...(decks[deckId] ?? {}), [cardId]: next } }, resets })
    return next
  }

  /** Drop SRS state for a deck (Reset progress): every card reverts to "new". */
  clearDeck(deckId: string): void {
    const { decks, resets } = this.progress()
    const rest = { ...decks }
    delete rest[deckId]
    this.save({ decks: rest, resets: { ...resets, [deckId]: Date.now() } })
  }

  /** Cloud Sync's apply: fold another machine's progress into ours, card by card. A reset wins
   * over every answer given before it, on either machine. */
  mergeProgress(value: unknown): void {
    if (typeof value !== 'object' || value === null) return
    const incoming = value as Partial<FlashcardsProgress>
    const local = this.progress()

    const resets: Record<string, number> = { ...local.resets }
    for (const [deckId, at] of Object.entries(incoming.resets ?? {})) {
      if (typeof at === 'number' && Number.isFinite(at) && at > (resets[deckId] ?? 0)) resets[deckId] = at
    }

    const decks: DeckStates = {}
    const deckIds = new Set([...Object.keys(local.decks), ...Object.keys(incoming.decks ?? {})])
    for (const deckId of deckIds) {
      const resetAt = resets[deckId] ?? 0
      const cards: Record<string, CardState> = {}
      const consider = (cardId: string, state: CardState | null): void => {
        if (!state || answeredAt(state) <= resetAt) return
        const have = cards[cardId]
        cards[cardId] = have ? newerState(have, state) : state
      }
      for (const [cardId, state] of Object.entries(local.decks[deckId] ?? {})) consider(cardId, state)
      const theirs = incoming.decks?.[deckId]
      if (typeof theirs === 'object' && theirs !== null) {
        for (const [cardId, raw] of Object.entries(theirs)) consider(cardId, parseCardState(raw))
      }
      if (Object.keys(cards).length > 0) decks[deckId] = cards
    }
    this.save({ decks, resets })
  }
}

export const flashcardsStore = new FlashcardsStore()
