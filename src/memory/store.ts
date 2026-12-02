import { embed, embeddingsEnabled, embedOne } from '../ai/embed'
import { config } from '../config'
import { db } from '../db'
import { deleteVector, indexedIds, nearest, upsertVector } from './vectors'

/**
 * Long-term memory about people. Every fact belongs to one person (`subject`,
 * the bare user id) and remembers where it was learned (`chat`). Visibility:
 *   - in a private chat with X, everything known about X is available;
 *   - in a group, only what X said in that same group.
 * So something told in private never leaks into a group.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS memories (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  subject      TEXT NOT NULL,
  subject_name TEXT,
  chat         TEXT NOT NULL,
  fact         TEXT NOT NULL,
  category     TEXT NOT NULL,
  importance   INTEGER NOT NULL DEFAULT 3,
  date         TEXT,
  created_ts   INTEGER NOT NULL,
  updated_ts   INTEGER NOT NULL,
  last_used_ts INTEGER NOT NULL DEFAULT 0,
  use_count    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS memories_subject ON memories(subject, chat);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(fact, content='memories', content_rowid='id', tokenize='unicode61');
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, fact) VALUES (new.id, new.fact);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, fact) VALUES ('delete', old.id, old.fact);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF fact ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, fact) VALUES ('delete', old.id, old.fact);
  INSERT INTO memories_fts(rowid, fact) VALUES (new.id, new.fact);
END;

-- Up to which message timestamp each person's messages in each chat were already read for memory.
CREATE TABLE IF NOT EXISTS memory_cursor (
  chat    TEXT NOT NULL,
  subject TEXT NOT NULL,
  last_ts INTEGER NOT NULL,
  PRIMARY KEY (chat, subject)
);
`)

export const CATEGORIES = ['identity', 'preference', 'relationship', 'routine', 'event', 'feeling', 'goal', 'other'] as const
export type Category = (typeof CATEGORIES)[number]

export interface Memory {
  id: number
  subject: string
  subject_name: string | null
  chat: string
  fact: string
  category: Category
  importance: number
  date: string | null
  created_ts: number
  updated_ts: number
  last_used_ts: number
  use_count: number
}

const VEC = 'memories'
const now = () => Math.floor(Date.now() / 1000)

/** SQL condition for what may be used when talking to `subject` in `chat`. */
function visibility(chat: string, isGroup: boolean): { sql: string; params: string[] } {
  return isGroup ? { sql: 'chat = ?', params: [chat] } : { sql: '1 = 1', params: [] }
}

export interface NewMemory {
  subject: string
  subjectName: string | null
  chat: string
  fact: string
  category: Category
  importance: number
  date?: string | null
}

