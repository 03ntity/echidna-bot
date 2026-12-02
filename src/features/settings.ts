import { db } from '../db'

/** Per-group switches. Stored as JSON so new settings need no migration. */
export interface GroupSettings {
  /** Silent archiving of links/files/announcements. */
  archive: boolean
  welcome: boolean
  goodbye: boolean
  /** Custom welcome/goodbye text; {user} and {group} are replaced. Empty = generated in persona. */
  welcomeText: string
  goodbyeText: string
  /** Who may use the bot here. */
  access: 'all' | 'admin'
  /** Patterns: plain words, "link:all" (any URL) or "link:wa" (WhatsApp group invites). */
  blockwords: string[]
  /** Warnings before an automatic kick. 0 disables auto-kick. */
  maxWarn: number
}

const DEFAULTS: GroupSettings = {
  archive: true,
  welcome: false,
  goodbye: false,
  welcomeText: '',
  goodbyeText: '',
  access: 'all',
  blockwords: [],
  maxWarn: 3,
}

const cache = new Map<string, GroupSettings>()

export function getSettings(chat: string): GroupSettings {
  const hit = cache.get(chat)
  if (hit) return hit
  const row = db.prepare(`SELECT settings FROM group_settings WHERE chat = ?`).get(chat) as { settings: string } | undefined
  const settings = { ...DEFAULTS, ...(row ? (JSON.parse(row.settings) as Partial<GroupSettings>) : {}) }
  cache.set(chat, settings)
  return settings
}

export function updateSettings(chat: string, patch: Partial<GroupSettings>): GroupSettings {
  const next = { ...getSettings(chat), ...patch }
  db.prepare(`
    INSERT INTO group_settings (chat, settings) VALUES (?, ?)
    ON CONFLICT(chat) DO UPDATE SET settings = excluded.settings
  `).run(chat, JSON.stringify(next))
  cache.set(chat, next)
  return next
}
