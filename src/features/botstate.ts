import { db } from '../db'

/**
 * Bot-wide settings the owner changes from chat (kurisu-style owner commands):
 * extra owners, public/self mode, command prefixes and shortcuts.
 * Stored as JSON values in one key-value table and cached in memory.
 */

db.exec(`CREATE TABLE IF NOT EXISTS bot_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)

export type BotMode = 'public' | 'self'

export interface Shortcuts {
  /** Sticker file SHA-256 (hex) -> command line, e.g. "toimg". */
  stickers: Record<string, string>
  /** Reaction emoji -> command line, run on the message that got the reaction. */
  emojis: Record<string, string>
}

export const DEFAULT_PREFIXES = ['/', '.', '!']

const cache = new Map<string, unknown>()

function read<T>(key: string, fallback: T): T {
  if (cache.has(key)) return cache.get(key) as T
  const row = db.prepare(`SELECT value FROM bot_settings WHERE key = ?`).get(key) as { value: string } | undefined
  let value = fallback
  if (row) {
    try {
      value = JSON.parse(row.value) as T
    } catch {
      value = fallback
    }
  }
  cache.set(key, value)
  return value
}

function write<T>(key: string, value: T): T {
  db.prepare(`INSERT INTO bot_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, JSON.stringify(value))
  cache.set(key, value)
  return value
}

// ---------- owners added from chat (BOT_OWNERS in .env always count too) ----------

export interface ExtraOwner {
  /** Every bare id of the person (phone number and LID). */
  ids: string[]
  name: string
  addedBy: string
  addedTs: number
}

export function extraOwners(): ExtraOwner[] {
  return read<ExtraOwner[]>('owners', [])
}

export function isExtraOwner(id: string): boolean {
  return extraOwners().some((o) => o.ids.includes(id))
}

export function addOwner(owner: ExtraOwner): boolean {
  const list = extraOwners()
  if (list.some((o) => o.ids.some((id) => owner.ids.includes(id)))) return false
  write('owners', [...list, owner])
  return true
}

/** Removes by any id, or by 1-based position in the list. */
export function removeOwner(idOrIndex: string): ExtraOwner | undefined {
  const list = extraOwners()
  const index = /^\d{1,2}$/.test(idOrIndex) ? Number(idOrIndex) - 1 : list.findIndex((o) => o.ids.includes(idOrIndex))
  const removed = list[index]
  if (!removed) return undefined
  write(
    'owners',
    list.filter((_, i) => i !== index),
  )
  return removed
}

// ---------- mode ----------

export function botMode(): BotMode {
  return read<BotMode>('mode', 'public')
}

export function setBotMode(mode: BotMode): void {
  write('mode', mode)
}

// ---------- prefixes ----------

export function prefixes(): string[] {
  const list = read<string[]>('prefixes', DEFAULT_PREFIXES)
  return list.length ? list : DEFAULT_PREFIXES
}

export function setPrefixes(list: string[]): string[] {
  return write('prefixes', [...new Set(list)].slice(0, 10))
}

// ---------- shortcuts ----------

export function shortcuts(): Shortcuts {
  const s = read<Partial<Shortcuts>>('shortcuts', {})
  return { stickers: { ...(s.stickers ?? {}) }, emojis: { ...(s.emojis ?? {}) } }
}

export function saveShortcuts(s: Shortcuts): Shortcuts {
  return write('shortcuts', s)
}
