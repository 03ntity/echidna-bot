import { z } from 'zod'
import { describeError, extract } from '../ai/llm'
import { config } from '../config'
import { db, type StoredMessage } from '../db'
import { nowForPrompt } from '../features/time'
import { log } from '../logger'
import {
  addMemories, CATEGORIES, deleteMemories, formatMemories, getCursor, memoriesForExtraction, prune, setCursor, updateMemory, type Category,
} from './store'

/**
 * Automatic memory: every person's messages are read in small batches and
 * turned into durable facts about that person. Nobody has to ask the bot to
 * remember anything. Runs in the background, off the reply path.
 *
 * People are identified by their canonical person id (phone number when
 * known), so the same person's DMs and group messages feed one memory.
 */

const OpSchema = z.object({
  operations: z
    .array(
      z.object({
        op: z.enum(['add', 'update', 'delete']),
        id: z.number().int().nullable().describe('Existing memory id for update/delete; null for add.'),
        fact: z.string().nullable().describe('Short Indonesian statement about the person, without their name, e.g. "suka kopi susu gula aren". Null for delete.'),
        category: z.enum(CATEGORIES).nullable(),
        importance: z.number().int().min(1).max(5).nullable().describe('5 = core identity/relationship facts, 1 = minor detail.'),
        date: z.string().nullable().describe('"MM-DD" for yearly dates (birthday, anniversary), "YYYY-MM-DD" for one-off events, else null.'),
      }),
    )
    .describe('Empty when the messages reveal nothing worth remembering.'),
})

function systemPrompt(): string {
  return `You maintain long-term memory about people who chat with a WhatsApp companion bot, so it can remember them like a close friend would.

You get one person's latest messages (with the surrounding chat for context) and what is already remembered about them. Return operations:
- add: a new durable fact the person revealed about THEMSELF or about their relationship with the bot.
- update: an existing fact changed or became more precise (moved city, new job, changed preference). Use its id.
- delete: an existing fact is now clearly wrong or the person asked to forget it.

Remember: identity (nickname, age, school/job, city), preferences (food, music, games, hobbies, pet peeves), relationships (family, partner, friends by role), routines, important events and plans with dates (birthday, exams, trips), lasting feelings or worries, goals. How they like to be treated by the bot also counts.

Do NOT remember: one-off chatter, jokes, sarcasm, hypotheticals, things said about other people, anything the bot said, facts already stored (unless updating), and secrets: passwords, OTP/PIN codes, card or bank numbers, ID numbers, exact home addresses.

Write facts in short casual Indonesian without the person's name. Resolve relative dates against the current time. Prefer few precise facts over many vague ones; usually 0-3 operations.`
}

const WINDOW_DAYS = 7
const MAX_FAILURES = 3
const failures = new Map<string, number>()

interface Pending {
  chat: string
  person: string
  name: string | null
  n: number
  last: number
}

/** People with unread messages from the last week, ready for extraction (enough messages, or quiet for a while). */
function pendingBatches(nowSec: number): Pending[] {
  const rows = db
    .prepare(`
      SELECT m.chat, m.person, MAX(m.sender_name) AS name, COUNT(*) AS n, MAX(m.ts) AS last
      FROM messages m
      LEFT JOIN memory_cursor c ON c.chat = m.chat AND c.subject = m.person
      WHERE m.from_me = 0 AND m.person IS NOT NULL AND m.person != 'me'
        AND m.text IS NOT NULL AND length(m.text) >= 4 AND m.text NOT LIKE '<%'
        AND m.ts > MAX(COALESCE(c.last_ts, 0), ?)
      GROUP BY m.chat, m.person
    `)
    .all(nowSec - WINDOW_DAYS * 86400) as Pending[]
  const ready = rows.filter((r) => r.n >= config.memory.batchSize || (r.n >= 2 && nowSec - r.last >= config.memory.idleSeconds))
  // Shuffle so a few slow or failing people can never starve everyone else.
  for (let i = ready.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[ready[i], ready[j]] = [ready[j]!, ready[i]!]
  }
  return ready
}

/**
 * The person's new messages, each with the two chat lines before it, so a
 * short "iya" still makes sense. Lines the person sent before the cursor are
 * marked as already read.
 */
