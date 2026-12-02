import fs from 'node:fs'
import Database from 'better-sqlite3'
import { config } from './config'

fs.mkdirSync(config.paths.dataDir, { recursive: true })
fs.mkdirSync(config.paths.tmp, { recursive: true })

export const db = new Database(config.paths.db)
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

db.exec(`
CREATE TABLE IF NOT EXISTS messages (
  chat        TEXT NOT NULL,
  id          TEXT NOT NULL,
  sender      TEXT NOT NULL,
  sender_name TEXT,
  ts          INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  text        TEXT,
  quoted_id   TEXT,
  from_me     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat, id)
);
CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages(chat, ts);

CREATE TABLE IF NOT EXISTS items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  chat        TEXT NOT NULL,
  msg_id      TEXT NOT NULL,
  sender      TEXT NOT NULL,
  sender_name TEXT,
  ts          INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  category    TEXT,
  title       TEXT NOT NULL,
  summary     TEXT NOT NULL,
  url         TEXT,
  url_norm    TEXT,
  tags        TEXT NOT NULL DEFAULT '[]',
  deadline_ts INTEGER,
  status      TEXT NOT NULL DEFAULT 'active',
  seen_count  INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS items_chat_ts ON items(chat, ts);
CREATE UNIQUE INDEX IF NOT EXISTS items_chat_url ON items(chat, url_norm) WHERE url_norm IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  title, summary, tags, url, content='items', content_rowid='id', tokenize='unicode61'
);
CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title, summary, tags, url) VALUES (new.id, new.title, new.summary, new.tags, new.url);
END;
CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, summary, tags, url) VALUES ('delete', old.id, old.title, old.summary, old.tags, old.url);
END;
CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, summary, tags, url) VALUES ('delete', old.id, old.title, old.summary, old.tags, old.url);
  INSERT INTO items_fts(rowid, title, summary, tags, url) VALUES (new.id, new.title, new.summary, new.tags, new.url);
END;

CREATE TABLE IF NOT EXISTS rules (
  chat        TEXT PRIMARY KEY,
  keep        TEXT NOT NULL,
  ignore      TEXT NOT NULL DEFAULT '',
  digest_cron TEXT,
  raw         TEXT NOT NULL,
  updated_by  TEXT NOT NULL,
  updated_ts  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  chat      TEXT NOT NULL,
  jid       TEXT NOT NULL,
  name      TEXT,
  shares    INTEGER NOT NULL DEFAULT 0,
  topics    TEXT NOT NULL DEFAULT '{}',
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (chat, jid)
);

CREATE TABLE IF NOT EXISTS optouts (
  chat TEXT NOT NULL,
  jid  TEXT NOT NULL,
  PRIMARY KEY (chat, jid)
);

CREATE TABLE IF NOT EXISTS reminders (
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  sent_ts INTEGER NOT NULL
);

-- Per-group settings as JSON (archive on/off, welcome, goodbye, access, blockwords, max warns).
CREATE TABLE IF NOT EXISTS group_settings (
  chat     TEXT PRIMARY KEY,
  settings TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS warnings (
  chat    TEXT NOT NULL,
  jid     TEXT NOT NULL,
  count   INTEGER NOT NULL DEFAULT 0,
  reasons TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (chat, jid)
);

-- Personal notes use scope 'user:<jid>', group notes 'group:<chat>'.
CREATE TABLE IF NOT EXISTS notes (
  scope      TEXT NOT NULL,
  name       TEXT NOT NULL,
  content    TEXT NOT NULL,
  author     TEXT NOT NULL,
  updated_ts INTEGER NOT NULL,
  PRIMARY KEY (scope, name)
);

CREATE TABLE IF NOT EXISTS user_reminders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  chat        TEXT NOT NULL,
  owner       TEXT NOT NULL,
  owner_jid   TEXT NOT NULL,
  owner_name  TEXT,
  schedule    TEXT NOT NULL,
  next_ts     INTEGER NOT NULL,
  message     TEXT NOT NULL,
  rewrite     INTEGER NOT NULL DEFAULT 1,
  status      TEXT NOT NULL DEFAULT 'active',
  created_ts  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS user_reminders_due ON user_reminders(status, next_ts);

-- Persona mode per person (keyed by bare user id so PN and LID both match).
CREATE TABLE IF NOT EXISTS persona_modes (
  user TEXT PRIMARY KEY,
  mode TEXT NOT NULL
);
`)

