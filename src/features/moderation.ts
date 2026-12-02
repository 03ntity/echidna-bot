import type { WaClient, WaIncomingMessageEvent } from 'zapo-js'
import { log } from '../logger'
import { groupMeta, invalidateGroup, isBotAdmin, isGroupAdmin, personOf } from '../wa/groups'
import { mentionedJids, quotedRef, unwrap, userPart } from '../wa/message'

import { selfIds } from '../wa/client'
import { getSettings } from './settings'
import { addWarn, getWarns, resetWarns } from './warnings'

/**
 * Group moderation shared by commands, AI tools and the blockword filter.
 * Every action re-checks permissions here, so no caller can skip them.
 */

export type ModResult = { ok: true; text: string; kicked?: boolean } | { ok: false; reason: string }

/**
 * Who an admin action targets: a real mention first, then the author of the
 * replied message, and only then a typed phone number (so "/warn kirim nomor
 * 0812..." while replying to someone still targets the person replied to).
 */
export function resolveTarget(client: WaClient, event: WaIncomingMessageEvent, explicit?: string): string | undefined {
  const me = selfIds(client)
  const message = unwrap(event.message) // disappearing-message groups wrap everything
  const mentioned = mentionedJids(message).find((j) => !me.has(userPart(j)))
  if (mentioned) return mentioned
  const quoted = quotedRef(message)?.participant
  if (quoted && !me.has(userPart(quoted))) return quoted
  let digits = explicit?.replace(/\D/g, '')
  if (digits?.startsWith('0')) digits = `62${digits.slice(1)}` // local Indonesian format
  if (digits && digits.length >= 8) return `${digits}@s.whatsapp.net`
  return undefined
}

/** One id per member for warning counts, whatever form (LID or phone) the target came in. */
async function warnKey(client: WaClient, chat: string, target: string): Promise<string> {
  return personOf(client, chat, target)
}

/** Maps any form of a member id to the JID the group uses for them. */
async function memberJid(client: WaClient, chat: string, target: string): Promise<string | undefined> {
  const meta = await groupMeta(client, chat)
  return meta?.participants.get(userPart(target))
}

export async function kick(client: WaClient, chat: string, actor: { jid: string; alt?: string } | 'system', target: string): Promise<ModResult> {
  if (actor !== 'system' && !(await isGroupAdmin(client, chat, actor.jid, actor.alt))) return { ok: false, reason: 'only group admins can kick' }
  if (!(await isBotAdmin(client, chat))) return { ok: false, reason: 'the bot is not an admin here' }
  const jid = await memberJid(client, chat, target)
  if (!jid) return { ok: false, reason: 'that person is not in this group' }
  if (selfIds(client).has(userPart(jid))) return { ok: false, reason: 'cannot kick the bot itself' }
  if ((await groupMeta(client, chat))?.admins.has(userPart(jid))) return { ok: false, reason: 'cannot kick another admin' }
  let result
  try {
    ;[result] = await client.group.removeParticipants(chat, [jid])
  } catch (err) {
    // Usually: the bot lost admin and the cached metadata did not know yet.
    invalidateGroup(chat)
    log.warn({ err: (err as Error).message, chat }, 'Kick failed')
    return { ok: false, reason: 'WhatsApp refused (is the bot still an admin?)' }
  }
  invalidateGroup(chat)
  if (result && result.code >= 400) return { ok: false, reason: `WhatsApp refused (code ${result.code})` }
  resetWarns(chat, await warnKey(client, chat, jid))
  return { ok: true, text: `kicked ${userPart(jid)}`, kicked: true }
}

/** Adds a warning; reaching the group's limit kicks automatically (when the bot is admin). */
export async function warn(client: WaClient, chat: string, actor: { jid: string; alt?: string } | 'system', target: string, reason: string): Promise<ModResult> {
  if (actor !== 'system' && !(await isGroupAdmin(client, chat, actor.jid, actor.alt))) return { ok: false, reason: 'only group admins can warn' }
  const meta = await groupMeta(client, chat)
  if (meta && !meta.participants.has(userPart(target))) return { ok: false, reason: 'that person is not in this group' }
  if (meta?.admins.has(userPart(target))) return { ok: false, reason: 'cannot warn an admin' }
  const state = addWarn(chat, await warnKey(client, chat, target), reason || '-')
  const max = getSettings(chat).maxWarn
  if (max > 0 && state.count >= max) {
    const kicked = await kick(client, chat, 'system', target)
    if (kicked.ok) return { ok: true, text: `warn ${state.count}/${max}, limit reached, kicked`, kicked: true }
    return { ok: true, text: `warn ${state.count}/${max}, limit reached but could not kick (${kicked.reason})` }
  }
  return { ok: true, text: `warn ${state.count}/${max || '∞'}` }
}

export async function unwarn(client: WaClient, chat: string, actor: { jid: string; alt?: string }, target: string): Promise<ModResult> {
  if (!(await isGroupAdmin(client, chat, actor.jid, actor.alt))) return { ok: false, reason: 'only group admins can clear warnings' }
  const key = await warnKey(client, chat, target)
  const before = getWarns(chat, key).count
  resetWarns(chat, key)
  return { ok: true, text: `cleared ${before} warning(s)` }
}

// ---------- blockword filter ----------

const URL_RE = /\bhttps?:\/\/\S+|\bwww\.\S+|\b[a-z0-9-]+\.(com|net|org|id|io|co|me|ly|gg|xyz|link)\b/i
const WA_INVITE_RE = /chat\.whatsapp\.com\/\S+|wa\.me\/\S+/i

export function matchBlockword(text: string, patterns: string[]): string | undefined {
  const lower = text.toLowerCase()
  for (const p of patterns) {
    if (p === 'link:all' && URL_RE.test(text)) return p
    if (p === 'link:wa' && WA_INVITE_RE.test(text)) return p
    if (!p.startsWith('link:') && new RegExp(`(^|[^\\p{L}\\p{N}])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'iu').test(lower)) return p
  }
  return undefined
}

/**
 * Deletes a non-admin's message that hits a blocked pattern and warns them.
 * Returns true when the message was handled (caller should stop processing it).
 */
export async function enforceBlockwords(client: WaClient, event: WaIncomingMessageEvent, text: string | undefined, sender: string): Promise<boolean> {
  const chat = event.key.remoteJid
  const patterns = getSettings(chat).blockwords
  if (!text || !patterns.length) return false
  const hit = matchBlockword(text, patterns)
  if (!hit) return false
  if (await isGroupAdmin(client, chat, sender, event.key.participantAlt)) return false
  if (!(await isBotAdmin(client, chat))) return false

  log.info({ chat, sender, pattern: hit }, 'Blockword hit')
  await client.message.send(chat, { type: 'revoke', target: event }).catch((err) => log.warn({ err }, 'Revoke failed'))
  const result = await warn(client, chat, 'system', sender, `blockword: ${hit}`)
  const name = `@${userPart(sender)}`
  const text2 = result.ok
    ? result.kicked
      ? `${name} udh kena batas warn, bye 👋`
      : `${name} pesannya kuhapus ya, ga boleh di sini (${result.text.split(',')[0]})`
    : `${name} pesannya kuhapus ya, ga boleh di sini`
  await client.message.send(chat, { type: 'text', text: text2 }, { mentions: [sender] }).catch(() => undefined)
  return true
}
