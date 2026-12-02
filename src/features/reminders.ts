import { db } from '../db'
import { localParts, zonedTime } from './time'

/**
 * User-created reminders: one-off or recurring. Schedules accepted:
 *   "10m" "2h" "1d"            relative
 *   "20:30"                    next time it is 20:30
 *   "2026-11-18 08:00"         absolute local time
 *   "daily 08:00"              every day
 *   "weekly senin 07:00"       every week (day name in Indonesian or English, or 0-6)
 *   "monthly 1 09:00"          every month on that day
 */

export const MAX_ACTIVE_PER_USER = 10
export const MAX_MESSAGE_CHARS = 500

export interface UserReminder {
  id: number
  chat: string
  owner: string
  owner_jid: string
  owner_name: string | null
  schedule: string
  next_ts: number
  message: string
  rewrite: number
  status: 'active' | 'paused' | 'done' | 'cancelled'
  created_ts: number
}

const DAY_NAMES: Record<string, number> = {
  minggu: 0, ahad: 0, sunday: 0, sun: 0,
  senin: 1, monday: 1, mon: 1,
  selasa: 2, tuesday: 2, tue: 2,
  rabu: 3, wednesday: 3, wed: 3,
  kamis: 4, thursday: 4, thu: 4,
  jumat: 5, "jum'at": 5, friday: 5, fri: 5,
  sabtu: 6, saturday: 6, sat: 6,
}

function hm(text: string): [number, number] | undefined {
  const m = /^(\d{1,2})[:.](\d{2})$/.exec(text)
  if (!m) return undefined
  const h = Number(m[1])
  const min = Number(m[2])
  return h < 24 && min < 60 ? [h, min] : undefined
}

/** Next run (epoch seconds) strictly after `afterMs`, or undefined when the schedule is invalid / in the past. */
export function nextRun(schedule: string, afterMs = Date.now()): number | undefined {
  const s = schedule.trim().toLowerCase().replace(/\s+/g, ' ')
  const now = localParts(afterMs)

  const rel = /^(\d+)\s*(m|min|menit|h|j|jam|d|hari)$/.exec(s)
  if (rel) {
    const n = Number(rel[1])
    const unit = rel[2]!.startsWith('m') ? 60 : rel[2] === 'd' || rel[2] === 'hari' ? 86400 : 3600
    return n > 0 ? Math.floor(afterMs / 1000) + n * unit : undefined
  }

  const time = hm(s)
  if (time) {
    let t = zonedTime(now.year, now.month, now.day, time[0], time[1])
    if (t <= afterMs) t += 86_400_000
    return Math.floor(t / 1000)
  }

  const abs = /^(\d{4})-(\d{2})-(\d{2})[ t](\d{1,2}[:.]\d{2})$/.exec(s)
  if (abs) {
    const t2 = hm(abs[4]!)
    if (!t2) return undefined
    const [y, mo, d] = [Number(abs[1]), Number(abs[2]), Number(abs[3])]
    const t = zonedTime(y, mo, d, t2[0], t2[1])
    // Reject impossible dates (2026-02-30, month 13) instead of rolling them over.
    const back = localParts(t)
    if (back.year !== y || back.month !== mo || back.day !== d) return undefined
    return t > afterMs ? Math.floor(t / 1000) : undefined
  }

  // "daily" only takes a clock time: "daily 1m" would ping every minute forever.
  const daily = /^daily (\S+)$/.exec(s)
  if (daily) return hm(daily[1]!) ? nextRun(daily[1]!, afterMs) : undefined

  const weekly = /^weekly (\S+) (\S+)$/.exec(s)
  if (weekly) {
    const dow = /^\d$/.test(weekly[1]!) ? Number(weekly[1]) : DAY_NAMES[weekly[1]!]
    const t2 = hm(weekly[2]!)
    if (dow == null || dow > 6 || !t2) return undefined
    for (let i = 0; i <= 7; i++) {
      const day = localParts(afterMs + i * 86_400_000)
      if (day.weekday !== dow) continue
      const t = zonedTime(day.year, day.month, day.day, t2[0], t2[1])
      if (t > afterMs) return Math.floor(t / 1000)
    }
    return undefined
  }

  const monthly = /^monthly (\d{1,2}) (\S+)$/.exec(s)
  if (monthly) {
    const dom = Number(monthly[1])
    const t2 = hm(monthly[2]!)
    if (!t2 || dom < 1 || dom > 31) return undefined
    for (let i = 0; i < 13; i++) {
      const month0 = now.month - 1 + i
      const year = now.year + Math.floor(month0 / 12)
      const month = (month0 % 12) + 1
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
      const t = zonedTime(year, month, Math.min(dom, lastDay), t2[0], t2[1])
      if (t > afterMs) return Math.floor(t / 1000)
    }
  }
  return undefined
}