// Columns added after the first release.
for (const [table, column, ddl] of [
  ['members', 'score', 'ALTER TABLE members ADD COLUMN score INTEGER NOT NULL DEFAULT 0'],
  ['messages', 'person', 'ALTER TABLE messages ADD COLUMN person TEXT'],
  ['members', 'last_scored', 'ALTER TABLE members ADD COLUMN last_scored INTEGER NOT NULL DEFAULT 0'],
] as const) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  if (!cols.some((c) => c.name === column)) db.exec(ddl)
}
db.exec(`CREATE INDEX IF NOT EXISTS messages_person ON messages(chat, person, ts)`)

// ---------- types ----------

export type ItemKind = 'link' | 'file' | 'announcement' | 'decision' | 'event' | 'task' | 'media'

export interface StoredMessage {
  chat: string
  id: string
  sender: string
  sender_name: string | null
  ts: number
  kind: string
  text: string | null
  quoted_id: string | null
  from_me: number
  /** Canonical person id (phone number when known, else LID); 'me' for the bot. */
  person?: string | null
}

export interface Item {
  id: number
  chat: string
  msg_id: string
  sender: string
  sender_name: string | null
  ts: number
  kind: ItemKind
  category: string | null
  title: string
  summary: string
  url: string | null
  url_norm: string | null
  tags: string
  deadline_ts: number | null
  status: 'active' | 'expired' | 'dead'
  seen_count: number
}

export interface Rule {
  chat: string
  keep: string
  ignore: string
  digest_cron: string | null
  raw: string
  updated_by: string
  updated_ts: number
}

// ---------- messages ----------

const insertMessage = db.prepare(`
  INSERT OR IGNORE INTO messages (chat, id, sender, sender_name, ts, kind, text, quoted_id, from_me, person)
  VALUES (@chat, @id, @sender, @sender_name, @ts, @kind, @text, @quoted_id, @from_me, @person)
`)
export function saveMessage(m: StoredMessage): void {
  insertMessage.run({ ...m, person: m.person ?? (m.from_me ? 'me' : m.sender.split('@')[0]!.split(':')[0]) })
}

const recentStmt = db.prepare(`
  SELECT * FROM (SELECT * FROM messages WHERE chat = ? ORDER BY ts DESC LIMIT ?) ORDER BY ts ASC
`)
export function recentMessages(chat: string, limit: number): StoredMessage[] {
  return recentStmt.all(chat, limit) as StoredMessage[]
}

const sinceStmt = db.prepare(`SELECT * FROM messages WHERE chat = ? AND ts >= ? ORDER BY ts ASC`)
export function messagesSince(chat: string, sinceTs: number): StoredMessage[] {
  return sinceStmt.all(chat, sinceTs) as StoredMessage[]
}

const getMessageStmt = db.prepare(`SELECT * FROM messages WHERE chat = ? AND id = ?`)
export function getMessage(chat: string, id: string): StoredMessage | undefined {
  return getMessageStmt.get(chat, id) as StoredMessage | undefined
}

// ---------- items ----------

export type NewItem = Omit<Item, 'id' | 'status' | 'seen_count'>

const findByUrl = db.prepare(`SELECT * FROM items WHERE chat = ? AND url_norm = ?`)
const insertItem = db.prepare(`
  INSERT INTO items (chat, msg_id, sender, sender_name, ts, kind, category, title, summary, url, url_norm, tags, deadline_ts)
  VALUES (@chat, @msg_id, @sender, @sender_name, @ts, @kind, @category, @title, @summary, @url, @url_norm, @tags, @deadline_ts)
`)
const bumpItem = db.prepare(`
  UPDATE items SET seen_count = seen_count + 1,
    summary = CASE WHEN length(@summary) > length(summary) THEN @summary ELSE summary END,
    deadline_ts = COALESCE(@deadline_ts, deadline_ts)
  WHERE id = @id
`)

