import { db } from '../db'

export interface WarnState {
  count: number
  reasons: string[]
}

export function getWarns(chat: string, jid: string): WarnState {
  const row = db.prepare(`SELECT count, reasons FROM warnings WHERE chat = ? AND jid = ?`).get(chat, jid) as { count: number; reasons: string } | undefined
  return row ? { count: row.count, reasons: JSON.parse(row.reasons) as string[] } : { count: 0, reasons: [] }
}

export function addWarn(chat: string, jid: string, reason: string): WarnState {
  const state = getWarns(chat, jid)
  const next = { count: state.count + 1, reasons: [...state.reasons, reason].slice(-10) }
  db.prepare(`
    INSERT INTO warnings (chat, jid, count, reasons) VALUES (?, ?, ?, ?)
    ON CONFLICT(chat, jid) DO UPDATE SET count = excluded.count, reasons = excluded.reasons
  `).run(chat, jid, next.count, JSON.stringify(next.reasons))
  return next
}

export function resetWarns(chat: string, jid: string): void {
  db.prepare(`DELETE FROM warnings WHERE chat = ? AND jid = ?`).run(chat, jid)
}
