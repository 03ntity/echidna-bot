import cron, { type ScheduledTask } from 'node-cron'
import type { WaClient } from 'zapo-js'
import { complete, describeError } from './ai/llm'
import { personaSystem, styleExamplesFor } from './ai/persona'
import { linkState } from './analyze/url'
import { itemsForPrompt, localTime, messagesForPrompt } from './chat/format'
import { config } from './config'
import {
  allRules, db, dueReminders, expireOverdueItems, linkItemsForCheck, listItems, markReminded, messagesSince, setItemStatus,
} from './db'
import { advanceReminder, dueUserReminders, type UserReminder } from './features/reminders'
import { getSettings } from './features/settings'
import { getMode } from './ai/persona'
import { log } from './logger'
import { sendHuman } from './wa/sender'

const DEFAULT_DIGEST_CRON = '0 19 * * 0' // Sunday 19:00
const DAY = 24 * 60 * 60

/** Builds a digest of what happened in a group since `sinceTs`. Returns undefined when nothing worth reporting. */
export async function buildDigest(chat: string, sinceTs: number, ask = 'rekap'): Promise<string | undefined> {
  const items = listItems({ chat, sinceTs, limit: 40 })
  const upcoming = listItems({ chat, activeOnly: true, limit: 40 }).filter(
    (i) => i.deadline_ts && i.deadline_ts > Date.now() / 1000 && !items.some((x) => x.id === i.id),
  )
  const messages = messagesSince(chat, sinceTs).slice(-300)
  if (!items.length && !upcoming.length && messages.length < 15) return undefined

  const prompt = [
    `<period>since ${localTime(sinceTs)}</period>`,
    `<new_items>\n${itemsForPrompt(items)}\n</new_items>`,
    `<still_upcoming>\n${itemsForPrompt(upcoming)}\n</still_upcoming>`,
    `<chat_log>\n${messagesForPrompt(messages)}\n</chat_log>`,
    styleExamplesFor(ask),
    `<task>Write the group a recap ("${ask}") in report mode: a casual opener line, then a blank line, then a numbered list grouped by importance (deadlines & tasks first, then decisions/announcements, then links & files with their URLs), then a blank line and a short casual closer. Mention unanswered questions from the chat log if any. Skip chatter. If almost nothing happened, say so in one or two lines.</task>`,
  ].join('\n\n')

  return complete({ system: personaSystem(), content: prompt, effort: 'medium', maxTokens: 6000 })
}

const digestTasks = new Map<string, ScheduledTask>()

export function hasDigest(chat: string): boolean {
  return digestTasks.has(chat)
}

function lastDigestTs(chat: string): number {
  const row = db.prepare(`SELECT MAX(ts) AS ts FROM messages WHERE chat = ? AND from_me = 1 AND kind = 'digest'`).get(chat) as { ts: number | null }
  return row.ts ?? Math.floor(Date.now() / 1000) - 7 * DAY
}

async function runDigest(client: WaClient, chat: string): Promise<void> {
  if (!getSettings(chat).archive) return
  try {
    const since = lastDigestTs(chat)
    const text = await buildDigest(chat, since)
    if (!text) return
    await sendHuman(client, chat, text, { immediate: true })
    db.prepare(`INSERT OR IGNORE INTO messages (chat, id, sender, sender_name, ts, kind, text, from_me) VALUES (?, ?, 'me', ?, ?, 'digest', ?, 1)`).run(
      chat, `digest-${Date.now()}`, config.bot.name, Math.floor(Date.now() / 1000), text,
    )
  } catch (err) {
    describeError(err)
  }
}

/** (Re)schedules the digest for one group from its rule, or the weekly default. */
export function scheduleDigest(client: WaClient, chat: string, expr: string | null | undefined): void {
  digestTasks.get(chat)?.stop()
  const cronExpr = expr && cron.validate(expr) ? expr : DEFAULT_DIGEST_CRON
  digestTasks.set(chat, cron.schedule(cronExpr, () => void runDigest(client, chat), { timezone: config.bot.timezone }))
}