export function isRecurring(schedule: string): boolean {
  return /^(daily|weekly|monthly) /i.test(schedule.trim())
}

export function createReminder(input: {
  chat: string
  owner: string
  ownerJid: string
  ownerName: string | null
  schedule: string
  message: string
  rewrite: boolean
}): { ok: true; reminder: UserReminder } | { ok: false; reason: string } {
  const next = nextRun(input.schedule)
  if (!next) return { ok: false, reason: 'invalid or past schedule' }
  const active = (db.prepare(`SELECT COUNT(*) AS n FROM user_reminders WHERE owner = ? AND status = 'active'`).get(input.owner) as { n: number }).n
  if (active >= MAX_ACTIVE_PER_USER) return { ok: false, reason: `max ${MAX_ACTIVE_PER_USER} active reminders` }
  const info = db
    .prepare(`
      INSERT INTO user_reminders (chat, owner, owner_jid, owner_name, schedule, next_ts, message, rewrite, created_ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(input.chat, input.owner, input.ownerJid, input.ownerName, input.schedule.trim(), next, input.message.slice(0, MAX_MESSAGE_CHARS), input.rewrite ? 1 : 0, Math.floor(Date.now() / 1000))
  return { ok: true, reminder: getReminder(Number(info.lastInsertRowid))! }
}

export function getReminder(id: number): UserReminder | undefined {
  return db.prepare(`SELECT * FROM user_reminders WHERE id = ?`).get(id) as UserReminder | undefined
}

/** Active and paused reminders of one person. */
export function listReminders(owner: string): UserReminder[] {
  return db.prepare(`SELECT * FROM user_reminders WHERE owner = ? AND status IN ('active', 'paused') ORDER BY status, next_ts`).all(owner) as UserReminder[]
}

export function pauseReminder(id: number, owner: string): boolean {
  return db.prepare(`UPDATE user_reminders SET status = 'paused' WHERE id = ? AND owner = ? AND status = 'active'`).run(id, owner).changes > 0
}

/** Resumes from now; a one-off reminder whose time already passed cannot be resumed. */
export function resumeReminder(id: number, owner: string): { ok: true; nextTs: number } | { ok: false; reason: 'not_found' | 'expired' } {
  const r = db.prepare(`SELECT * FROM user_reminders WHERE id = ? AND owner = ? AND status = 'paused'`).get(id, owner) as UserReminder | undefined
  if (!r) return { ok: false, reason: 'not_found' }
  const next = isRecurring(r.schedule) ? nextRun(r.schedule) : r.next_ts * 1000 > Date.now() ? r.next_ts : undefined
  if (!next) return { ok: false, reason: 'expired' }
  db.prepare(`UPDATE user_reminders SET status = 'active', next_ts = ? WHERE id = ?`).run(next, id)
  return { ok: true, nextTs: next }
}

export function cancelReminder(id: number, owner: string): boolean {
  return db.prepare(`UPDATE user_reminders SET status = 'cancelled' WHERE id = ? AND owner = ? AND status IN ('active', 'paused')`).run(id, owner).changes > 0
}

export function dueUserReminders(nowSec: number): UserReminder[] {
  return db.prepare(`SELECT * FROM user_reminders WHERE status = 'active' AND next_ts <= ? ORDER BY next_ts LIMIT 20`).all(nowSec) as UserReminder[]
}

/** After delivery: schedule the next run or mark done. */
export function advanceReminder(r: UserReminder): void {
  // From now, not from the missed slot: after downtime a daily reminder fires once, not once per missed day.
  const next = isRecurring(r.schedule) ? nextRun(r.schedule, Math.max(Date.now(), r.next_ts * 1000 + 1000)) : undefined
  if (next) db.prepare(`UPDATE user_reminders SET next_ts = ? WHERE id = ?`).run(next, r.id)
  else db.prepare(`UPDATE user_reminders SET status = 'done' WHERE id = ?`).run(r.id)
}