function buildContext(chat: string, person: string, own: StoredMessage[], cursor: number): string {
  const neighbours = db.prepare(`SELECT * FROM messages WHERE chat = ? AND ts <= ? ORDER BY ts DESC LIMIT 3`)
  const lines = new Map<string, StoredMessage>()
  for (const m of own) for (const n of neighbours.all(chat, m.ts) as StoredMessage[]) lines.set(n.id, n)
  return [...lines.values()]
    .sort((a, b) => a.ts - b.ts)
    .map((m) => {
      const who = m.from_me ? 'bot' : m.person === person ? (m.ts > cursor ? 'PERSON' : 'PERSON, already read') : (m.sender_name ?? 'other')
      return `[${who}] ${m.text ?? `<${m.kind}>`}`
    })
    .join('\n')
}

export async function extractFor(chat: string, person: string, name: string | null): Promise<number> {
  const isGroup = chat.endsWith('@g.us')
  const cursor = getCursor(chat, person)
  const since = Math.max(cursor, Math.floor(Date.now() / 1000) - WINDOW_DAYS * 86400)
  const own = db
    .prepare(`SELECT * FROM messages WHERE chat = ? AND person = ? AND from_me = 0 AND ts > ? ORDER BY ts ASC LIMIT 40`)
    .all(chat, person, since) as StoredMessage[]
  if (!own.length) {
    setCursor(chat, person, Math.floor(Date.now() / 1000))
    return 0
  }
  const lastTs = own.at(-1)!.ts
  const key = `${chat}|${person}`

  const existing = memoriesForExtraction(person, chat, isGroup)
  const content = [
    `Now: ${nowForPrompt()}. Chat: ${isGroup ? 'a group' : 'a private chat with the bot'}. PERSON = ${name ?? 'this person'}.`,
    `<already_remembered>\n${existing.length ? formatMemories(existing) : '(nothing yet)'}\n</already_remembered>`,
    `<chat>\n${buildContext(chat, person, own, cursor)}\n</chat>`,
    'Only lines marked [PERSON] are new information about the person.',
  ].join('\n\n')

  let ops: z.infer<typeof OpSchema>['operations']
  try {
    ops = (await extract(OpSchema, { fast: true, system: systemPrompt(), content, maxTokens: 1500 })).operations
    failures.delete(key)
  } catch (err) {
    describeError(err)
    const n = (failures.get(key) ?? 0) + 1
    failures.set(key, n)
    // A batch the model keeps failing on is skipped instead of blocking this person forever.
    if (n >= MAX_FAILURES) {
      log.warn({ chat, person }, 'Memory extraction kept failing; skipping these messages')
      setCursor(chat, person, lastTs)
      failures.delete(key)
    }
    return 0
  }

  const visible = new Map(existing.map((m) => [m.id, m]))
  const adds = ops
    .filter((o) => o.op === 'add' && o.fact?.trim())
    .slice(0, 8)
    .map((o) => ({ subject: person, subjectName: name, chat, fact: o.fact!.trim(), category: (o.category ?? 'other') as Category, importance: o.importance ?? 3, date: o.date }))
  await addMemories(adds)
  for (const o of ops) {
    if (o.op === 'update' && o.id != null && visible.has(o.id) && o.fact) {
      await updateMemory(o.id, { fact: o.fact, importance: o.importance ?? undefined, date: o.date, category: o.category ?? undefined }, chat)
    }
  }
  // Only facts learned in this same chat can be deleted from here.
  deleteMemories(ops.filter((o) => o.op === 'delete' && o.id != null && visible.get(o.id)?.chat === chat).map((o) => o.id!))
  prune(person)
  setCursor(chat, person, lastTs)
  if (ops.length) log.info({ chat, person, ops: ops.map((o) => `${o.op}:${o.fact ?? o.id}`) }, 'Memory updated')
  return ops.length
}

let running = false

/** Background loop: once a minute, process a few people who have new messages. */
export function startMemoryWorker(): void {
  if (!config.memory.enabled) return
  setInterval(async () => {
    if (running) return
    running = true
    try {
      for (const p of pendingBatches(Math.floor(Date.now() / 1000)).slice(0, 5)) {
        await extractFor(p.chat, p.person, p.name)
      }
    } catch (err) {
      log.error({ err }, 'Memory worker failed')
    } finally {
      running = false
    }
  }, 60_000)
}
