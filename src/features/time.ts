import { config } from '../config'

/** Small timezone helpers so schedules use the configured local time (no extra dependency). */

interface LocalParts {
  year: number
  month: number // 1-12
  day: number
  hour: number
  minute: number
  weekday: number // 0 = Sunday
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export function localParts(ms: number, tz = config.bot.timezone): LocalParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '0'
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    weekday: WEEKDAYS.indexOf(get('weekday')),
  }
}

function offsetAt(ms: number, tz: string): number {
  const p = localParts(ms, tz)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60_000) * 60_000
}

/**
 * Epoch ms for a wall-clock time in the configured timezone. The offset is
 * re-checked at the result, so times next to a DST change land on the right hour.
 */
export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, tz = config.bot.timezone): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute)
  let t = wall - offsetAt(wall, tz)
  const second = wall - offsetAt(t, tz)
  if (second !== t) t = second
  return t
}

/** Local time with an explicit UTC offset, e.g. "2026-12-03T03:00+07:00", for prompts that resolve relative dates. */
export function localIso(ms: number, tz = config.bot.timezone): string {
  const p = localParts(ms, tz)
  const off = Math.round(offsetAt(ms, tz) / 60_000)
  const sign = off >= 0 ? '+' : '-'
  const hh = String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')
  const mm = String(Math.abs(off) % 60).padStart(2, '0')
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}${sign}${hh}:${mm}`
}

/** Human-readable "now" for prompts, e.g. "Rabu, 2 Desember 2026, 21:05 (malam)". */
export function nowForPrompt(): string {
  const now = Date.now()
  const p = localParts(now)
  const date = new Intl.DateTimeFormat('id-ID', {
    timeZone: config.bot.timezone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(now))
  const part = p.hour < 4 ? 'dini hari' : p.hour < 11 ? 'pagi' : p.hour < 15 ? 'siang' : p.hour < 18 ? 'sore' : 'malam'
  return `${date}, ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} (${part}, ${config.bot.timezone})`
}