export async function addMemories(items: NewMemory[]): Promise<Memory[]> {
  const insert = db.prepare(`
    INSERT INTO memories (subject, subject_name, chat, fact, category, importance, date, created_ts, updated_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const ids = db.transaction(() =>
    items.map((m) => Number(insert.run(m.subject, m.subjectName, m.chat, m.fact.slice(0, 300), m.category, clampImportance(m.importance), m.date ?? null, now(), now()).lastInsertRowid)),
  )()
  await indexVectors(ids)
  return ids.map(getMemory).filter((m): m is Memory => Boolean(m))
}

export async function updateMemory(
  id: number,
  patch: { fact?: string; importance?: number; date?: string | null; category?: Category },
  fromChat?: string,
): Promise<void> {
  const m = getMemory(id)
  if (!m) return
  if (fromChat && fromChat !== m.chat && patch.fact) {
    // Learned elsewhere: keep the original where it was, store the new version where it was said.
    await addMemories([{ subject: m.subject, subjectName: m.subject_name, chat: fromChat, fact: patch.fact, category: patch.category ?? m.category, importance: patch.importance ?? m.importance, date: patch.date ?? m.date }])
    return
  }
  db.prepare(`UPDATE memories SET fact = ?, importance = ?, date = ?, category = ?, updated_ts = ? WHERE id = ?`).run(
    (patch.fact ?? m.fact).slice(0, 300),
    clampImportance(patch.importance ?? m.importance),
    patch.date === undefined ? m.date : patch.date,
    patch.category ?? m.category,
    now(),
    id,
  )
  if (patch.fact && patch.fact !== m.fact) await indexVectors([id])
}

export function deleteMemories(ids: number[]): number {
  let n = 0
  for (const id of ids) {
    n += db.prepare(`DELETE FROM memories WHERE id = ?`).run(id).changes
    deleteVector(VEC, id)
  }
  return n
}

/** Forget everything about a person, optionally only what was learned in one chat. */
export function forgetPerson(subject: string, chat?: string): number {
  const rows = db.prepare(`SELECT id FROM memories WHERE subject = ? ${chat ? 'AND chat = ?' : ''}`).all(...(chat ? [subject, chat] : [subject])) as Array<{ id: number }>
  skipUnread(subject, chat)
  return deleteMemories(rows.map((r) => r.id))
}

/** Marks a person's not-yet-processed messages as read, so the worker does not re-learn forgotten facts. */
export function skipUnread(subject: string, chat?: string): void {
  const chats = chat
    ? [chat]
    : (db.prepare(`SELECT DISTINCT chat FROM messages WHERE person = ?`).all(subject) as Array<{ chat: string }>).map((r) => r.chat)
  for (const c of chats) setCursor(c, subject, now())
}

export function getMemory(id: number): Memory | undefined {
  return db.prepare(`SELECT * FROM memories WHERE id = ?`).get(id) as Memory | undefined
}

export function countMemories(subject: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE subject = ?`).get(subject) as { n: number }).n
}

function clampImportance(n: number): number {
  return Math.max(1, Math.min(5, Math.round(n || 3)))
}

async function indexVectors(ids: number[]): Promise<void> {
  if (!embeddingsEnabled() || !ids.length) return
  const rows = ids.map(getMemory).filter((m): m is Memory => Boolean(m))
  const vectors = await embed(rows.map((m) => `${m.category}: ${m.fact}`))
  if (!vectors) return
  rows.forEach((m, i) => upsertVector(VEC, m.id, m.subject, vectors[i]!))
}

/** Facts without a vector yet (embeddings were off, failed, or the model changed). Indexed in small batches. */
export async function backfillMemoryVectors(batch = 50): Promise<void> {
  if (!embeddingsEnabled()) return
  const done = indexedIds(VEC)
  const missing = (db.prepare(`SELECT id FROM memories ORDER BY id DESC`).all() as Array<{ id: number }>)
    .map((r) => r.id)
    .filter((id) => !done.has(id))
    .slice(0, batch)
  await indexVectors(missing)
}

// ---------- retrieval ----------

function ftsQuery(text: string): string {
  const terms = [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 2))].slice(0, 12)
  return terms.map((t) => `"${t}"*`).join(' OR ')
}

export interface RecallOptions {
  subject: string
  chat: string
  isGroup: boolean
  query: string
  limit?: number
}

/**
 * Hybrid recall: semantic neighbours (when embeddings are on) + keyword
 * matches + the person's most important facts + dates coming up soon.
 */