/** Inserts an item, or merges it into the existing one when the same URL was shared before. */
export function upsertItem(item: NewItem): { item: Item; duplicate: boolean } {
  if (item.url_norm) {
    const existing = findByUrl.get(item.chat, item.url_norm) as Item | undefined
    if (existing) {
      bumpItem.run({ id: existing.id, summary: item.summary, deadline_ts: item.deadline_ts })
      return { item: getItem(existing.id)!, duplicate: true }
    }
  }
  const info = insertItem.run(item)
  return { item: getItem(Number(info.lastInsertRowid))!, duplicate: false }
}

const getItemStmt = db.prepare(`SELECT * FROM items WHERE id = ?`)
export function getItem(id: number): Item | undefined {
  return getItemStmt.get(id) as Item | undefined
}

export function bumpSeen(id: number): void {
  db.prepare(`UPDATE items SET seen_count = seen_count + 1 WHERE id = ?`).run(id)
}

export function findItemByUrl(chat: string, urlNorm: string): Item | undefined {
  return findByUrl.get(chat, urlNorm) as Item | undefined
}

export interface ItemQuery {
  chat: string
  kinds?: ItemKind[]
  category?: string
  sinceTs?: number
  sender?: string
  activeOnly?: boolean
  limit?: number
}

export function listItems(q: ItemQuery): Item[] {
  const where = ['chat = @chat']
  if (q.kinds?.length) where.push(`kind IN (${q.kinds.map((k) => `'${k}'`).join(',')})`)
  if (q.category) where.push('category = @category')
  if (q.sinceTs) where.push('ts >= @sinceTs')
  if (q.sender) where.push('(sender_name LIKE @senderLike OR sender LIKE @senderLike)')
  if (q.activeOnly) where.push(`status = 'active'`)
  const sql = `SELECT * FROM items WHERE ${where.join(' AND ')} ORDER BY ts DESC LIMIT @limit`
  return db.prepare(sql).all({
    chat: q.chat,
    category: q.category,
    sinceTs: q.sinceTs,
    senderLike: q.sender ? `%${q.sender}%` : undefined,
    limit: q.limit ?? 20,
  }) as Item[]
}