function knownGroups(): string[] {
  const rows = db.prepare(`SELECT DISTINCT chat FROM messages WHERE chat LIKE '%@g.us'`).all() as Array<{ chat: string }>
  return rows.map((r) => r.chat)
}

/** Sends one user-created reminder, rephrased in persona when asked. */
async function deliverReminder(client: WaClient, r: UserReminder): Promise<void> {
  const isGroup = r.chat.endsWith('@g.us')
  let text = r.message
  if (r.rewrite) {
    try {
      const mode = getMode(r.owner, r.owner_jid.split('@')[0])
      text = await complete({
        system: personaSystem(),
        content: `${styleExamplesFor(r.message, mode)}\n\n<task>It is time for a reminder you promised ${r.owner_name ?? 'them'}${mode === 'romantic' ? ' (your partner)' : ''}. Write ONE short message (1-2 bubbles) that reminds them directly, in your style. Do not add facts, do not say "reminder", no quotes. What to remind: "${r.message}"</task>`,
        maxTokens: 300,
      })
    } catch (err) {
      describeError(err)
    }
  }
  if (isGroup) text = `@${r.owner_jid.split('@')[0]} ${text}`
  await sendHuman(client, r.chat, text, { immediate: true, mentions: isGroup ? [r.owner_jid] : undefined })
}

export function startSchedulers(client: WaClient): void {
  // Every 30 seconds: user reminders.
  let running = false
  setInterval(async () => {
    if (running) return
    running = true
    try {
      for (const r of dueUserReminders(Math.floor(Date.now() / 1000))) {
        advanceReminder(r) // advance first so a crash mid-send never double-delivers
        await deliverReminder(client, r).catch((err) => log.error({ err, id: r.id }, 'Reminder delivery failed'))
      }
    } catch (err) {
      log.error({ err }, 'Reminder loop failed')
    } finally {
      running = false
    }
  }, 30_000)

  const rules = new Map(allRules().map((r) => [r.chat, r.digest_cron]))
  for (const chat of new Set([...knownGroups(), ...rules.keys()])) scheduleDigest(client, chat, rules.get(chat))

  // Every 15 minutes: expire passed deadlines, remind about ones due within ~24h.
  cron.schedule('*/15 * * * *', async () => {
    const now = Math.floor(Date.now() / 1000)
    expireOverdueItems(now)
    const byChat = new Map<string, ReturnType<typeof dueReminders>>()
    for (const item of dueReminders(now + 2 * 3600, now + DAY)) {
      byChat.set(item.chat, [...(byChat.get(item.chat) ?? []), item])
    }
    for (const [chat, items] of byChat) {
      try {
        const text = await complete({
          system: personaSystem(),
          content: `${styleExamplesFor('jangan lupa deadline besok')}\n\n<due_soon>\n${itemsForPrompt(items)}\n</due_soon>\n\n<task>Remind the group casually that these are due soon. Include times and URLs. Short.</task>`,
          effort: 'low',
          maxTokens: 1500,
        })
        await sendHuman(client, chat, text, { immediate: true })
        for (const item of items) markReminded(item.id)
      } catch (err) {
        describeError(err)
      }
    }
  }, { timezone: config.bot.timezone })

  // Daily 04:00: re-check a batch of archived links. Only a definite "gone" answer
  // (404/410) marks a link dead; network trouble on our side changes nothing, and
  // dead links are re-checked too so a link that comes back is restored.
  cron.schedule('0 4 * * *', async () => {
    try {
      for (const item of linkItemsForCheck(40)) {
        if (!item.url) continue
        const state = await linkState(item.url)
        if (state === 'gone' && item.status !== 'dead') {
          setItemStatus(item.id, 'dead')
          log.info({ id: item.id, url: item.url }, 'Marked link as dead')
        } else if (state === 'alive' && item.status === 'dead') {
          setItemStatus(item.id, item.deadline_ts && item.deadline_ts < Date.now() / 1000 ? 'expired' : 'active')
        }
      }
    } catch (err) {
      log.error({ err }, 'Dead-link sweep failed')
    }
  }, { timezone: config.bot.timezone })
}