export async function recall(opts: RecallOptions): Promise<Memory[]> {
  const limit = opts.limit ?? 12
  const vis = visibility(opts.chat, opts.isGroup)
  const base = `subject = ? AND ${vis.sql}`
  const params = [opts.subject, ...vis.params]
  const picked = new Map<number, { m: Memory; score: number }>()
  const add = (m: Memory, score: number) => {
    const prev = picked.get(m.id)
    picked.set(m.id, { m, score: (prev?.score ?? 0) + score })
  }

  if (opts.query.trim()) {
    const vector = await embedOne(opts.query)
    if (vector) {
      const hits = nearest(VEC, opts.subject, vector, 60)
      if (hits.length) {
        const byId = new Map(hits.map((h) => [h.id, h.similarity]))
        const rows = db.prepare(`SELECT * FROM memories WHERE ${base} AND id IN (${hits.map((h) => h.id).join(',')})`).all(...params) as Memory[]
        for (const m of rows) add(m, Math.max(0, byId.get(m.id)!) * 3)
      }
    }
    const fts = ftsQuery(opts.query)
    if (fts) {
      const rows = db
        .prepare(`SELECT memories.* FROM memories_fts JOIN memories ON memories.id = memories_fts.rowid WHERE memories_fts MATCH ? AND ${base.replace(/\b(subject|chat)\b/g, 'memories.$1')} ORDER BY rank LIMIT 20`)
        .all(fts, ...params) as Memory[]
      rows.forEach((m, i) => add(m, 2 - i * 0.05))
    }
  }

  // Core facts and anything dated within the next two weeks always come along, ranked below direct matches.
  const core = db.prepare(`SELECT * FROM memories WHERE ${base} ORDER BY importance DESC, use_count DESC, updated_ts DESC LIMIT 8`).all(...params) as Memory[]
  for (const m of core) add(m, m.importance * 0.2)
  for (const m of datedSoon(opts.subject, opts.chat, opts.isGroup, 14)) add(m, 0.8)

  const result = [...picked.values()].sort((a, b) => b.score - a.score).slice(0, limit).map((p) => p.m)
  if (result.length) db.prepare(`UPDATE memories SET last_used_ts = ?, use_count = use_count + 1 WHERE id IN (${result.map((m) => m.id).join(',')})`).run(now())
  return result
}

/** Facts with a date (birthdays, anniversaries, exams...) falling in the next `days` days. */
export function datedSoon(subject: string, chat: string, isGroup: boolean, days: number): Memory[] {
  const vis = visibility(chat, isGroup)
  const rows = db.prepare(`SELECT * FROM memories WHERE subject = ? AND ${vis.sql} AND date IS NOT NULL`).all(subject, ...vis.params) as Memory[]
  const today = new Date()
  return rows.filter((m) => {
    const md = /^(?:(\d{4})-)?(\d{2})-(\d{2})$/.exec(m.date!)
    if (!md) return false
    for (let d = 0; d <= days; d++) {
      const day = new Date(today.getTime() + d * 86_400_000)
      // "MM-DD" repeats every year; "YYYY-MM-DD" happens once.
      if (md[1] && day.getFullYear() !== Number(md[1])) continue
      if (day.getMonth() + 1 === Number(md[2]) && day.getDate() === Number(md[3])) return true
    }
    return false
  })
}

/** Existing facts shown to the extractor so it can update instead of duplicating. */
export function memoriesForExtraction(subject: string, chat: string, isGroup: boolean, limit = 40): Memory[] {
  const vis = visibility(chat, isGroup)
  return db.prepare(`SELECT * FROM memories WHERE subject = ? AND ${vis.sql} ORDER BY importance DESC, updated_ts DESC LIMIT ?`).all(subject, ...vis.params, limit) as Memory[]
}

/** Keeps each person's memory bounded: drops the least important, least used, oldest facts. */
export function prune(subject: string): void {
  const extra = countMemories(subject) - config.memory.maxPerPerson
  if (extra <= 0) return
  const rows = db
    .prepare(`SELECT id FROM memories WHERE subject = ? ORDER BY importance ASC, use_count ASC, updated_ts ASC LIMIT ?`)
    .all(subject, extra) as Array<{ id: number }>
  deleteMemories(rows.map((r) => r.id))
}

// ---------- cursors ----------

export function getCursor(chat: string, subject: string): number {
  return (db.prepare(`SELECT last_ts FROM memory_cursor WHERE chat = ? AND subject = ?`).get(chat, subject) as { last_ts: number } | undefined)?.last_ts ?? 0
}

export function setCursor(chat: string, subject: string, ts: number): void {
  db.prepare(`INSERT INTO memory_cursor (chat, subject, last_ts) VALUES (?, ?, ?) ON CONFLICT(chat, subject) DO UPDATE SET last_ts = excluded.last_ts`).run(chat, subject, ts)
}

/** For the prompt: one line per fact. */
export function formatMemories(list: Memory[]): string {
  return list.map((m) => `- [#${m.id} ${m.category}${m.date ? `, ${m.date}` : ''}] ${m.fact}`).join('\n')
}