/** Full-text candidate search; the caller lets the LLM pick the best matches. */
export function searchItems(chat: string, terms: string[], limit = 25): Item[] {
  const clean = terms.map((t) => t.replace(/["*]/g, '').trim()).filter((t) => t.length > 1)
  if (!clean.length) return listItems({ chat, limit })
  const match = clean.map((t) => `"${t}"*`).join(' OR ')
  return db
    .prepare(
      `SELECT items.* FROM items_fts JOIN items ON items.id = items_fts.rowid
       WHERE items_fts MATCH ? AND items.chat = ? ORDER BY rank LIMIT ?`,
    )
    .all(match, chat, limit) as Item[]
}

export function setItemStatus(id: number, status: Item['status']): void {
  db.prepare(`UPDATE items SET status = ? WHERE id = ?`).run(status, id)
}

export function expireOverdueItems(nowTs: number): void {
  db.prepare(`UPDATE items SET status = 'expired' WHERE status = 'active' AND deadline_ts IS NOT NULL AND deadline_ts < ?`).run(nowTs)
}

export function dueReminders(fromTs: number, toTs: number): Item[] {
  return db
    .prepare(
      `SELECT items.* FROM items LEFT JOIN reminders r ON r.item_id = items.id
       WHERE r.item_id IS NULL AND status = 'active' AND deadline_ts BETWEEN ? AND ?`,
    )
    .all(fromTs, toTs) as Item[]
}

export function markReminded(itemId: number): void {
  db.prepare(`INSERT OR IGNORE INTO reminders (item_id, sent_ts) VALUES (?, ?)`).run(itemId, Math.floor(Date.now() / 1000))
}

export function linkItemsForCheck(limit: number): Item[] {
  return db.prepare(`SELECT * FROM items WHERE url IS NOT NULL ORDER BY RANDOM() LIMIT ?`).all(limit) as Item[]
}

// ---------- rules ----------

export function getRule(chat: string): Rule | undefined {
  return db.prepare(`SELECT * FROM rules WHERE chat = ?`).get(chat) as Rule | undefined
}

export function saveRule(rule: Rule): void {
  db.prepare(`
    INSERT INTO rules (chat, keep, ignore, digest_cron, raw, updated_by, updated_ts)
    VALUES (@chat, @keep, @ignore, @digest_cron, @raw, @updated_by, @updated_ts)
    ON CONFLICT(chat) DO UPDATE SET keep = excluded.keep, ignore = excluded.ignore,
      digest_cron = excluded.digest_cron, raw = excluded.raw,
      updated_by = excluded.updated_by, updated_ts = excluded.updated_ts
  `).run(rule)
}

export function allRules(): Rule[] {
  return db.prepare(`SELECT * FROM rules`).all() as Rule[]
}

// ---------- members ----------

export function touchMember(chat: string, jid: string, name: string | null, ts: number): void {
  db.prepare(`
    INSERT INTO members (chat, jid, name, last_seen) VALUES (?, ?, ?, ?)
    ON CONFLICT(chat, jid) DO UPDATE SET name = COALESCE(excluded.name, members.name), last_seen = excluded.last_seen
  `).run(chat, jid, name, ts)
}

export function recordShare(chat: string, jid: string, category: string | null): void {
  const row = db.prepare(`SELECT topics FROM members WHERE chat = ? AND jid = ?`).get(chat, jid) as { topics: string } | undefined
  const topics = row ? (JSON.parse(row.topics) as Record<string, number>) : {}
  if (category) topics[category] = (topics[category] ?? 0) + 1
  db.prepare(`UPDATE members SET shares = shares + 1, topics = ? WHERE chat = ? AND jid = ?`).run(JSON.stringify(topics), chat, jid)
}

export interface Member {
  chat: string
  jid: string
  name: string | null
  shares: number
  topics: string
  last_seen: number
  score: number
  last_scored: number
}

export function listMembers(chat: string): Member[] {
  return db.prepare(`SELECT * FROM members WHERE chat = ? ORDER BY shares DESC`).all(chat) as Member[]
}

/** Bare user id (phone number or LID) -> display name, for members seen in a chat. */
export function memberNames(chat: string): Map<string, string> {
  const rows = db.prepare(`SELECT jid, name FROM members WHERE chat = ? AND name IS NOT NULL`).all(chat) as Array<{ jid: string; name: string }>
  return new Map(rows.map((r) => [r.jid.split('@')[0]!.split(':')[0]!, r.name]))
}

export function getMember(chat: string, jid: string): Member | undefined {
  return db.prepare(`SELECT * FROM members WHERE chat = ? AND jid = ?`).get(chat, jid) as Member | undefined
}

/** Activity score: at most one point per member every 10 minutes, so spam does not pay. */
export function bumpScore(chat: string, jid: string, ts: number): void {
  db.prepare(`UPDATE members SET score = score + 1, last_scored = ? WHERE chat = ? AND jid = ? AND last_scored <= ?`).run(ts, chat, jid, ts - 600)
}

export function topMembers(chat: string, limit = 10): Member[] {
  return db.prepare(`SELECT * FROM members WHERE chat = ? ORDER BY score DESC, last_seen DESC LIMIT ?`).all(chat, limit) as Member[]
}

// ---------- opt-outs ----------

export function isOptedOut(chat: string, jid: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM optouts WHERE chat = ? AND jid = ?`).get(chat, jid))
}

export function setOptOut(chat: string, jid: string, out: boolean): void {
  if (out) {
    db.prepare(`INSERT OR IGNORE INTO optouts (chat, jid) VALUES (?, ?)`).run(chat, jid)
    db.prepare(`DELETE FROM messages WHERE chat = ? AND sender = ?`).run(chat, jid)
    db.prepare(`DELETE FROM items WHERE chat = ? AND sender = ?`).run(chat, jid)
    db.prepare(`DELETE FROM members WHERE chat = ? AND jid = ?`).run(chat, jid)
  } else {
    db.prepare(`DELETE FROM optouts WHERE chat = ? AND jid = ?`).run(chat, jid)
  }
}
