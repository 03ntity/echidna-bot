import { db } from '../db'

/** Named notes: personal ("user:<id>") or shared by a group ("group:<jid>"). */

export const MAX_NOTE_CHARS = 4000
const MAX_NOTES_PER_SCOPE = 200

export interface Note {
  scope: string
  name: string
  content: string
  author: string
  updated_ts: number
}

export const personalScope = (userId: string) => `user:${userId}`
export const groupScope = (chat: string) => `group:${chat}`

export function normalizeNoteName(raw: string): string {
  return raw.toLowerCase().replace(/^#/, '').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 32)
}

export function saveNote(scope: string, rawName: string, content: string, author: string): { ok: true; note: Note } | { ok: false; reason: string } {
  const name = normalizeNoteName(rawName)
  if (!name) return { ok: false, reason: 'invalid name' }
  if (!content.trim()) return { ok: false, reason: 'empty content' }
  const exists = getNote(scope, name)
  const count = (db.prepare(`SELECT COUNT(*) AS n FROM notes WHERE scope = ?`).get(scope) as { n: number }).n
  if (!exists && count >= MAX_NOTES_PER_SCOPE) return { ok: false, reason: 'too many notes' }
  const note = { scope, name, content: content.slice(0, MAX_NOTE_CHARS), author, updated_ts: Math.floor(Date.now() / 1000) }
  db.prepare(`
    INSERT INTO notes (scope, name, content, author, updated_ts) VALUES (@scope, @name, @content, @author, @updated_ts)
    ON CONFLICT(scope, name) DO UPDATE SET content = excluded.content, author = excluded.author, updated_ts = excluded.updated_ts
  `).run(note)
  return { ok: true, note }
}

export function getNote(scope: string, rawName: string): Note | undefined {
  return db.prepare(`SELECT * FROM notes WHERE scope = ? AND name = ?`).get(scope, normalizeNoteName(rawName)) as Note | undefined
}

export function listNotes(scope: string, query?: string): Note[] {
  if (query) {
    const like = `%${query.toLowerCase()}%`
    return db.prepare(`SELECT * FROM notes WHERE scope = ? AND (name LIKE ? OR lower(content) LIKE ?) ORDER BY name LIMIT 50`).all(scope, like, like) as Note[]
  }
  return db.prepare(`SELECT * FROM notes WHERE scope = ? ORDER BY name LIMIT 50`).all(scope) as Note[]
}

export function deleteNote(scope: string, rawName: string): boolean {
  return db.prepare(`DELETE FROM notes WHERE scope = ? AND name = ?`).run(scope, normalizeNoteName(rawName)).changes > 0
}
